import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { istDate, publish } from '../lib.js';
import { billSlip, kotSlip, ticketLines } from './escpos.js';
import { onOrderChange } from './orders.js';

const { Schema, model } = mongoose;
const Id = Schema.Types.ObjectId;
export const BILLS = '*bills';
const jobSchema = new Schema({
  outletId: { type: Id, required: true }, key: String, name: String, host: String, label: String, data: Buffer,
  status: { type: String, enum: ['waiting', 'sending', 'done', 'failed'], default: 'waiting' }, tries: { type: Number, default: 0 },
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

export async function addJob(outlet, printer, { key, label, data, status = 'waiting' }) {
  try {
    await PrintJob.create({ outletId: outlet._id, key, name: printer.name, host: printer.host, label, data, status });
  } catch (e) {
    if (e.code === 11000) return;
    throw e;
  }
  if (status === 'waiting' && !helperRuns(outlet._id)) publish(outlet._id, 'call', { label: `${label} not printed. The print helper is off.` });
}
const nameOf = (o) => o.tableName || `#${o.number}`;

export async function printKot(outlet, order, kotNo, { copy = false, status } = {}) {
  const lines = ticketLines(order, kotNo);
  for (const station of new Set(lines.map((l) => l.station))) {
    for (const p of outlet.printers.filter((x) => x.use === station)) {
      // Ticket numbers start again each day, and stay with the food when orders are merged or split.
      const key = copy ? undefined : `kot:${istDate(lines[0].sentAt)}:${kotNo}:${station}:${p._id}`;
      await addJob(outlet, p, { key, status, label: `Kitchen ticket ${kotNo} for ${nameOf(order)}`, data: kotSlip(order, kotNo, station, { width: p.width, copy }) });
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

/** New kitchen tickets print by themselves. A sale made offline was cooked long ago, so its ticket is only recorded. */
onOrderChange(async (outlet, order, { late } = {}) => {
  if (!outlet.printers?.some((p) => p.use !== BILLS)) return;
  const since = Date.now() - 10 * 60000;
  const fresh = new Set(order.lines.filter((l) => l.kotNo && l.sentAt >= since && l.status !== 'void').map((l) => l.kotNo));
  for (const kotNo of fresh) await printKot(outlet, order, kotNo, { status: late ? 'done' : undefined });
});
