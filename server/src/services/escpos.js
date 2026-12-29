import { lineOff } from '../../../shared/billing.js';

// Receipt printers know plain letters only. Anything else, such as Hindi, comes out as a question mark.
const plain = (s) => String(s ?? '').replace(/₹/g, 'Rs ').replace(/[–—−]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/×/g, 'x')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').replace(/[^\x20-\x7e]+/g, '?');
const TYPES = { dinein: 'Dine in', pickup: 'Pickup', delivery: 'Delivery' };
const money = (p) => (p / 100).toFixed(2);
const when = (d) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const orderName = (o) => o.tableName || `#${o.number}`;

function wrap(text, width) {
  const rows = [''];
  for (let word of plain(text).split(' ')) {
    if (rows.at(-1) && rows.at(-1).length + 1 + word.length > width) rows.push('');
    while (word.length > width) {
      rows[rows.length - 1] = word.slice(0, width);
      word = word.slice(width);
      rows.push('');
    }
    rows[rows.length - 1] += (rows.at(-1) ? ' ' : '') + word;
  }
  return rows;
}

class Slip {
  constructor(width) {
    this.width = width;
    this.out = [Buffer.from([0x1b, 0x40])];
  }
  raw(...bytes) { this.out.push(Buffer.from(bytes)); return this; }
  style({ center = false, bold = false, big = false } = {}) {
    this.big = big;
    return this.raw(0x1b, 0x61, center ? 1 : 0, 0x1b, 0x45, bold ? 1 : 0, 0x1d, 0x21, big ? 0x11 : 0);
  }
  text(s) {
    if (!s) return this;
    for (const row of wrap(s, this.big ? this.width >> 1 : this.width)) this.out.push(Buffer.from(`${row}\n`, 'latin1'));
    return this;
  }
  pair(a, b) {
    const right = plain(b);
    const rows = wrap(a, this.width - right.length - 1);
    rows.forEach((row, i) => this.out.push(Buffer.from(`${i === rows.length - 1 ? row.padEnd(this.width - right.length) + right : row}\n`, 'latin1')));
    return this;
  }
  rule() { return this.text('-'.repeat(this.width)); }
  qr(text) {
    const data = Buffer.from(text);
    const n = data.length + 3;
    this.raw(0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0).raw(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, 6).raw(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31);
    this.raw(0x1d, 0x28, 0x6b, n & 255, n >> 8, 0x31, 0x50, 0x30);
    this.out.push(data);
    return this.raw(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30).text(' ');
  }
  end() { return Buffer.concat([...this.out, Buffer.from('\n\n\n'), Buffer.from([0x1d, 0x56, 0x42, 0])]); }
}

/** What each station has to cook for one kitchen ticket. A combo is listed dish by dish. */
export function ticketLines(order, kotNo) {
  return order.lines.filter((l) => l.kotNo === kotNo && l.status !== 'void')
    .flatMap((l) => (l.parts?.length ? l.parts.map((p) => ({ name: p.name, variant: p.variant, station: p.station, qty: p.qty * l.qty, combo: l.name, addons: l.addons, note: l.note, sentAt: l.sentAt })) : [l]))
    .filter((l) => l.station);
}
export function kotSlip(order, kotNo, station, { width, copy }) {
  const lines = ticketLines(order, kotNo).filter((l) => l.station === station);
  const s = new Slip(width).style({ center: true, bold: true, big: true }).text(station).text(orderName(order));
  if (copy) s.style({ center: true, bold: true }).text('DUPLICATE. DO NOT COOK AGAIN.');
  s.style().pair(`KOT ${kotNo} ${TYPES[order.type]}`, when(lines[0]?.sentAt || new Date())).rule();
  for (const l of lines) {
    s.style({ bold: true, big: true }).text(`${l.qty} x ${[l.name, l.variant].filter(Boolean).join(' ')}`).style();
    if (l.combo) s.text(`  Part of ${l.combo}`);
    if (l.addons?.length) s.text(`  ${l.addons.map((a) => a.name).join(', ')}`);
    if (l.note) s.style({ bold: true }).text(`  Note: ${l.note}`).style();
  }
  return s.end();
}

export function billSlip(o, outlet, { width, copy, payText }) {
  const t = o.totals;
  const free = o.status === 'nocharge';
  const s = new Slip(width).style({ center: true, bold: true, big: true }).text(outlet.name).style({ center: true }).text(outlet.address).text(outlet.phone);
  if (outlet.gstin) s.text(`GSTIN ${outlet.gstin}`);
  if (outlet.fssai) s.text(`FSSAI ${outlet.fssai}`);
  s.style({ center: true, bold: true }).text(`${free ? 'No charge. Not a tax invoice.' : outlet.gstin ? 'Tax invoice' : 'Bill'}${copy ? ' (duplicate)' : ''}`).style();
  s.pair(o.invoiceNo || '', when(o.noCharge?.at || o.billedAt || o.paidAt || new Date())).pair(`${TYPES[o.type]} ${orderName(o)}`, o.customer?.name || o.customer?.phone || '').rule();
  for (const l of o.lines.filter((x) => x.status !== 'void')) {
    s.pair(`${l.qty} x ${[l.name, l.variant].filter(Boolean).join(' ')}`, money(l.unitPrice * l.qty));
    if (l.addons?.length) s.text(`  + ${l.addons.map((a) => a.name).join(', ')}`);
    if (l.hsn) s.text(`  HSN ${l.hsn}`);
    if (l.parts?.length) s.text(`  ${l.parts.map((p) => `${p.qty} x ${[p.name, p.variant].filter(Boolean).join(' ')}`).join(', ')}`);
    if (!free && lineOff(l) > 0) s.text(l.off.kind === 'free' ? '  Complimentary' : `  Discount -${money(lineOff(l))}`);
  }
  const itemOff = t.itemOff || 0;
  const row = (show, a, b) => show && s.pair(a, b);
  s.rule().pair('Subtotal', money(t.subtotal));
  row(itemOff > 0, 'Item discounts', `-${money(itemOff)}`);
  row(t.discount > itemOff, `Discount ${o.discount?.code || ''}`, `-${money(t.discount - itemOff)}`);
  row(free, { staff: 'Staff meal', plan: 'Meal plan' }[o.noCharge?.kind] || 'With our compliments', `-${money(t.waived || 0)}`);
  row(t.redeemed > 0, 'Points used', `-${money(t.redeemed)}`);
  row(t.service > 0, `Service charge ${o.servicePct}% (optional)`, money(t.service));
  row(t.packaging > 0, 'Packing', money(t.packaging));
  row(t.delivery > 0, 'Delivery', money(t.delivery));
  for (const x of t.taxes.filter((y) => y.tax)) {
    if (x.taxType === 'GST') s.pair(`CGST ${x.rate / 2}%`, money(x.cgst)).pair(`SGST ${x.rate / 2}%`, money(x.sgst));
    else s.pair(`VAT ${x.rate}%`, money(x.tax));
  }
  if (o.taxInclusive) s.text('Prices include tax');
  row(t.roundOff !== 0, 'Round off', money(t.roundOff));
  s.style({ bold: true }).pair('Total', `Rs ${money(t.total)}`).style();
  for (const p of o.payments || []) s.pair(`Paid by ${p.mode === 'due' ? 'credit' : p.mode}`, money(p.amount));
  for (const p of o.tips || []) s.pair(`Tip by ${p.mode}, not part of the bill`, money(p.amount));
  for (const p of o.refunds || []) s.pair(`Refunded by ${p.mode}`, money(p.amount));
  s.style({ center: true });
  if (payText) s.qr(payText).text('Scan to pay by UPI');
  s.text(outlet.footer);
  // Opens the cash drawer when one is plugged into the printer.
  if (!copy && o.status === 'paid' && o.payments?.some((p) => p.mode === 'cash')) s.raw(0x1b, 0x70, 0, 25, 250);
  return s.end();
}
export const testSlip = (printer, width) => new Slip(width).style({ center: true, bold: true, big: true }).text('Test page').style({ center: true }).text(printer).text(when(new Date())).rule().text('If you can read this, the printer works.').end();
export const repeatNote = () => Buffer.from('\x1b@\x1bE\x01THIS MAY BE A REPEAT. CHECK FIRST.\n\x1bE\x00', 'latin1');
