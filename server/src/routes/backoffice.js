import { Router } from 'express';
import { z } from 'zod';
import { allow, audit, dayEnd, dayStart, fail, idParam, isManager, istDate, parse, tx, zDate, zId, zMoney, zName, zText, zPast } from '../lib.js';
import * as M from '../models.js';
import { cashMove } from '../services/orders.js';
import { refundsBy, REPORTS, runReport } from '../services/reports.js';
import { moveStock } from '../services/stock.js';

const r = Router();
const manager = allow('manager');
const till = allow('manager', 'cashier');
const zQty = z.number().positive().max(1e7);

/* ---- inventory ---- */
r.get('/stock-moves', manager, async (req, res) => {
  res.json(await M.StockMove.find({ outletId: req.outletId }).sort({ createdAt: -1 }).limit(300).populate('materialId', 'name unit').lean());
});
r.get('/purchases', manager, async (req, res) => {
  res.json(await M.Purchase.find({ outletId: req.outletId }).sort({ date: -1, createdAt: -1 }).limit(500).populate('supplierId', 'name').lean());
});
r.post('/purchases', manager, async (req, res) => {
  const b = parse(z.object({
    supplierId: zId, billNo: zText(40).optional(), date: zPast, tax: zMoney.default(0), paid: zMoney.default(0),
    lines: z.array(z.object({ materialId: zId, qty: zQty, rate: zMoney })).min(1).max(100),
  }), req.body);
  const doc = await tx(async (s) => {
    const total = b.lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0) + b.tax;
    if (b.paid > total) fail(400, 'Paid amount is more than the bill');
    const lines = [];
    for (const l of b.lines) {
      const m = await moveStock({ outletId: req.outletId, ...l, kind: 'purchase', ref: b.billNo, by: req.user.name }, s);
      if (!m) fail(400, 'Material not found');
      lines.push({ ...l, name: m.name });
    }
    const sup = await M.Supplier.findOneAndUpdate({ _id: b.supplierId, outletId: req.outletId }, { $inc: { due: total - b.paid } }, { session: s });
    if (!sup) fail(400, 'Supplier not found');
    const [p] = await M.Purchase.create([{ ...b, lines, total, outletId: req.outletId, by: req.user.name }], { session: s });
    return p;
  });
  res.status(201).json(doc);
});
r.post('/suppliers/:id/pay', manager, async (req, res) => {
  const { amount, mode } = parse(z.object({ amount: zMoney.min(1), mode: z.enum(['cash', 'upi', 'bank']).default('bank') }), req.body);
  res.json(await tx(async (s) => {
    const d = await M.Supplier.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, due: { $gte: amount } }, { $inc: { due: -amount } }, { returnDocument: 'after', session: s });
    if (!d) fail(400, 'That is more than you owe this supplier');
    if (mode === 'cash') await takeCash(req, { kind: 'supplier paid', amount, ref: d.name }, s);
    await audit(req, 'Supplier paid', `${d.name}: ${(amount / 100).toFixed(2)} by ${mode}`, s);
    return d;
  }));
});
r.post('/materials/:id/adjust', allow('manager', 'kitchen'), async (req, res) => {
  const b = parse(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('wastage'), qty: zQty, note: zName }),
    z.object({ kind: z.literal('count'), qty: z.number().min(0).max(1e7), note: zText(200).optional() }),
  ]), req.body);
  if (b.kind === 'count' && req.user.role === 'kitchen') fail(403, 'A manager must enter stock counts');
  const materialId = idParam(req);
  res.json(await tx(async (s) => {
    const m = await M.Material.findOne({ _id: materialId, outletId: req.outletId }).session(s);
    if (!m) fail(404, 'Material not found');
    if (b.kind === 'wastage' && b.qty > m.stock) fail(400, `Only ${Math.max(0, m.stock)} ${m.unit} in stock. If you have more, enter a stock count first.`);
    const qty = b.kind === 'wastage' ? -b.qty : b.qty - m.stock;
    return moveStock({ outletId: req.outletId, materialId, qty, kind: b.kind, note: b.note, by: req.user.name }, s);
  }));
});
r.post('/materials/:id/transfer', allow(), async (req, res) => {
  const b = parse(z.object({ toOutletId: zId, qty: zQty }), req.body);
  if (b.toOutletId === String(req.outletId)) fail(400, 'Choose another outlet');
  const materialId = idParam(req);
  res.json(await tx(async (s) => {
    const to = await M.Outlet.findById(b.toOutletId).session(s);
    const m = await M.Material.findOne({ _id: materialId, outletId: req.outletId }).session(s);
    if (!to || !m) fail(404, 'Not found');
    if (m.stock < b.qty) fail(400, `Only ${m.stock} ${m.unit} in stock`);
    let dest = await M.Material.findOne({ outletId: to._id, name: m.name }).session(s);
    if (dest && dest.unit !== m.unit) fail(409, `${to.name} measures ${m.name} in ${dest.unit}`);
    if (!dest) [dest] = await M.Material.create([{ outletId: to._id, name: m.name, unit: m.unit, group: m.group }], { session: s });
    await moveStock({ outletId: to._id, materialId: dest._id, qty: b.qty, rate: m.avgCost, kind: 'transfer-in', ref: req.outlet.name, by: req.user.name }, s);
    return moveStock({ outletId: req.outletId, materialId, qty: -b.qty, kind: 'transfer-out', ref: to.name, by: req.user.name }, s);
  }));
});

/* ---- cash register ---- */
const NOTES = [500, 200, 100, 50, 20, 10];
const expected = async (reg, session = null) => {
  const [t] = await M.CashMove.aggregate([{ $match: { registerId: reg._id } }, { $group: { _id: null, sum: { $sum: '$amount' } } }]).session(session);
  return reg.openingCash + (t?.sum || 0);
};
/** Pay cash out of the open drawer, never more than it should hold. */
async function takeCash(req, { kind, amount, ref }, s) {
  const reg = await M.Register.findOne({ outletId: req.outletId, open: true }).session(s);
  if (!reg) fail(409, 'Open the cash drawer first');
  if (amount > (await expected(reg, s))) {
    // Kept outside the transaction: trying amounts until one works would give away what the drawer should hold.
    await audit(req, 'Cash payment refused', `${ref || kind}: ${(amount / 100).toFixed(2)} is more than the drawer should hold`);
    fail(400, 'That is more cash than the drawer should hold');
  }
  await cashMove(req.outletId, { kind, amount: -amount, ref, by: req.user.name }, s);
}
r.get('/register', till, async (req, res) => {
  const reg = await M.Register.findOne({ outletId: req.outletId, open: true }).lean();
  const history = await M.Register.find({ outletId: req.outletId, open: false }).sort({ closedAt: -1 }).limit(60).lean();
  // The person counting must not know the answer first, so only managers see it while the drawer is open.
  if (!isManager(req.user)) return res.json({ current: reg, history });
  return res.json({
    current: reg && { ...reg, expectedCash: await expected(reg), moves: await M.CashMove.find({ registerId: reg._id }).sort({ createdAt: -1 }).lean() },
    history,
  });
});
r.post('/register/open', till, async (req, res) => {
  const { openingCash } = parse(z.object({ openingCash: zMoney }), req.body);
  try {
    res.status(201).json(await M.Register.create({ outletId: req.outletId, openingCash, openedBy: req.user.name, open: true }));
  } catch (e) {
    if (e.code === 11000) fail(409, 'The register is already open');
    throw e;
  }
});
r.post('/register/close', till, async (req, res) => {
  const b = parse(z.object({
    countedCash: zMoney, note: zText(300).optional(), coins: zMoney.optional(),
    notes: z.array(z.object({ value: z.union(NOTES.map((n) => z.literal(n))), count: z.number().int().min(0).max(100000) })).max(NOTES.length).optional(),
  }), req.body);
  if (b.notes && b.notes.reduce((a, n) => a + n.value * n.count * 100, b.coins || 0) !== b.countedCash) fail(400, 'The notes and coins do not add up to the cash counted');
  res.json(await tx(async (s) => {
    const reg = await M.Register.findOne({ outletId: req.outletId, open: true }).session(s);
    if (!reg) fail(409, 'The register is not open');
    Object.assign(reg, { ...b, expectedCash: await expected(reg, s), open: false, closedAt: new Date(), closedBy: req.user.name });
    return reg.save({ session: s });
  }));
});
/** Cash that moves between the drawer and the bank or owner. It is not an expense, so profit stays right. */
const MOVES = { bank: ['cash to bank', -1], owner: ['cash to owner', -1], add: ['cash added', 1] };
r.post('/register/move', manager, async (req, res) => {
  const b = parse(z.object({ kind: z.enum(Object.keys(MOVES)), amount: zMoney.min(1), note: zText(200).optional() }), req.body);
  const [kind, sign] = MOVES[b.kind];
  await tx(async (s) => {
    if (sign < 0) await takeCash(req, { kind, amount: b.amount, ref: b.note }, s);
    else {
      if (!(await M.Register.exists({ outletId: req.outletId, open: true }).session(s))) fail(409, 'Open the cash drawer first');
      await cashMove(req.outletId, { kind, amount: b.amount, ref: b.note, by: req.user.name }, s);
    }
    await audit(req, 'Drawer cash moved', `${kind}: ${(b.amount / 100).toFixed(2)}${b.note ? ` (${b.note})` : ''}`, s);
  });
  res.status(201).json({ ok: true });
});
r.post('/register/payout', till, async (req, res) => {
  const b = parse(z.object({ amount: zMoney.min(1), category: zName, note: zText(300).optional() }), req.body);
  await tx(async (s) => {
    await takeCash(req, { kind: 'expense', amount: b.amount, ref: b.category }, s);
    await M.Expense.create([{ ...b, outletId: req.outletId, date: istDate(), mode: 'cash', by: req.user.name }], { session: s });
  });
  res.status(201).json({ ok: true });
});
r.post('/customers/:id/collect', till, async (req, res) => {
  const b = parse(z.object({ amount: zMoney.min(1), mode: z.enum(['cash', 'upi', 'card']) }), req.body);
  res.json(await tx(async (s) => {
    const c = await M.Customer.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, due: { $gte: b.amount } }, { $inc: { due: -b.amount } }, { returnDocument: 'after', session: s });
    if (!c) fail(400, 'That is more than this customer owes');
    if (b.mode === 'cash') await cashMove(req.outletId, { kind: 'credit collected', amount: b.amount, ref: c.name || c.phone, by: req.user.name }, s);
    await M.AuditLog.create([{ outletId: req.outletId, by: req.user.name, action: 'Credit collected', detail: `${c.phone}: ${(b.amount / 100).toFixed(2)} by ${b.mode}` }], { session: s });
    return c;
  }));
});
r.get('/customers/:id/orders', till, async (req, res) => {
  res.json(await M.Order.find({ outletId: req.outletId, customerId: idParam(req) }, 'number invoiceNo createdAt type status totals.total').sort({ createdAt: -1 }).limit(100).lean());
});

/* ---- attendance and payroll ---- */
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const daysIn = (month) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate();
const teamOf = (outletId) => M.User.find({ outletIds: outletId, active: true }).sort({ name: 1 }).lean();

r.get('/attendance', manager, async (req, res) => {
  const { month } = parse(z.object({ month: zMonth }), req.query);
  const [team, marks] = await Promise.all([teamOf(req.outletId), M.Attendance.find({ outletId: req.outletId, date: { $gte: `${month}-01`, $lte: `${month}-31` } }).lean()]);
  res.json({ team: team.map(({ _id, name, role }) => ({ _id, name, role })), marks, days: daysIn(month) });
});
/** Pay follows attendance, so only the owner records either one for managers and owners. */
const checkPay = (req, target) => {
  if (!target) fail(404, 'Staff member not found');
  if (req.user.role !== 'owner' && ['owner', 'manager'].includes(target.role)) fail(403, 'Only the owner can do this for managers and owners');
};
r.put('/attendance', manager, async (req, res) => {
  const b = parse(z.object({ userId: zId, date: zDate, status: z.enum(['present', 'half', 'leave', 'off', 'absent']) }), req.body);
  if (b.date > istDate()) fail(400, 'You cannot mark a future date');
  checkPay(req, await M.User.findOne({ _id: b.userId, outletIds: req.outletId }));
  res.json(await M.Attendance.findOneAndUpdate({ outletId: req.outletId, userId: b.userId, date: b.date }, { $set: { status: b.status } }, { upsert: true, returnDocument: 'after' }));
});
/** Today's record, or last night's if that shift is still running past midnight. */
async function clockRecord(req) {
  const mine = { outletId: req.outletId, userId: req.user._id };
  const today = await M.Attendance.findOne({ ...mine, date: istDate() }).lean();
  if (today?.inAt) return today;
  const now = Date.now();
  // After a break the shift counts from the last time they came back.
  const recent = { $gt: new Date(now - 16 * 3600000) };
  const lastNight = await M.Attendance.findOne({ ...mine, date: istDate(new Date(now - 86400000)), $or: [{ inAt: recent }, { 'breaks.to': recent }], outAt: null }).lean();
  return lastNight || today;
}
r.get('/clock', async (req, res) => res.json(await clockRecord(req)));
r.post('/clock', async (req, res) => {
  const now = await clockRecord(req);
  const key = { outletId: req.outletId, userId: req.user._id, date: now?.date || istDate() };
  if (now?.outAt) {
    // Back for a second shift: the time away is kept as a break. Matching outAt stops a double tap adding two.
    if (Date.now() - now.outAt < 60000) fail(409, 'You just clocked out. Wait a minute to clock in again.');
    const back = await M.Attendance.findOneAndUpdate({ ...key, outAt: now.outAt }, { $push: { breaks: { from: now.outAt, to: new Date() } }, $unset: { outAt: 1 } }, { returnDocument: 'after' });
    return res.json(back || (await clockRecord(req)));
  }
  const set = now?.inAt ? { outAt: new Date() } : { inAt: new Date(), status: 'present' };
  return res.json(await M.Attendance.findOneAndUpdate(key, { $set: set }, { upsert: true, returnDocument: 'after' }));
});
r.get('/payroll', manager, async (req, res) => {
  const { month } = parse(z.object({ month: zMonth }), req.query);
  const [team, marks, slips] = await Promise.all([
    teamOf(req.outletId), M.Attendance.find({ outletId: req.outletId, date: { $gte: `${month}-01`, $lte: `${month}-31` } }).lean(), M.Payslip.find({ outletId: req.outletId, month }).lean(),
  ]);
  const worth = { present: 1, leave: 1, off: 1, half: 0.5, absent: 0 };
  const seen = team.filter((u) => u.salary > 0 && (req.user.role === 'owner' || !['owner', 'manager'].includes(u.role)));
  res.json(seen.map((u) => {
    const paid = slips.find((p) => String(p.userId) === String(u._id));
    if (paid) return paid;
    const days = marks.filter((m) => String(m.userId) === String(u._id)).reduce((a, m) => a + worth[m.status], 0);
    return { userId: u._id, name: u.name, month, salary: u.salary, days, payable: Math.round((u.salary * days) / daysIn(month)) };
  }));
});
r.post('/payroll', manager, async (req, res) => {
  const b = parse(z.object({ userId: zId, month: zMonth, bonus: zMoney.default(0), deduction: zMoney.default(0) }), req.body);
  const u = await M.User.findOne({ _id: b.userId, outletIds: req.outletId });
  checkPay(req, u);
  const marks = await M.Attendance.find({ outletId: req.outletId, userId: u._id, date: { $gte: `${b.month}-01`, $lte: `${b.month}-31` } }).lean();
  const days = marks.reduce((a, m) => a + ({ present: 1, leave: 1, off: 1, half: 0.5 }[m.status] || 0), 0);
  const payable = Math.round((u.salary * days) / daysIn(b.month));
  const net = payable + b.bonus - b.deduction;
  if (net < 0) fail(400, 'The deduction is more than the salary');
  if (!net) fail(400, 'There is nothing to pay. Mark attendance first.');
  try {
    res.status(201).json(await M.Payslip.create({ ...b, outletId: req.outletId, name: u.name, salary: u.salary, days, payable, net, paidAt: new Date() }));
  } catch (e) {
    if (e.code === 11000) fail(409, 'This salary is already paid');
    throw e;
  }
  await audit(req, 'Salary paid', `${u.name} ${b.month}: ${(net / 100).toFixed(2)}`);
});

/* ---- reports ---- */
const zRange = z.object({ from: zDate, to: zDate }).refine((q) => q.from <= q.to, 'The start date must come first');
r.get('/reports/:name', manager, async (req, res) => {
  if (!Object.hasOwn(REPORTS, req.params.name)) fail(404, 'Report not found');
  const { from, to } = parse(zRange, req.query);
  if (dayStart(to) - dayStart(from) > 366 * 86400000) fail(400, 'Choose 366 days or fewer');
  res.json(await runReport(req.params.name, req.outletId, from, to));
});
r.get('/dashboard', manager, async (req, res) => {
  const today = istDate();
  const sold = { outletId: req.outletId, status: { $in: ['paid', 'refunded'] }, paidAt: { $gte: dayStart(today), $lt: dayEnd(today) } };
  const total = async (match) => (await M.Order.aggregate([{ $match: match }, { $group: { _id: null, sales: { $sum: '$totals.total' }, orders: { $sum: 1 } } }]))[0] || { sales: 0, orders: 0 };
  const [back] = await refundsBy({ outletId: req.outletId }, sold.paidAt, null);
  const weekAgo = istDate(new Date(Date.now() - 7 * 86400000));
  const outlets = req.user.role === 'owner' ? await M.Outlet.find({}, 'name').lean() : [];
  const [now, before, open, hourly, items, low, credit, compare] = await Promise.all([
    total(sold),
    total({ ...sold, paidAt: { $gte: dayStart(weekAgo), $lt: new Date(Date.now() - 7 * 86400000) } }),
    M.Order.aggregate([{ $match: { outletId: req.outletId, status: { $in: ['open', 'billed'] } } }, { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$totals.total' } } }]),
    runReport('hourly', req.outletId, today, today), runReport('items', req.outletId, today, today),
    M.Material.find({ outletId: req.outletId, $expr: { $lte: ['$stock', '$minStock'] } }, 'name unit stock minStock').sort({ name: 1 }).lean(),
    M.Customer.aggregate([{ $match: { outletId: req.outletId, due: { $gt: 0 } } }, { $group: { _id: null, total: { $sum: '$due' } } }]),
    Promise.all(outlets.map(async (o) => ({ name: o.name, ...(await total({ ...sold, outletId: o._id })) }))),
  ]);
  res.json({ now: { ...now, refunds: back?.amount || 0 }, before, open: open[0] || { count: 0, total: 0 }, hourly: hourly.rows, items: items.rows.slice(0, 8), low, credit: credit[0]?.total || 0, compare });
});

export default r;
