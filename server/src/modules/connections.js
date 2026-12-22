import { Router } from 'express';
import { z } from 'zod';
import { allow, audit, fail, idParam, parse, publish, validSignature } from '../lib.js';
import { Order } from '../models.js';
import { backupNow, listBackups } from '../services/backups.js';
import { checkLink, confirmPaid, linkFor, PayLink, razorpayReady, refundPayment } from '../services/razorpay.js';
import { GuestMessage, offersReady, ordersReady, sendUpdate } from '../services/whatsapp.js';

const r = Router();
const manager = allow('manager');
const till = allow('manager', 'cashier');
const env = (k) => process.env[k] || '';

r.get('/connections', manager, async (req, res) => {
  res.json({
    razorpay: { on: razorpayReady(), test: env('RAZORPAY_KEY_ID').startsWith('rzp_test_'), webhook: !!env('RAZORPAY_WEBHOOK_SECRET') },
    whatsapp: { orders: ordersReady(), offers: offersReady(), failed: await GuestMessage.find({ outletId: req.outletId, status: 'failed' }, 'to kind error createdAt').sort({ createdAt: -1 }).limit(10).lean() },
  });
});

/* ---- online payment ---- */
const findOrder = async (req) => (await Order.findOne({ _id: idParam(req), outletId: req.outletId })) || fail(404, 'Order not found');
r.post('/orders/:id/pay-link', till, async (req, res) => {
  const o = await findOrder(req);
  const { url, amount } = await linkFor(o, o.trackToken);
  res.json({ url, amount });
});
r.post('/orders/:id/pay-link/check', till, async (req, res) => {
  const link = await PayLink.findOne({ orderId: idParam(req), outletId: req.outletId, live: true, status: 'open' });
  if (link) await checkLink(link);
  res.json({ status: (await findOrder(req)).status });
});
r.get('/pay-links', till, async (req, res) => {
  const list = await PayLink.find({ outletId: req.outletId, status: 'review' }).sort({ updatedAt: -1 }).lean();
  const orders = new Map((await Order.find({ _id: { $in: list.map((l) => l.orderId) } }, 'number tableName invoiceNo').lean()).map((o) => [String(o._id), o]));
  res.json(list.map((l) => ({ ...l, order: orders.get(String(l.orderId)) })));
});
const review = async (req) => (await PayLink.findOne({ _id: idParam(req), outletId: req.outletId, status: 'review' })) || fail(404, 'This payment was already dealt with');
r.post('/pay-links/:id/refund', manager, async (req, res) => {
  const link = await review(req);
  const ref = await refundPayment(link.paymentId, link.amount, `link-${link._id}`);
  await PayLink.updateOne({ _id: link._id }, { status: 'refunded', note: ref });
  await audit(req, 'Online payment sent back', `${(link.amount / 100).toFixed(2)} (${link.paymentId})`);
  publish(req.outletId, 'data', { path: '/pay-links' });
  res.json({ ok: true });
});
r.post('/pay-links/:id/done', manager, async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(1, 'Say what you did').max(200) }), req.body);
  const link = await review(req);
  await PayLink.updateOne({ _id: link._id }, { status: 'done', note: reason });
  await audit(req, 'Online payment checked', `${(link.amount / 100).toFixed(2)} (${link.paymentId}): ${reason}`);
  publish(req.outletId, 'data', { path: '/pay-links' });
  res.json({ ok: true });
});

/* ---- WhatsApp ---- */
r.post('/orders/:id/whatsapp', till, async (req, res) => {
  const o = await findOrder(req);
  if (!ordersReady()) fail(409, 'WhatsApp is not set up');
  if (!o.invoiceNo) fail(409, 'Print the bill first');
  if (!o.customer?.phone) fail(409, 'Add the customer’s phone number first');
  await sendUpdate(req.outlet, o, 'bill');
  await audit(req, 'Bill sent on WhatsApp', `${o.invoiceNo} to ${o.customer.phone}`);
  res.json({ ok: true });
});

/* ---- backups of the whole database ---- */
r.get('/backups', allow(), async (_req, res) => res.json(await listBackups()));
r.post('/backups', allow(), async (req, res) => {
  await backupNow();
  await audit(req, 'Full backup made');
  res.json(await listBackups());
});
export default r;

export const publicRouter = Router();
publicRouter.post('/webhooks/razorpay', async (req, res) => {
  const secret = env('RAZORPAY_WEBHOOK_SECRET');
  if (!secret || !validSignature(secret, req.rawBody || Buffer.alloc(0), req.get('x-razorpay-signature'))) fail(401, 'Bad signature');
  const got = req.body?.payload?.payment_link?.entity;
  const p = req.body?.payload?.payment?.entity;
  // Other events are welcome but need nothing done. Any other error makes the service send this one again.
  if (req.body?.event === 'payment_link.paid' && typeof got?.id === 'string' && typeof p?.id === 'string') {
    const link = await PayLink.findOne({ linkId: got.id });
    if (link) await confirmPaid(link, { paymentId: p.id, amount: got.amount_paid, method: p.method });
  }
  res.json({ ok: true });
});
