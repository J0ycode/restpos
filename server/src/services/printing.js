import { createHash } from 'node:crypto';
import { isDuplicate, model, Schema } from '../db.js';
import { istDate, publish } from '../lib.js';
import { Order, Outlet } from '../models.js';
import { billSlip, kotSlip, ticketLines } from './escpos.js';
import { onOrderChange } from './orders.js';

const Id = Schema.Types.ObjectId;
export const BILLS = '*bills';
const jobSchema = new Schema({
  outletId: { type: Id, required: true }, key: String, name: String, host: String, label: String, data: Buffer,
  status: { type: String, enum: ['waiting', 'sending', 'done', 'failed', 'cleared'], default: 'waiting' }, clearedBy: String, tries: { type: Number, default: 0 },
  maybe: Boolean, sentAt: Date, error: String, createdAt: { type: Date, default: Date.now, expires: 3 * 86400 },
});
// One kitchen ticket is one job, even when several people save the order at the same moment.
jobSchema.index({ outletId: 1, key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
jobSchema.index({ outletId: 1, status: 1, createdAt: 1 });
export const PrintJob = model('PrintJob', jobSchema);
export const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

/* The print helper asks for work every few seconds. When it stops asking, nothing will come out of the printers. */
const seen = new Map();
export const sawHelper = (outletId) => seen.set(String(outletId), Date.now());
export const helperSeenAt = (outletId) => seen.get(String(outletId)) || null;
export const helperRuns = (outletId) => Date.now() - (helperSeenAt(outletId) || 0) < 30000;

export async function addJob(outlet, printer, { key, label, data, status = 'waiting', error, createdAt }) {
  try {
    await PrintJob.create({ outletId: outlet._id, key, name: printer.name, host: printer.host, label, data, status, error, createdAt });
  } catch (e) {
    if (isDuplicate(e)) return;
    throw e;
  }
  if (status === 'failed' || !helperRuns(outlet._id)) publish(outlet._id, 'data', { path: '/print' });
}
/** Everything that has not come out of a printer when it should have. It stays here until it prints or someone clears it. */
export async function printAlerts(outletId) {
  const on = helperRuns(outletId);
  const stuck = on ? { $or: [{ tries: { $gte: 2 } }, { createdAt: { $lt: new Date(Date.now() - 60000) } }] } : {};
  const jobs = await PrintJob.find({ outletId, $or: [{ status: 'failed' }, { status: { $in: ['waiting', 'sending'] }, ...stuck }] }, 'name label error status createdAt').sort({ createdAt: 1 }).limit(100).lean();
  return jobs.map(({ status, error, ...j }) => ({ ...j, failed: status === 'failed', error: status !== 'failed' && !on ? 'The print helper is off' : error || 'The printer is not answering' }));
}
/** An id begins with the second it was made. */
const addedAt = (id) => parseInt(id.slice(0, 8), 16) * 1000;
const nameOf = (o) => o.tableName || `#${o.number}`;
/** Whether a ticket already came out of some printer, or staff cleared it. */
const printedBefore = (outlet, ticket) => PrintJob.exists({ outletId: outlet._id, key: new RegExp(`^${ticket.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`), status: { $in: ['done', 'cleared'] } });

export async function printKot(outlet, order, kotNo, { copy = false, status, error } = {}) {
  const lines = ticketLines(order, kotNo);
  for (const station of new Set(lines.map((l) => l.station))) {
    // Ticket numbers start again each day, and stay with the food when orders are merged or split.
    const ticket = `kot:${istDate(lines[0].sentAt)}:${kotNo}:${station}:`;
    // Another printer may have been given this station since, and must not print the food again.
    if (!copy && await printedBefore(outlet, ticket)) continue;
    for (const p of outlet.printers.filter((x) => x.use === station)) {
      // A printer added just now must not print food that was sent before it was there.
      if (!copy && addedAt(p._id) > lines[0].sentAt) continue;
      // A ticket found late has already waited since its food was sent.
      await addJob(outlet, p, { ...(!copy && { key: `${ticket}${p._id}`, createdAt: lines[0].sentAt }), status, error, label: `Kitchen ticket ${kotNo} for ${nameOf(order)}`, data: kotSlip(order, kotNo, station, { width: p.width, copy }) });
    }
  }
}
export async function printBill(outlet, order, copy) {
  const payText = outlet.upiId && order.status === 'billed'
    ? `upi://pay?${new URLSearchParams({ pa: outlet.upiId, pn: outlet.name.slice(0, 40), am: (order.totals.total / 100).toFixed(2), cu: 'INR', tn: order.invoiceNo })}` : '';
  for (const p of outlet.printers.filter((x) => x.use === BILLS)) {
    await addJob(outlet, p, { label: `Bill for ${nameOf(order)}`, data: billSlip(order, outlet, { width: p.width, copy, payText }) });
  }
}

// The till printed a paper ticket for a sale made offline. If it did not say so, staff decide, because the food may be long gone.
const OFFLINE = { paper: { status: 'done' }, check: { status: 'failed', error: 'Sold offline. Ask the kitchen before printing it.' } };

// As long as a ticket may wait for its printer, and longer than the time between two runs of a schedule.
const LOOK_BACK = 30 * 60000;

/** New kitchen tickets print by themselves. Doing this twice is safe, because each ticket has its own key. */
async function printNew(outlet, order) {
  if (!outlet.printers?.some((p) => p.use !== BILLS)) return;
  const since = Date.now() - LOOK_BACK;
  const fresh = new Set(order.lines.filter((l) => l.kotNo && l.sentAt >= since && l.status !== 'void').map((l) => l.kotNo));
  for (const kotNo of fresh) await printKot(outlet, order, kotNo, OFFLINE[order.offline]);
}
onOrderChange(printNew);

/** Finds tickets that were saved but never queued, such as when the server stopped at that moment. */
export async function findMissed() {
  for (const outlet of await Outlet.find({ 'printers.0': { $exists: true } })) {
    try {
      const since = new Date(Date.now() - LOOK_BACK);
      for (const order of await Order.find({ outletId: outlet._id, 'lines.sentAt': { $gte: since } })) await printNew(outlet, order);
    } catch (e) {
      console.error(`Kitchen tickets of outlet ${outlet._id}:`, e.message);
    }
  }
}
