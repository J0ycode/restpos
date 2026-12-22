// Pure billing maths, used by the API and by the offline till. All amounts are integer paise.
export const TAX_RATES = [0, 5, 12, 18, 28, 40];
export const AGGREGATORS = ['zomato', 'swiggy'];

/** Split an integer total across weights with no paise lost (largest remainder). */
export function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum || !total) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  const left = total - out.reduce((a, b) => a + b, 0);
  raw
    .map((r, i) => [r - out[i], i])
    .sort((a, b) => b[0] - a[0])
    .slice(0, left)
    .forEach(([, i]) => out[i]++);
  return out;
}

export function channelKey(type, channel) {
  return AGGREGATORS.includes(channel) ? 'aggregator' : type;
}

/** Turn a menu item plus the guest's choices into a priced order line. Throws on invalid choices. */
/** A menu price raised for pickup or delivery, rounded to whole rupees. */
export const marked = (p, pct) => (pct ? Math.round((p * (100 + pct)) / 10000) * 100 : p);

export function priceLine(item, choice, groups, markupPct = 0) {
  const mark = (p) => marked(p, markupPct);
  let base = item.price;
  let variant = '';
  if (item.variants?.length) {
    const v = item.variants.find((x) => x.name === choice.variant);
    if (!v) throw new Error(`Choose a size for ${item.name}`);
    base = v.price;
    variant = v.name;
  }
  const picked = [...new Set(choice.addons || [])];
  const addons = [];
  for (const gid of item.addonGroupIds || []) {
    const g = groups.find((x) => String(x._id) === String(gid));
    if (!g) continue;
    const mine = g.options.filter((o) => picked.includes(String(o._id)));
    if (mine.length < g.min) throw new Error(`${item.name}: choose at least ${g.min} from ${g.name}`);
    if (g.max && mine.length > g.max) throw new Error(`${item.name}: choose at most ${g.max} from ${g.name}`);
    mine.forEach((o) => addons.push({ optionId: String(o._id), name: o.name, price: mark(o.price) }));
  }
  if (addons.length !== picked.length) throw new Error(`${item.name}: that add-on is not available`);
  return {
    itemId: item._id,
    name: item.name,
    variant,
    addons,
    qty: choice.qty,
    note: choice.note || '',
    unitPrice: mark(base) + addons.reduce((a, o) => a + o.price, 0),
    taxRate: item.taxRate,
    taxType: item.taxType || 'GST',
    hsn: item.hsn || '',
    station: item.station || '',
  };
}

/** Split a bill into n equal shares that always add up. Shares are whole rupees, so they can be paid in cash. */
export function equalParts(total, n) {
  const each = Array(n).fill(1);
  // Too small to give everyone a rupee, or not a whole-rupee bill.
  if (total % 100 || total < n * 100) return allocate(total, each);
  return allocate(total / 100, each).map((r) => r * 100);
}

/** Item discount for a whole line. It is worked out per unit, so splitting a line never changes the sum. */
export function lineOff(l) {
  if (!l.off?.kind) return 0;
  const each = { free: l.unitPrice, flat: l.off.value, percent: Math.round((l.unitPrice * l.off.value) / 100) }[l.off.kind];
  return Math.min(each, l.unitPrice) * l.qty;
}

/** Read what was typed in the till search: "3*BR02" means three of BR02. */
export function quickAdd(text) {
  const m = /^\s*(\d{1,3})\s*\*(.*)$/.exec(text);
  return { qty: m ? Math.max(1, Number(m[1])) : 1, text: (m ? m[2] : text).trim() };
}

/** The items sent to the kitchen most recently, as choices that can be ordered again. */
export function lastRound(lines) {
  const sent = lines.filter((l) => l.sentAt && l.status !== 'void');
  const latest = Math.max(...sent.map((l) => +new Date(l.sentAt)));
  return sent.filter((l) => +new Date(l.sentAt) === latest).map((l) => ({
    name: l.name,
    choice: { itemId: String(l.itemId), variant: l.variant || undefined, addons: l.addons.map((a) => a.optionId), qty: l.qty, note: l.note || '' },
  }));
}

export function computeTotals({
  lines, type, discount, redeemValue = 0, servicePct = 0, packaging = 0, delivery = 0,
  taxInclusive = false, defaultTaxRate = 5, noCharge = null,
}) {
  const live = lines.filter((l) => l.status !== 'void');
  // A cancelled or emptied order owes no packing or delivery fee either.
  if (!live.length) packaging = delivery = 0;
  const gross = live.map((l) => l.unitPrice * l.qty);
  const subtotal = gross.reduce((a, b) => a + b, 0);
  if (noCharge?.kind) {
    // Nothing is sold, so there is no tax and no revenue. Only the menu value is kept, for reference.
    return {
      subtotal, itemOff: 0, discount: 0, redeemed: 0, service: 0, packaging: 0, delivery: 0,
      taxable: 0, taxes: [], tax: 0, roundOff: 0, total: 0, waived: subtotal,
    };
  }

  // Item discounts come off first. The bill discount then applies to what is left.
  const net = live.map((l, i) => gross[i] - lineOff(l));
  const due = net.reduce((a, b) => a + b, 0);
  let off = 0;
  if (discount?.value && due >= (discount.minOrder || 0)) {
    off = discount.kind === 'percent' ? Math.round((due * discount.value) / 100) : discount.value;
    if (discount.maxOff) off = Math.min(off, discount.maxOff);
    off = Math.min(off, due);
  }
  const redeemed = Math.min(redeemValue, due - off);
  const cuts = allocate(off + redeemed, net);
  const service = type === 'dinein' ? Math.round(((due - off - redeemed) * servicePct) / 100) : 0;

  const groups = new Map();
  const add = (amount, rate, taxType) => {
    if (!amount) return;
    const key = `${taxType}:${rate}`;
    const g = groups.get(key) || { taxType, rate, amount: 0 };
    g.amount += amount;
    groups.set(key, g);
  };
  live.forEach((l, i) => add(net[i] - cuts[i], l.taxRate, l.taxType || 'GST'));
  add(service + packaging + delivery, defaultTaxRate, 'GST');

  const taxes = [...groups.values()]
    .sort((a, b) => a.rate - b.rate)
    .map(({ taxType, rate, amount }) => {
      // CGST and SGST must be equal, so round one half and double it.
      const half = taxInclusive
        ? Math.round((amount * rate) / (100 + rate) / 2)
        : Math.round((amount * rate) / 200);
      const tax = half * 2;
      const taxable = taxInclusive ? amount - tax : amount;
      return { taxType, rate, taxable, tax, cgst: taxType === 'GST' ? half : 0, sgst: taxType === 'GST' ? half : 0 };
    });
  const tax = taxes.reduce((a, t) => a + t.tax, 0);
  const taxable = taxes.reduce((a, t) => a + t.taxable, 0);
  const exact = taxable + tax;
  const total = Math.round(exact / 100) * 100;
  const itemOff = subtotal - due;
  return {
    // discount is everything taken off. itemOff is the part of it given on single items.
    subtotal, itemOff, discount: itemOff + off, redeemed, service, packaging, delivery,
    taxable, taxes, tax, roundOff: total - exact, total,
  };
}
