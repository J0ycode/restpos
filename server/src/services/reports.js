import { AGGREGATORS, allocate, lineOff } from '../../../shared/billing.js';
import { dayEnd, dayStart, istDate } from '../lib.js';
import { recipeFor } from './combos.js';
import { AuditLog, Expense, Item, Material, Order, Outlet, Payslip, StockMove } from '../models.js';

export const SOLD = ['paid', 'refunded'];
const tz = 'Asia/Kolkata';
const col = (key, label, type = 'text') => ({ key, label, type });
const sum = (f) => ({ $sum: f });
const dateOf = (f, format = '%Y-%m-%d') => ({ $dateToString: { date: f, timezone: tz, format } });
const liveLines = [{ $unwind: '$lines' }, { $match: { 'lines.status': { $ne: 'void' } } }];
const lineGross = { $multiply: ['$lines.unitPrice', '$lines.qty'] };
const refunded = { $sum: '$refunds.amount' };

const simple = (columns, stages) => async (match) => ({ columns, rows: await Order.aggregate([{ $match: match }, ...stages]) });

/** Refunds count on the day the money went back, whatever day the bill is from. exTax is the part that was sales. */
export const refundsBy = (match, during, group) => Order.aggregate([
  { $match: { ...match, status: { $in: SOLD }, 'refunds.at': during } }, { $unwind: '$refunds' }, { $match: { 'refunds.at': during } },
  { $group: { _id: group, amount: sum('$refunds.amount'), exTax: sum({ $cond: ['$totals.total', { $multiply: ['$refunds.amount', { $divide: ['$totals.taxable', '$totals.total'] }] }, 0] }) } },
]);
const dailySales = simple(
    [col('_id', 'Date'), col('orders', 'Orders', 'num'), col('subtotal', 'Item sales', 'money'), col('discount', 'Discounts', 'money'), col('tax', 'Tax', 'money'), col('total', 'Collected', 'money'), col('refunds', 'Refunds', 'money')],
    [{ $group: { _id: dateOf('$paidAt'), orders: sum(1), subtotal: sum('$totals.subtotal'), discount: sum({ $add: ['$totals.discount', '$totals.redeemed'] }), tax: sum('$totals.tax'), total: sum('$totals.total') } }, { $sort: { _id: 1 } }],
);

export const REPORTS = {
  daily: async (match, { outletId, from, to }) => {
    const { columns, rows } = await dailySales(match);
    const days = new Map(rows.map((x) => [x._id, { ...x, refunds: 0 }]));
    for (const f of await refundsBy({ outletId }, { $gte: dayStart(from), $lt: dayEnd(to) }, dateOf('$refunds.at'))) {
      const row = days.get(f._id) || { _id: f._id, orders: 0, subtotal: 0, discount: 0, tax: 0, total: 0 };
      days.set(f._id, { ...row, refunds: f.amount });
    }
    return { columns, rows: [...days.values()].sort((a, b) => a._id.localeCompare(b._id)) };
  },
  hourly: simple(
    [col('_id', 'Hour'), col('orders', 'Orders', 'num'), col('total', 'Sales', 'money')],
    [{ $group: { _id: dateOf('$paidAt', '%H:00'), orders: sum(1), total: sum('$totals.total') } }, { $sort: { _id: 1 } }],
  ),
  items: simple(
    [col('name', 'Item'), col('variant', 'Size'), col('qty', 'Sold', 'num'), col('total', 'Sales before discount', 'money')],
    [...liveLines, { $group: { _id: { n: '$lines.name', v: '$lines.variant' }, qty: sum('$lines.qty'), total: sum(lineGross) } }, { $sort: { total: -1 } }, { $project: { _id: 0, name: '$_id.n', variant: '$_id.v', qty: 1, total: 1 } }],
  ),
  categories: simple(
    [col('_id', 'Category'), col('qty', 'Sold', 'num'), col('total', 'Sales before discount', 'money')],
    [...liveLines,
      { $lookup: { from: 'items', localField: 'lines.itemId', foreignField: '_id', as: 'item' } },
      { $lookup: { from: 'categories', localField: 'item.categoryId', foreignField: '_id', as: 'cat' } },
      { $group: { _id: { $ifNull: [{ $first: '$cat.name' }, 'Removed items'] }, qty: sum('$lines.qty'), total: sum(lineGross) } }, { $sort: { total: -1 } }],
  ),
  payments: simple(
    [col('_id', 'Mode'), col('count', 'Payments', 'num'), col('total', 'Amount', 'money')],
    [{ $unwind: '$payments' }, { $group: { _id: '$payments.mode', count: sum(1), total: sum('$payments.amount') } }, { $sort: { total: -1 } }],
  ),
  channels: simple(
    [col('channel', 'Channel'), col('type', 'Type'), col('orders', 'Orders', 'num'), col('total', 'Sales', 'money')],
    [{ $group: { _id: { c: '$channel', t: '$type' }, orders: sum(1), total: sum('$totals.total') } }, { $sort: { total: -1 } }, { $project: { _id: 0, channel: '$_id.c', type: '$_id.t', orders: 1, total: 1 } }],
  ),
  staff: simple(
    [col('_id', 'Staff'), col('orders', 'Orders', 'num'), col('total', 'Sales', 'money'), col('discount', 'Discounts given', 'money')],
    [{ $group: { _id: { $ifNull: ['$staffName', 'Guest order'] }, orders: sum(1), total: sum('$totals.total'), discount: sum('$totals.discount') } }, { $sort: { total: -1 } }],
  ),
  // Delivery platforms pay GST on restaurant orders themselves, so those rows are kept apart.
  gst: simple(
    [col('taxType', 'Tax'), col('rate', 'Rate %', 'num'), col('paidBy', 'Paid to government by'), col('taxable', 'Taxable value', 'money'), col('cgst', 'CGST', 'money'), col('sgst', 'SGST', 'money'), col('tax', 'Total tax', 'money')],
    [{ $unwind: '$totals.taxes' },
      { $group: { _id: { t: '$totals.taxes.taxType', r: '$totals.taxes.rate', p: { $cond: [{ $in: ['$channel', ['zomato', 'swiggy']] }, 'Delivery platform', 'Restaurant'] } }, taxable: sum('$totals.taxes.taxable'), cgst: sum('$totals.taxes.cgst'), sgst: sum('$totals.taxes.sgst'), tax: sum('$totals.taxes.tax') } },
      { $sort: { '_id.p': -1, '_id.r': 1 } },
      { $project: { _id: 0, taxType: '$_id.t', rate: '$_id.r', paidBy: '$_id.p', taxable: 1, cgst: 1, sgst: 1, tax: 1 } }],
  ),
  invoices: simple(
    [col('invoiceNo', 'Invoice'), col('date', 'Date'), col('type', 'Type'), col('channel', 'Channel'), col('customer', 'Customer'), col('taxable', 'Taxable', 'money'), col('tax', 'Tax', 'money'), col('total', 'Total', 'money'), col('refunds', 'Refunded', 'money')],
    [{ $sort: { paidAt: 1 } }, { $project: { _id: 0, invoiceNo: 1, date: dateOf('$paidAt', '%Y-%m-%d %H:%M'), type: 1, channel: 1, customer: '$customer.phone', taxable: '$totals.taxable', tax: '$totals.tax', total: '$totals.total', refunds: refunded } }],
  ),
  discounts: simple(
    [col('invoiceNo', 'Invoice'), col('staffName', 'Staff'), col('code', 'Coupon'), col('reason', 'Reason'), col('discount', 'Discount', 'money'), col('total', 'Bill', 'money')],
    [{ $match: { 'totals.discount': { $gt: 0 } } }, { $project: { _id: 0, invoiceNo: 1, staffName: 1, code: '$discount.code', reason: '$discount.reason', discount: '$totals.discount', total: '$totals.total' } }],
  ),
  voids: async (_m, { outletId, from, to }) => ({
    columns: [col('date', 'Date'), col('number', 'Order', 'num'), col('name', 'Item'), col('qty', 'Qty', 'num'), col('value', 'Value', 'money'), col('reason', 'Reason'), col('by', 'Removed by')],
    rows: await Order.aggregate([
      { $match: { outletId, createdAt: { $gte: dayStart(from), $lt: dayEnd(to) } } }, { $unwind: '$lines' }, { $match: { 'lines.status': 'void' } },
      { $project: { _id: 0, date: dateOf('$createdAt'), number: 1, name: '$lines.name', qty: '$lines.qty', value: lineGross, reason: '$lines.voidReason', by: '$lines.voidBy' } },
    ]),
  }),
  consumption: async (_m, { outletId, from, to }) => ({
    columns: [col('name', 'Material'), col('unit', 'Unit'), col('bought', 'Bought', 'num'), col('used', 'Used in orders', 'num'), col('wasted', 'Wasted', 'num'), col('adjusted', 'Count and transfer', 'num'), col('cost', 'Cost of use and waste', 'money')],
    rows: await StockMove.aggregate([
      { $match: { outletId, createdAt: { $gte: dayStart(from), $lt: dayEnd(to) } } },
      { $group: {
        _id: '$materialId',
        bought: sum({ $cond: [{ $eq: ['$kind', 'purchase'] }, '$qty', 0] }),
        used: sum({ $cond: [{ $in: ['$kind', ['sale', 'sale-return']] }, { $multiply: ['$qty', -1] }, 0] }),
        wasted: sum({ $cond: [{ $eq: ['$kind', 'wastage'] }, { $multiply: ['$qty', -1] }, 0] }),
        adjusted: sum({ $cond: [{ $in: ['$kind', ['count', 'transfer-in', 'transfer-out']] }, '$qty', 0] }),
        cost: sum({ $cond: [{ $in: ['$kind', ['sale', 'sale-return', 'wastage']] }, { $multiply: ['$qty', '$cost', -1] }, 0] }),
      } },
      { $lookup: { from: 'materials', localField: '_id', foreignField: '_id', as: 'm' } },
      { $project: { _id: 0, name: { $first: '$m.name' }, unit: { $first: '$m.unit' }, bought: { $round: ['$bought', 3] }, used: { $round: ['$used', 3] }, wasted: { $round: ['$wasted', 3] }, adjusted: { $round: ['$adjusted', 3] }, cost: { $round: ['$cost', 0] } } },
      { $sort: { cost: -1 } },
    ]),
  }),
  profit: async (match, { outletId, from, to }) => {
    const [s] = await Order.aggregate([{ $match: match }, { $group: { _id: null, net: sum('$totals.taxable') } }]);
    const [back] = await refundsBy({ outletId }, { $gte: dayStart(from), $lt: dayEnd(to) }, null);
    const cost = (await REPORTS.consumption(null, { outletId, from, to })).rows.reduce((a, r) => a + r.cost, 0);
    const exp = await Expense.aggregate([{ $match: { outletId, date: { $gte: from, $lte: to } } }, { $group: { _id: '$category', total: sum('$amount') } }, { $sort: { total: -1 } }]);
    const [pay] = await Payslip.aggregate([{ $match: { outletId, paidAt: { $gte: dayStart(from), $lt: dayEnd(to) } } }, { $group: { _id: null, total: sum('$net') } }]);
    const rows = [
      { head: 'Sales without tax', amount: s?.net || 0 }, { head: 'Refunds without tax', amount: -Math.round(back?.exTax || 0) },
      { head: 'Ingredients used and wasted', amount: -cost },
      ...exp.map((e) => ({ head: `Expense: ${e._id}`, amount: -e.total })), { head: 'Salaries paid', amount: -(pay?.total || 0) },
    ];
    rows.push({ head: 'Profit', amount: rows.reduce((a, r) => a + r.amount, 0) });
    return { columns: [col('head', 'Line'), col('amount', 'Amount', 'money')], rows, noTotals: true };
  },
};

export async function runReport(name, outletId, from, to) {
  const match = { outletId, status: { $in: SOLD }, paidAt: { $gte: dayStart(from), $lt: dayEnd(to) } };
  return REPORTS[name](match, { outletId, from, to });
}

/* ---- two periods side by side ---- */
export const COMPARE = {
  daily: { key: ['_id'], count: 'orders' }, hourly: { key: ['_id'], count: 'orders' }, items: { key: ['name', 'variant'], count: 'qty' },
  categories: { key: ['_id'], count: 'qty' }, payments: { key: ['_id'], count: 'count' }, channels: { key: ['channel', 'type'], count: 'orders' }, staff: { key: ['_id'], count: 'orders' },
};
const addDays = (date, n) => istDate(new Date(dayStart(date).getTime() + n * 86400000));
export const daysBetween = (from, to) => Math.round((dayStart(to) - dayStart(from)) / 86400000) + 1;
const percent = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);

export async function compareReports(name, outletId, now, before) {
  const { key, count } = COMPARE[name];
  const [a, b, dayA, dayB] = await Promise.all([
    runReport(name, outletId, now.from, now.to), runReport(name, outletId, before.from, before.to),
    runReport('daily', outletId, now.from, now.to), runReport('daily', outletId, before.from, before.to),
  ]);
  const rows = new Map();
  const slot = (id, parts) => rows.get(id) || rows.set(id, { parts, count: 0, countBefore: 0, now: 0, before: 0 }).get(id);
  if (name === 'daily') {
    // Dates never repeat, so the first day is set against the first day, and so on.
    const length = Math.max(daysBetween(now.from, now.to), daysBetween(before.from, before.to));
    for (let i = 0; i < length; i++) {
      const [x, y] = [now, before].map((p) => (addDays(p.from, i) <= p.to ? addDays(p.from, i) : ''));
      slot(i, [x, y]);
    }
  }
  const put = (list, period, isNow) => list.forEach((r) => {
    const s = name === 'daily' ? slot(daysBetween(period.from, r._id) - 1) : slot(JSON.stringify(key.map((k) => r[k] || '')), key.map((k) => r[k] || ''));
    s[isNow ? 'count' : 'countBefore'] += r[count];
    s[isNow ? 'now' : 'before'] += r.total;
  });
  put(a.rows, now, true);
  put(b.rows, before, false);
  const add = (rep, k) => rep.rows.reduce((t, r) => t + r[k], 0);
  const both = (label, type, f) => ({ label, type, now: f(dayA), before: f(dayB) });
  const summary = [
    both('Sales', 'money', (r) => add(r, 'total')), both('Orders', 'num', (r) => add(r, 'orders')),
    both('Average bill', 'money', (r) => Math.round(add(r, 'total') / (add(r, 'orders') || 1))),
    both('Discounts', 'money', (r) => add(r, 'discount')), both('Tax', 'money', (r) => add(r, 'tax')), both('Refunds', 'money', (r) => add(r, 'refunds')),
  ];
  const withChange = (r) => ({ ...r, change: r.now - r.before, percent: percent(r.now, r.before) });
  const list = [...rows.values()].map(withChange);
  return { summary: summary.map(withChange), rows: ['daily', 'hourly'].includes(name) ? list.sort((x, y) => (name === 'hourly' ? x.parts[0].localeCompare(y.parts[0]) : 0)) : list.sort((x, y) => y.now - x.now || y.before - x.before) };
}

/* ---- every outlet, for the owner ---- */
export async function outletSummary(from, to) {
  const during = { $gte: dayStart(from), $lt: dayEnd(to) };
  const [outlets, sales, costs, backs] = await Promise.all([
    Outlet.find({}, 'name').sort({ name: 1 }).lean(),
    Order.aggregate([{ $match: { status: { $in: SOLD }, paidAt: during } }, { $group: { _id: '$outletId', orders: sum(1), sales: sum('$totals.total'), net: sum('$totals.taxable'), discounts: sum({ $add: ['$totals.discount', '$totals.redeemed'] }) } }]),
    StockMove.aggregate([{ $match: { kind: { $in: ['sale', 'sale-return', 'wastage'] }, createdAt: during } }, { $group: { _id: '$outletId', cost: sum({ $multiply: ['$qty', '$cost', -1] }) } }]),
    refundsBy({}, during, '$outletId'),
  ]);
  return outlets.map(({ _id, name }) => {
    const s = sales.find((x) => String(x._id) === String(_id)) || { orders: 0, sales: 0, net: 0, discounts: 0 };
    const refunds = backs.find((x) => String(x._id) === String(_id))?.amount || 0;
    const foodCost = Math.round(costs.find((x) => String(x._id) === String(_id))?.cost || 0);
    return { ...s, refunds, _id, name, average: s.orders ? Math.round(s.sales / s.orders) : 0, foodCost, foodPercent: s.net ? Math.round((foodCost / s.net) * 1000) / 10 : null };
  });
}

/** What each live line earned after its share of every discount, and the bill total it belongs to. */
function lineShares(o) {
  const live = o.lines.filter((l) => l.status !== 'void');
  const net = live.map((l) => l.unitPrice * l.qty - lineOff(l));
  const cuts = allocate(o.totals.discount - (o.totals.itemOff || 0) + (o.totals.redeemed || 0), net);
  return live.map((line, i) => ({ line, amount: net[i] - cuts[i] }));
}
const withoutTax = (amount, rate, inclusive) => (inclusive ? (amount * 100) / (100 + rate) : amount);

/* ---- menu performance ---- */
const ADVICE = {
  loss: ['Costs more than it earns', 'Raise the price or cut the ingredient cost. Every sale loses money.'],
  star: ['Popular, good margin', 'Keep it easy to find, keep it in stock and keep the recipe steady.'],
  volume: ['Popular, low margin', 'Try a small price rise, or look for savings in the recipe.'],
  hidden: ['Slow, good margin', 'Give it a better place on the menu and ask staff to suggest it.'],
  weak: ['Slow, low margin', 'Rework it, or take it off the menu if guests will not miss it.'],
  norecipe: ['No recipe', 'Add a recipe to see the margin. It cannot be judged without one.'],
  nocost: ['Ingredient cost missing', 'Record a purchase for every material in the recipe to see the margin.'],
  gone: ['No longer on the menu', 'Nothing to do. Shown so the sales add up.'],
};
export async function menuPerformance(outlet, from, to) {
  const outletId = outlet._id;
  const [items, materials] = await Promise.all([
    Item.find({ outletId }, 'name price variants taxRate recipe combo available').lean(), Material.find({ outletId }, 'avgCost').lean(),
  ]);
  const cost = new Map(materials.map((m) => [String(m._id), m.avgCost]));
  const rows = new Map();
  for (const item of items) {
    for (const v of item.variants?.length ? item.variants : [{ name: '', price: item.price }]) {
      const { rows: recipe, complete } = recipeFor(item, v.name, items);
      const known = complete && recipe.length > 0 && recipe.every((r) => cost.get(String(r.materialId)) > 0);
      rows.set(`${item._id}:${v.name}`, {
        name: item.name, variant: v.name, qty: 0, sales: 0, available: item.available, listed: withoutTax(v.price, item.taxRate, outlet.taxInclusive),
        state: known ? '' : complete && recipe.length ? 'nocost' : 'norecipe', unitCost: known ? recipe.reduce((a, r) => a + r.qty * cost.get(String(r.materialId)), 0) : null,
      });
    }
  }
  const orders = Order.find({ outletId, status: { $in: SOLD }, paidAt: { $gte: dayStart(from), $lt: dayEnd(to) } }, 'lines totals taxInclusive').lean().cursor();
  for await (const o of orders) {
    for (const { line: l, amount } of lineShares(o)) {
      const id = `${l.itemId}:${l.variant || ''}`;
      if (!rows.has(id)) rows.set(id, { name: l.name, variant: l.variant || '', qty: 0, sales: 0, state: 'gone', unitCost: null });
      const r = rows.get(id);
      r.qty += l.qty;
      r.sales += withoutTax(amount, l.taxRate, o.taxInclusive);
    }
  }
  const list = [...rows.values()].filter((r) => r.qty || r.available);
  const current = list.filter((r) => r.state !== 'gone');
  const sold = current.reduce((a, r) => a + r.qty, 0);
  if (!list.some((r) => r.qty)) return { rows: [], popularFrom: 0, goodMarginFrom: 0 };
  for (const r of list) {
    r.unitMargin = r.unitCost === null ? null : (r.qty ? r.sales / r.qty : r.listed) - r.unitCost;
  }
  // An item is popular when it sells at least 70% of an even share of everything sold.
  const popularFrom = current.length ? (sold / current.length) * 0.7 : 0;
  const judged = current.filter((r) => r.unitMargin !== null);
  const weight = judged.reduce((a, r) => a + r.qty, 0);
  const goodMarginFrom = judged.length ? judged.reduce((a, r) => a + r.unitMargin * (weight ? r.qty : 1), 0) / (weight || judged.length) : 0;
  return {
    popularFrom: Math.ceil(popularFrom), goodMarginFrom: Math.round(goodMarginFrom),
    rows: list.map((r) => {
      const popular = r.qty > 0 && r.qty >= popularFrom;
      const good = r.unitMargin >= goodMarginFrom - 0.5;
      const group = r.state || (r.unitMargin < 0 ? 'loss' : popular ? (good ? 'star' : 'volume') : good ? 'hidden' : 'weak');
      const round = (v) => (v === null ? null : Math.round(v));
      const price = r.qty ? r.sales / r.qty : r.listed;
      return {
        name: r.name, variant: r.variant, qty: r.qty, sales: Math.round(r.sales), price: round(price), unitCost: round(r.unitCost), unitMargin: round(r.unitMargin),
        marginPercent: r.unitMargin === null || !price ? null : Math.round((r.unitMargin / price) * 1000) / 10, totalMargin: r.unitMargin === null ? null : Math.round(r.unitMargin * r.qty),
        group, label: ADVICE[group][0], action: ADVICE[group][1],
      };
    }).sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name)),
  };
}

/* ---- GST working file ---- */
const CHARGES = 'Service, packing and delivery';
/** Tax on the refunded part of a bill, worked out in proportion to the original bill. */
export function refundShare(amount, order) {
  const part = (v) => (order.totals.total ? Math.round((v * amount) / order.totals.total) : 0);
  return order.totals.taxes.filter((t) => t.taxType === 'GST').map((t) => ({ rate: t.rate, taxable: part(t.taxable), cgst: part(t.cgst), sgst: part(t.sgst) }));
}
export async function gstFiles(outletId, month) {
  const start = dayStart(`${month}-01`);
  const next = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 1)).toISOString().slice(0, 10);
  const during = { $gte: start, $lt: dayStart(next) };
  const [orders, returned] = await Promise.all([
    Order.find({ outletId, status: { $in: SOLD }, paidAt: during }, 'invoiceNo paidAt channel lines totals defaultTaxRate').sort({ paidAt: 1, invoiceNo: 1 }).lean(),
    Order.find({ outletId, status: { $in: SOLD }, 'refunds.at': during }, 'invoiceNo paidAt channel refunds totals').lean(),
  ]);
  const blank = () => ({ invoices: [], rates: new Map(), hsn: new Map(), refunds: [], count: 0 });
  const out = { restaurant: blank(), platform: blank() };
  const sideOf = (o) => out[AGGREGATORS.includes(o.channel) ? 'platform' : 'restaurant'];
  const vat = { taxable: 0, tax: 0 };
  const into = (map, key, fresh, more) => {
    const row = map.get(key) || map.set(key, fresh).get(key);
    for (const [k, v] of Object.entries(more)) row[k] += v;
  };
  for (const o of orders) {
    const side = sideOf(o);
    side.count += 1;
    const head = { invoiceNo: o.invoiceNo, date: istDate(o.paidAt), channel: o.channel, total: o.totals.total };
    // A fully discounted bill has no tax rows, but its number must still show in the series.
    if (!o.totals.taxes.length) side.invoices.push({ ...head, rate: 0, taxable: 0, cgst: 0, sgst: 0 });
    const shares = lineShares(o);
    for (const t of o.totals.taxes) {
      if (t.taxType !== 'GST') {
        vat.taxable += t.taxable;
        vat.tax += t.tax;
        continue;
      }
      const { rate, taxable, cgst, sgst } = t;
      side.invoices.push({ ...head, rate, taxable, cgst, sgst });
      into(side.rates, rate, { rate, bills: 0, taxable: 0, cgst: 0, sgst: 0 }, { bills: 1, taxable, cgst, sgst });
      const members = shares.filter(({ line }) => (line.taxType || 'GST') === 'GST' && line.taxRate === rate).map(({ line, amount }) => ({ hsn: line.hsn || '', about: line.hsn ? '' : 'No HSN on the menu item', qty: line.qty, amount }));
      const charges = o.totals.service + o.totals.packaging + o.totals.delivery;
      if (charges && rate === o.defaultTaxRate) members.push({ hsn: '', about: CHARGES, qty: 0, amount: charges });
      const weights = members.map((m) => m.amount);
      const [a, b, c] = [taxable, cgst, sgst].map((v) => allocate(v, weights));
      members.forEach((m, i) => into(side.hsn, JSON.stringify([m.hsn, m.about, rate]), { hsn: m.hsn, about: m.about, rate, qty: 0, taxable: 0, cgst: 0, sgst: 0 }, { qty: m.qty, taxable: a[i], cgst: b[i], sgst: c[i] }));
    }
  }
  for (const o of returned) {
    for (const f of o.refunds.filter((x) => x.at >= during.$gte && x.at < during.$lt)) {
      const parts = refundShare(f.amount, o);
      const add = (k) => parts.reduce((a, p) => a + p[k], 0);
      sideOf(o).refunds.push({ at: f.at, date: istDate(f.at), invoiceNo: o.invoiceNo, invoiceDate: istDate(o.paidAt), channel: o.channel, rates: parts.map((p) => `${p.rate}%`).join(' + '), reason: f.reason, amount: f.amount, taxable: add('taxable'), cgst: add('cgst'), sgst: add('sgst') });
    }
  }
  const money = [col('taxable', 'Taxable value', 'money'), col('cgst', 'CGST', 'money'), col('sgst', 'SGST', 'money')];
  const finish = ({ invoices, rates, hsn, refunds, count }) => ({
    count,
    invoices: { columns: [col('invoiceNo', 'Invoice'), col('date', 'Date'), col('channel', 'Channel'), col('rate', 'Rate %', 'num'), ...money, col('total', 'Invoice total (repeats for each rate)', 'money')], rows: invoices },
    rates: { columns: [col('rate', 'Rate %', 'num'), col('bills', 'Invoices', 'num'), ...money], rows: [...rates.values()].sort((a, b) => a.rate - b.rate) },
    hsn: { columns: [col('hsn', 'HSN or SAC'), col('about', 'Note'), col('rate', 'Rate %', 'num'), col('qty', 'Quantity', 'num'), ...money], rows: [...hsn.values()].sort((a, b) => a.hsn.localeCompare(b.hsn) || a.about.localeCompare(b.about) || a.rate - b.rate) },
    refunds: { columns: [col('date', 'Refunded on'), col('invoiceNo', 'Invoice'), col('invoiceDate', 'Invoice date'), col('channel', 'Channel'), col('rates', 'Rates'), col('reason', 'Reason'), col('amount', 'Refund', 'money'), ...money.map((c) => ({ ...c, label: `${c.label}, worked out` }))], rows: refunds.sort((a, b) => a.at - b.at) },
  });
  return { restaurant: finish(out.restaurant), platform: finish(out.platform), vat };
}

/* ---- unusual activity ---- */
export async function unusualActivity(outletId, from, to, limit) {
  const during = { $gte: dayStart(from), $lt: dayEnd(to) };
  const sold = { outletId, status: { $in: SOLD } };
  const [discounted, notes, removed, returned, reopened, reprinted, handled, free] = await Promise.all([
    Order.find({ ...sold, paidAt: during, 'totals.discount': { $gt: 0 } }, 'number invoiceNo createdAt paidAt lines discount totals').lean(),
    AuditLog.find({ outletId, action: 'Discount given', createdAt: { $gte: new Date(dayStart(from).getTime() - 7 * 86400000), $lt: dayEnd(to) } }).sort({ createdAt: -1 }).lean(),
    Order.find({ outletId, 'lines.status': 'void', $or: [{ createdAt: during }, { lines: { $elemMatch: { voidedAt: during } } }] }, 'number createdAt lines').lean(),
    Order.find({ ...sold, 'refunds.at': during }, 'invoiceNo refunds').lean(),
    AuditLog.find({ outletId, action: 'Bill reopened', createdAt: during }).lean(),
    AuditLog.find({ outletId, action: 'Bill printed again', createdAt: during }).lean(),
    Order.aggregate([{ $match: { ...sold, paidAt: during } }, { $group: { _id: '$staffName', orders: sum(1) } }]),
    Order.find({ outletId, status: 'nocharge', 'noCharge.at': during }, 'number noCharge totals.waived').lean(),
  ]);
  const events = [];
  for (const o of discounted) {
    const ref = o.invoiceNo;
    for (const l of o.lines.filter((x) => x.status !== 'void' && x.off?.kind)) {
      const value = lineOff(l);
      const share = (value / (l.unitPrice * l.qty || 1)) * 100;
      if (value && share >= limit) events.push({ kind: 'discounts', at: o.paidAt, by: l.off.by, ref, what: `${Math.round(share)}% off ${l.name}`, reason: l.off.reason, value });
    }
    const value = o.totals.discount - (o.totals.itemOff || 0);
    const share = (value / (o.totals.subtotal - (o.totals.itemOff || 0) || 1)) * 100;
    // Coupons follow rules the manager already set, so they are not a staff decision.
    if (value <= 0 || o.discount?.code || share < limit) continue;
    const end = `(${o.discount?.reason || 'no reason'})`;
    const note = notes.find((n) => n.createdAt >= o.createdAt && n.createdAt <= o.paidAt && n.detail.startsWith(`Order ${o.number}: `) && n.detail.endsWith(end));
    events.push({ kind: 'discounts', at: o.paidAt, by: o.discount?.by || note?.by, ref, what: `${Math.round(share)}% off the bill`, reason: o.discount?.reason, value });
  }
  for (const o of removed) {
    // Orders from before removal times were stored fall back to when the order was opened.
    const at = (l) => l.voidedAt || o.createdAt;
    for (const l of o.lines.filter((x) => x.status === 'void' && x.sentAt && at(x) >= during.$gte && at(x) < during.$lt)) events.push({ kind: 'removed', at: at(l), by: l.voidBy, ref: `Order ${o.number}`, what: `${l.qty} × ${l.name}`, reason: l.voidReason, value: l.unitPrice * l.qty });
  }
  for (const o of returned) {
    for (const f of o.refunds.filter((x) => x.at >= during.$gte && x.at < during.$lt)) events.push({ kind: 'refunds', at: f.at, by: f.by, ref: o.invoiceNo, what: 'Refund', reason: f.reason, value: f.amount });
  }
  for (const n of reopened) events.push({ kind: 'reopened', at: n.createdAt, by: n.by, ref: n.detail, what: 'Bill reopened', reason: '', value: 0 });
  for (const n of reprinted) events.push({ kind: 'reprints', at: n.createdAt, by: n.by, ref: n.detail, what: 'Bill printed again', reason: '', value: 0 });
  for (const o of free) events.push({ kind: 'free', at: o.noCharge.at, by: o.noCharge.by, ref: `Order ${o.number}`, what: o.noCharge.kind === 'staff' ? 'Staff meal' : 'Guest of the house', reason: o.noCharge.reason, value: o.totals.waived });
  const staff = new Map();
  for (const e of events) {
    e.by ||= 'Not recorded';
    const row = staff.get(e.by) || staff.set(e.by, { name: e.by, orders: handled.find((h) => h._id === e.by)?.orders || 0, discounts: 0, discountValue: 0, removed: 0, removedValue: 0, refunds: 0, refundsValue: 0, reopened: 0, reprints: 0, free: 0, freeValue: 0 }).get(e.by);
    row[e.kind] += 1;
    if (e.kind === 'discounts') row.discountValue += e.value;
    else if (!['reopened', 'reprints'].includes(e.kind)) row[`${e.kind}Value`] += e.value;
  }
  return { staff: [...staff.values()].sort((a, b) => a.name.localeCompare(b.name)), events: events.sort((a, b) => b.at - a.at) };
}
