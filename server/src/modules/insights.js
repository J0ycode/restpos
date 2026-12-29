import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { AGGREGATORS } from '../../../shared/billing.js';
import { isDuplicate, model, Schema } from '../db.js';
import { allow, audit, dayEnd, dayStart, fail, istDate, parse, tx, zDate, zName, zText } from '../lib.js';
import { CashMove, Order, Register } from '../models.js';
import { COMPARE, compareReports, daysBetween, gstFiles, menuPerformance, outletSummary, runReport, SOLD, unusualActivity } from '../services/reports.js';

const outletId = { type: Schema.Types.ObjectId, ref: 'Outlet', required: true };
const dayCloseSchema = new Schema({ outletId, date: { type: String, required: true }, lockedBy: String, note: String, snapshot: Schema.Types.Mixed }, { timestamps: true });
dayCloseSchema.index({ outletId: 1, date: 1 }, { unique: true });
export const DayClose = model('DayClose', dayCloseSchema);
export const LedgerNames = model('LedgerNames', new Schema({ outletId: { ...outletId, unique: true }, names: Schema.Types.Mixed }, { timestamps: true }));

const r = Router();
const manager = allow('manager');
const zDay = zDate.refine((s) => istDate(dayStart(s)) === s, 'Invalid date');
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const range = (data, max = 366) => {
  const q = parse(z.object({ from: zDay, to: zDay }), data);
  if (q.from > q.to) fail(400, 'The start date must come first');
  if (daysBetween(q.from, q.to) > max) fail(400, `Choose ${max} days or fewer`);
  return q;
};
const add = (list, f) => list.reduce((a, x) => a + (f(x) || 0), 0);
const byMode = (list) => Object.values(Object.groupBy(list, (p) => p.mode)).map((g) => ({ mode: g[0].mode, count: g.length, amount: add(g, (p) => p.amount) })).sort((a, b) => a.mode.localeCompare(b.mode));

/* ---- day close ---- */
/** Everything that happened on one business date, read in one session so the figures agree with each other. */
async function daySummary(outlet, date, s) {
  const during = { $gte: dayStart(date), $lt: dayEnd(date) };
  const mine = { outletId: outlet._id };
  const within = (d) => d >= during.$gte && d < during.$lt;
  const sold = await Order.find({ ...mine, status: { $in: SOLD }, paidAt: during }, 'channel totals payments tips').session(s).lean();
  const returned = await Order.find({ ...mine, status: { $in: SOLD }, 'refunds.at': during }, 'refunds').session(s).lean();
  const voided = await Order.find({ ...mine, 'lines.status': 'void', $or: [{ createdAt: during }, { lines: { $elemMatch: { voidedAt: during } } }] }, 'createdAt lines').session(s).lean();
  const waiting = await Order.find({ ...mine, status: { $in: ['open', 'billed'] }, createdAt: { $lt: during.$lt } }, 'totals.total').session(s).lean();
  const shifts = await Register.find({ ...mine, open: false, closedAt: during }).sort({ closedAt: 1 }).session(s).lean();
  const drawer = await Register.findOne({ ...mine, open: true, createdAt: { $lt: during.$lt } }).session(s).lean();
  const inDrawer = drawer ? await CashMove.find({ ...mine, registerId: drawer._id }, 'amount').session(s).lean() : [];
  const loose = await CashMove.find({ ...mine, registerId: null, createdAt: during }, 'amount').session(s).lean();

  const refunds = returned.flatMap((o) => o.refunds).filter((x) => within(x.at));
  const removed = voided.flatMap((o) => o.lines.filter((l) => l.status === 'void' && within(l.voidedAt || o.createdAt)));
  const free = await Order.find({ ...mine, status: 'nocharge', 'noCharge.at': during, 'noCharge.kind': { $ne: 'plan' } }, 'totals.waived').session(s).lean();
  const total = (k) => add(sold, (o) => o.totals[k]);
  const tax = (platform, k) => add(sold.filter((o) => AGGREGATORS.includes(o.channel) === platform), (o) => add(o.totals.taxes, (t) => (k === 'vat' ? (t.taxType === 'VAT' ? t.tax : 0) : t[k])));
  return {
    sales: {
      orders: sold.length, items: total('subtotal'), discounts: total('discount'), points: total('redeemed'), service: total('service'),
      fees: total('packaging') + total('delivery'), taxable: total('taxable'), roundOff: total('roundOff'), total: total('total'),
    },
    taxes: { cgst: tax(false, 'cgst'), sgst: tax(false, 'sgst'), vat: tax(false, 'vat'), platform: add([tax(true, 'cgst'), tax(true, 'sgst'), tax(true, 'vat')], (x) => x) },
    payments: byMode(sold.flatMap((o) => o.payments)),
    tips: add(sold.flatMap((o) => o.tips || []), (t) => t.amount),
    refunds: { count: refunds.length, amount: add(refunds, (x) => x.amount), modes: byMode(refunds) },
    removed: { count: add(removed, (l) => l.qty), value: add(removed, (l) => l.unitPrice * l.qty) },
    noCharge: { count: free.length, value: add(free, (o) => o.totals.waived) },
    cash: {
      shifts: shifts.map((x) => ({ openedBy: x.openedBy, closedBy: x.closedBy, expected: x.expectedCash, counted: x.countedCash, note: x.note })),
      expected: add(shifts, (x) => x.expectedCash), counted: add(shifts, (x) => x.countedCash), loose: add(loose, (x) => x.amount),
      drawer: drawer && { openedBy: drawer.openedBy, expected: drawer.openingCash + add(inDrawer, (x) => x.amount) },
    },
    open: { count: waiting.length, total: add(waiting, (o) => o.totals.total) },
  };
}
const MODES = { cash: 'cash', card: 'card', upi: 'UPI', due: 'customer credit', online: 'online' };
/** The figures that belong to the day itself. Open orders and an open drawer move on normally, so they are left out. */
const figures = (d) => [
  ['Orders', d.sales.orders, 'num'], ['Item sales', d.sales.items], ['Discounts', d.sales.discounts], ['Points used', d.sales.points], ['Service charge', d.sales.service],
  ['Packing and delivery', d.sales.fees], ['Sales without tax', d.sales.taxable], ['CGST', d.taxes.cgst], ['SGST', d.taxes.sgst], ['VAT', d.taxes.vat], ['Tax paid by delivery platforms', d.taxes.platform],
  ['Round off', d.sales.roundOff], ['Total sales', d.sales.total], ...d.payments.map((p) => [`Paid by ${MODES[p.mode] || p.mode}`, p.amount]), ['Tips for staff', d.tips],
  ['Refunds', d.refunds.amount], ['Removed items', d.removed.count, 'num'], ['Value of removed items', d.removed.value], ['Orders given free', d.noCharge?.count || 0, 'num'], ['Value of orders given free', d.noCharge?.value || 0],
  ['Cash expected at close', d.cash.expected], ['Cash counted', d.cash.counted], ['Cash moved with no drawer open', d.cash.loose],
].map(([label, value, type = 'money']) => ({ label, value, type }));
const stampOf = (d) => createHash('sha256').update(JSON.stringify(figures(d))).digest('hex');
function changesSince(locked, live) {
  const [was, now] = [figures(locked), figures(live)];
  const labels = [...new Set([...was, ...now].map((f) => f.label))];
  return labels.map((label) => {
    const [a, b] = [was, now].map((list) => list.find((f) => f.label === label));
    return { label, type: (a || b).type, locked: a?.value || 0, now: b?.value || 0 };
  }).filter((c) => c.locked !== c.now);
}
const readDay = (outlet, date) => tx((s) => daySummary(outlet, date, s));

r.get('/insights/day-close', manager, async (req, res) => {
  const { date } = parse(z.object({ date: zDay }), req.query);
  if (date > istDate()) fail(400, 'That day has not started yet');
  const lock = await DayClose.findOne({ outletId: req.outletId, date }).lean();
  const live = await readDay(req.outlet, date);
  if (!lock) return res.json({ date, locked: null, day: live, stamp: stampOf(live), changes: [] });
  return res.json({ date, locked: { by: lock.lockedBy, at: lock.createdAt, note: lock.note }, day: lock.snapshot, changes: changesSince(lock.snapshot, live) });
});
r.post('/insights/day-close', manager, async (req, res) => {
  const b = parse(z.object({ date: zDay, stamp: z.string().length(64), note: zText(300).optional() }), req.body);
  if (b.date > istDate()) fail(400, 'That day has not started yet');
  // The unique index is what stops two managers locking one day, so it has to exist first.
  await DayClose.init();
  if (await DayClose.exists({ outletId: req.outletId, date: b.date })) fail(409, 'This day is already locked');
  const snapshot = await readDay(req.outlet, b.date);
  if (stampOf(snapshot) !== b.stamp) fail(409, 'The figures changed while you were looking. Check them again, then lock.');
  try {
    await DayClose.create({ outletId: req.outletId, date: b.date, lockedBy: req.user.name, note: b.note, snapshot });
  } catch (e) {
    if (isDuplicate(e)) fail(409, 'This day is already locked');
    throw e;
  }
  await audit(req, 'Day locked', `${b.date}: ${(snapshot.sales.total / 100).toFixed(2)}`);
  res.status(201).json({ ok: true });
});
r.get('/insights/day-closes', manager, async (req, res) => {
  const { month } = parse(z.object({ month: zMonth }), req.query);
  const [from, to] = [`${month}-01`, new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10)];
  const [locks, days] = await Promise.all([
    DayClose.find({ outletId: req.outletId, date: { $gte: from, $lte: to } }).lean(), runReport('daily', req.outletId, from, to),
  ]);
  const dates = [...new Set([...locks.map((l) => l.date), ...days.rows.map((d) => d._id)])].sort().reverse();
  res.json(dates.map((date) => {
    const lock = locks.find((l) => l.date === date);
    return { _id: date, date, now: days.rows.find((d) => d._id === date)?.total || 0, locked: lock ? lock.snapshot.sales.total : null, lockedBy: lock?.lockedBy || '' };
  }));
});

/* ---- comparisons and menu ---- */
r.get('/insights/compare/:name', manager, async (req, res) => {
  if (!Object.hasOwn(COMPARE, req.params.name)) fail(404, 'Report not found');
  const now = range(req.query);
  const before = range({ from: req.query.from2, to: req.query.to2 });
  res.json(await compareReports(req.params.name, req.outletId, now, before));
});
r.get('/insights/outlets', allow(), async (req, res) => {
  const { from, to } = range(req.query);
  res.json(await outletSummary(from, to));
});
r.get('/insights/menu', manager, async (req, res) => {
  const { from, to } = range(req.query);
  res.json(await menuPerformance(req.outlet, from, to));
});
r.get('/insights/activity', manager, async (req, res) => {
  const { from, to } = range(req.query);
  const { limit } = parse(z.object({ limit: z.coerce.number().min(1).max(100).default(20) }), req.query);
  res.json(await unusualActivity(req.outletId, from, to, limit));
});
r.get('/insights/gst', manager, async (req, res) => {
  const { month } = parse(z.object({ month: zMonth }), req.query);
  res.json(await gstFiles(req.outletId, month));
});

/* ---- accounting export ---- */
const LEDGERS = {
  sales: 'Restaurant Sales', cgst: 'Output CGST', sgst: 'Output SGST', vat: 'Output VAT', platformTax: 'Tax Paid by Delivery Platforms', roundOff: 'Round Off',
  clearing: 'Daily Sales Clearing', cash: 'Cash', card: 'Card Settlements', upi: 'UPI Settlements', online: 'Online Orders Receivable', due: 'Customer Credit', refunds: 'Sales Refunds',
};
const zLedgers = z.object({ company: zText(120).default(''), ...Object.fromEntries(Object.keys(LEDGERS).map((k) => [k, zName])) });
const ledgersFor = async (id) => ({ company: '', ...LEDGERS, ...(await LedgerNames.findOne({ outletId: id }).lean())?.names });
/** XML has no way to hold most control characters or half an emoji, so those are dropped before escaping. */
export const xmlText = (v) => String(v ?? '').toWellFormed().replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

/** entries are [ledger, amount] with credits positive and debits negative, and always add up to zero. */
function voucher({ type, date, number, party, about, entries }) {
  const used = entries.filter(([, amount]) => amount);
  if (add(used, ([, a]) => a) !== 0) throw new Error(`Voucher ${number} does not balance`);
  const lines = used.map(([ledger, amount]) => `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xmlText(ledger)}</LEDGERNAME><ISDEEMEDPOSITIVE>${amount < 0 ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${(amount / 100).toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`);
  return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${type}" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${date.replaceAll('-', '')}</DATE><EFFECTIVEDATE>${date.replaceAll('-', '')}</EFFECTIVEDATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${xmlText(number)}</VOUCHERNUMBER><PARTYLEDGERNAME>${xmlText(party)}</PARTYLEDGERNAME><PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><NARRATION>${xmlText(about)}</NARRATION>${lines.join('')}</VOUCHER></TALLYMESSAGE>`;
}
async function tallyXml(outlet, from, to, L) {
  const during = { $gte: dayStart(from), $lt: dayEnd(to) };
  const mine = { outletId: outlet._id, status: { $in: SOLD } };
  const sold = await Order.find({ ...mine, paidAt: during }, 'channel paidAt payments totals').lean();
  const returned = await Order.find({ ...mine, 'refunds.at': during }, 'refunds').lean();
  const sales = Object.groupBy(sold, (o) => istDate(o.paidAt));
  const refunds = Object.groupBy(returned.flatMap((o) => o.refunds).filter((x) => x.at >= during.$gte && x.at < during.$lt), (x) => istDate(x.at));
  const vouchers = [];
  for (const date of [...new Set([...Object.keys(sales), ...Object.keys(refunds)])].sort()) {
    const base = { date, about: `${outlet.name}: daily total for ${date}` };
    const no = (kind) => `TK-${outlet.code}-${date.replaceAll('-', '')}-${kind}`;
    const orders = sales[date] || [];
    const total = add(orders, (o) => o.totals.total);
    if (total) {
      const taxes = (platform, k) => add(orders.filter((o) => AGGREGATORS.includes(o.channel) === platform), (o) => add(o.totals.taxes, (t) => (k === 'vat' ? (t.taxType === 'VAT' ? t.tax : 0) : t[k])));
      const paid = byMode(orders.flatMap((o) => o.payments));
      const owed = paid.filter((p) => ['due', 'online'].includes(p.mode));
      const received = paid.filter((p) => !['due', 'online'].includes(p.mode));
      vouchers.push(voucher({
        ...base, type: 'Sales', number: no('S'), party: L.clearing, entries: [
          [L.clearing, -(total - add(owed, (p) => p.amount))], ...owed.map((p) => [L[p.mode], -p.amount]),
          [L.sales, add(orders, (o) => o.totals.taxable)], [L.cgst, taxes(false, 'cgst')], [L.sgst, taxes(false, 'sgst')], [L.vat, taxes(false, 'vat')],
          [L.platformTax, taxes(true, 'cgst') + taxes(true, 'sgst') + taxes(true, 'vat')], [L.roundOff, add(orders, (o) => o.totals.roundOff)],
        ],
      }));
      if (received.length) vouchers.push(voucher({ ...base, type: 'Receipt', number: no('R'), party: L.clearing, entries: [[L.clearing, add(received, (p) => p.amount)], ...received.map((p) => [L[p.mode], -p.amount])] }));
    }
    for (const p of byMode(refunds[date] || [])) {
      // Money sent back through a platform never touches cash or bank, so it is a journal.
      vouchers.push(voucher({ ...base, about: `${outlet.name}: refunds for ${date}`, type: p.mode === 'online' ? 'Journal' : 'Payment', number: no(`P-${p.mode}`), party: L.refunds, entries: [[L.refunds, -p.amount], [L[p.mode], p.amount]] }));
    }
  }
  const company = L.company ? `<STATICVARIABLES><SVCURRENTCOMPANY>${xmlText(L.company)}</SVCURRENTCOMPANY></STATICVARIABLES>` : '';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>${company}</REQUESTDESC><REQUESTDATA>\n${vouchers.join('\n')}\n</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>\n`;
  return { xml, vouchers: vouchers.length };
}
r.get('/insights/ledgers', manager, async (req, res) => res.json(await ledgersFor(req.outletId)));
r.post('/insights/ledgers', manager, async (req, res) => {
  const names = parse(zLedgers, req.body);
  await LedgerNames.init();
  await LedgerNames.updateOne({ outletId: req.outletId }, { $set: { names } }, { upsert: true });
  await audit(req, 'Ledger names changed');
  res.json(names);
});
r.get('/insights/tally', manager, async (req, res) => {
  const { from, to } = range(req.query, 92);
  res.json(await tallyXml(req.outlet, from, to, await ledgersFor(req.outletId)));
});

export default r;
