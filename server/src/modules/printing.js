import { Router } from 'express';
import { z } from 'zod';
import { allow, audit, badKeyLimit, fail, idParam, parse, publish, token } from '../lib.js';
import { Order, Outlet } from '../models.js';
import { repeatNote, testSlip } from '../services/escpos.js';
import { logIn } from '../services/orders.js';
import { addJob, BILLS, hashToken, helperRuns, helperSeenAt, printAlerts, printBill, PrintJob, printKot, sawHelper } from '../services/printing.js';

const r = Router();
const manager = allow('manager');
const staff = allow('manager', 'cashier', 'captain', 'kitchen');
const MAX_TRIES = 20;

r.get('/print/status', manager, async (req, res) => {
  const [failed, waiting] = await Promise.all([
    PrintJob.find({ outletId: req.outletId, status: 'failed' }, 'name label error createdAt').sort({ createdAt: -1 }).limit(20).lean(),
    PrintJob.countDocuments({ outletId: req.outletId, status: { $in: ['waiting', 'sending'] } }),
  ]);
  res.json({ on: helperRuns(req.outletId), seenAt: helperSeenAt(req.outletId), waiting, failed });
});
r.get('/print/alerts', staff, async (req, res) => res.json(await printAlerts(req.outletId)));
r.post('/print/jobs/:id/clear', staff, async (req, res) => {
  const j = await PrintJob.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, status: { $in: ['failed', 'waiting', 'sending'] } }, { status: 'cleared', clearedBy: req.user.name });
  if (!j) fail(404, 'This has already printed or been cleared');
  await logIn(undefined, req.outletId, req.user, 'Print alert cleared', `${j.label} (${j.name})`);
  publish(req.outletId, 'data', { path: '/print' });
  res.json({ ok: true });
});
r.post('/print/token', manager, async (req, res) => {
  const secret = token(24);
  await Outlet.updateOne({ _id: req.outletId }, { printToken: hashToken(secret) });
  await audit(req, 'Print helper key replaced');
  res.json({ secret });
});
r.post('/printers/:id/test', manager, async (req, res) => {
  const p = req.outlet.printers.id(idParam(req));
  if (!p) fail(404, 'Printer not found');
  await addJob(req.outlet, p, { label: `Test page for ${p.name}`, data: testSlip(p.name, p.width) });
  res.json({ ok: true });
});
r.post('/print/jobs/:id/retry', staff, async (req, res) => {
  const j = await PrintJob.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, status: 'failed' }, { status: 'waiting', tries: 0, createdAt: new Date() });
  if (!j) fail(404, 'Nothing to print again');
  publish(req.outletId, 'data', { path: '/print' });
  res.json({ ok: true });
});
r.post('/orders/:id/print-bill', allow('manager', 'cashier'), async (req, res) => {
  const { copy } = parse(z.object({ copy: z.boolean().default(false) }), req.body);
  const o = await Order.findOne({ _id: idParam(req), outletId: req.outletId, status: { $in: ['billed', 'paid', 'refunded', 'nocharge'] } });
  if (!o) fail(409, 'This order has no bill to print');
  if (!req.outlet.printers.some((p) => p.use === BILLS)) fail(409, 'No bill printer is set up');
  // The first print of each stage is the original. Any later one is marked and recorded, whatever the till says.
  const before = await Order.findOneAndUpdate({ _id: o._id }, { $addToSet: { billPrints: o.status } }).lean();
  const again = !!before.billPrints?.includes(o.status);
  if (again && !copy) await logIn(undefined, req.outletId, req.user, 'Bill printed again', o.invoiceNo || `Order ${o.number}`);
  await printBill(req.outlet, o, copy || again);
  res.json({ ok: true });
});
r.post('/orders/:id/print-kot', allow('manager', 'cashier', 'captain'), async (req, res) => {
  const { kotNo } = parse(z.object({ kotNo: z.number().int().min(1) }), req.body);
  const o = await Order.findOne({ _id: idParam(req), outletId: req.outletId, 'lines.kotNo': kotNo });
  if (!o) fail(404, 'Kitchen ticket not found');
  await printKot(req.outlet, o, kotNo, { copy: true });
  res.json({ ok: true });
});
export default r;

/* ---- the print helper: a small program on a computer in the restaurant ---- */
export const publicRouter = Router();
async function helperOutlet(req) {
  const key = /^Bearer (.{20,100})$/.exec(req.get('authorization') || '')?.[1];
  const outlet = key && (await Outlet.findOne({ printToken: hashToken(key) }));
  if (!outlet) fail(401, 'This print helper key is not valid');
  sawHelper(outlet._id);
  return outlet;
}
const helperLimit = badKeyLimit();
publicRouter.get('/print/jobs', helperLimit, async (req, res) => {
  const outlet = await helperOutlet(req);
  const now = Date.now();
  // A ticket that waited half an hour is no longer useful in the kitchen, so staff decide about it.
  const old = await PrintJob.updateMany({ outletId: outlet._id, status: 'waiting', createdAt: { $lt: new Date(now - 30 * 60000) } }, { status: 'failed', error: 'Waited too long' });
  if (old.modifiedCount) publish(outlet._id, 'data', { path: '/print' });
  const jobs = [];
  while (jobs.length < 10) {
    const j = await PrintJob.findOneAndUpdate(
      { outletId: outlet._id, $or: [{ status: 'waiting', $or: [{ sentAt: null }, { sentAt: { $lt: new Date(now - 5000) } }] }, { status: 'sending', sentAt: { $lt: new Date(now - 60000) } }] },
      { status: 'sending', sentAt: new Date() }, { sort: { createdAt: 1 } },
    ).lean();
    if (!j) break;
    const data = Buffer.from(j.data.buffer);
    jobs.push({ id: j._id, host: j.host, data: (j.maybe || j.status === 'sending' ? Buffer.concat([repeatNote(), data]) : data).toString('base64') });
  }
  res.json(jobs);
});
publicRouter.post('/print/jobs/:id', helperLimit, async (req, res) => {
  const outlet = await helperOutlet(req);
  const b = parse(z.object({ ok: z.boolean(), begun: z.boolean().default(false), error: z.string().max(200).default('') }), req.body);
  const j = await PrintJob.findOne({ _id: idParam(req), outletId: outlet._id, status: 'sending' });
  if (!j) return res.json({ ok: true });
  if (b.ok) j.status = 'done';
  else {
    j.tries += 1;
    j.status = j.tries >= MAX_TRIES ? 'failed' : 'waiting';
    j.maybe = j.maybe || b.begun;
    j.error = b.error;
  }
  await j.save();
  publish(outlet._id, 'data', { path: '/print' });
  return res.json({ ok: true });
});
