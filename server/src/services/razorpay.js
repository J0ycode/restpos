import mongoose from 'mongoose';
import { audit, fail, HttpError, publish } from '../lib.js';
import { Order, Outlet } from '../models.js';
import { billOrder, onOrderChange, recalc, settle, withOrder } from './orders.js';

const { Schema, model } = mongoose;
const Id = Schema.Types.ObjectId;
const DAY = 86400000;
const env = (k) => process.env[k] || '';
const linkSchema = new Schema({
  outletId: { type: Id, required: true }, orderId: { type: Id, required: true, index: true }, amount: Number,
  linkId: { type: String, index: true }, url: String, paymentId: String, method: String, note: String, checkedAt: Date,
  // review: the money arrived, but the bill could not be closed with it. A manager has to look.
  status: { type: String, enum: ['making', 'open', 'paid', 'closed', 'review', 'refunded', 'done'], default: 'making' },
  live: Boolean, closing: Boolean,
}, { timestamps: true });
// An order never has two payment pages open at once, so nobody can pay it twice.
linkSchema.index({ orderId: 1, live: 1 }, { unique: true, partialFilterExpression: { live: true } });
linkSchema.index({ outletId: 1, status: 1 });
export const PayLink = model('PayLink', linkSchema);

export const razorpayReady = () => !!(env('RAZORPAY_KEY_ID') && env('RAZORPAY_KEY_SECRET'));

async function call(method, path, body, headers = {}) {
  let res;
  let data;
  try {
    res = await fetch(`${env('RAZORPAY_URL') || 'https://api.razorpay.com'}/v1${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000), body: body && JSON.stringify(body),
      headers: { Authorization: `Basic ${Buffer.from(`${env('RAZORPAY_KEY_ID')}:${env('RAZORPAY_KEY_SECRET')}`).toString('base64')}`, 'Content-Type': 'application/json', ...headers },
    });
    data = await res.json();
  } catch {
    fail(409, 'The payment service did not answer. Try again in a moment.');
  }
  if (!res.ok) fail(409, `The payment service refused this: ${String(data?.error?.description || `error ${res.status}`).slice(0, 200)}`);
  return data;
}

/** The bill is closed only when the amount received is exactly what the bill says now. Safe to call twice. */
export async function confirmPaid(link, { paymentId, amount, method }) {
  if (!['making', 'open', 'closed'].includes(link.status)) return;
  const outlet = await Outlet.findById(link.outletId);
  const got = { paymentId, method, amount };
  let why = 'The outlet no longer exists';
  try {
    if (outlet) {
      await withOrder(outlet, link.orderId, async (o, s) => {
        recalc(o);
        if (o.totals.total !== amount) fail(409, 'The bill changed after the payment page was opened');
        await settle(o, outlet, [{ mode: 'online', amount, ref: paymentId, gateway: 'razorpay' }], 'Online payment', s);
        await PayLink.updateOne({ _id: link._id }, { $set: { ...got, status: 'paid' }, $unset: { live: 1, closing: 1 } }, { session: s });
        await audit({ outletId: outlet._id, user: { name: 'Online payment' } }, 'Paid online', `${o.invoiceNo}: ${(amount / 100).toFixed(2)} (${paymentId})`, s);
      }, ['billed']);
      return;
    }
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    why = e.message;
  }
  // The webhook and the regular check can arrive together. Whoever lost finds the link already marked paid.
  const kept = await PayLink.findOneAndUpdate({ _id: link._id, status: { $in: ['making', 'open', 'closed'] } }, { $set: { ...got, status: 'review', note: why }, $unset: { live: 1, closing: 1 } });
  if (!kept) return;
  const o = await Order.findById(link.orderId, 'tableName number').lean();
  const label = o?.tableName || `#${o?.number}`;
  await audit({ outletId: link.outletId, user: { name: 'Online payment' } }, 'Online payment needs checking', `${label}: ${(amount / 100).toFixed(2)} (${paymentId}). ${why}`);
  publish(link.outletId, 'call', { label: `Online payment for ${label} needs checking. See Cash.` });
  publish(link.outletId, 'data', { path: '/pay-links' });
}

/** Asks the payment service about one page, in case its message never reached this server. */
export async function checkLink(link) {
  const now = await call('GET', `/payment_links/${link.linkId}`);
  await PayLink.updateOne({ _id: link._id }, { checkedAt: new Date() });
  if (now.status === 'paid') {
    const p = now.payments?.[0];
    await confirmPaid(link, { paymentId: p?.payment_id || link.linkId, amount: now.amount_paid, method: p?.method });
  } else if (['cancelled', 'expired'].includes(now.status)) {
    await PayLink.updateOne({ _id: link._id, status: { $in: ['open', 'making'] } }, { $set: { status: 'closed' }, $unset: { live: 1, closing: 1 } });
  }
  return now.status;
}
async function closeLink(link) {
  // If the service is down, the regular check keeps trying until the page is closed.
  await PayLink.updateOne({ _id: link._id, live: true }, { closing: true });
  try {
    await call('POST', `/payment_links/${link.linkId}/cancel`);
  } catch (e) {
    // Refused when it is already paid or has run out. Its own status says which.
    if ((await checkLink(link)) === 'created') throw e;
    return;
  }
  await PayLink.updateOne({ _id: link._id, status: 'open' }, { $set: { status: 'closed' }, $unset: { live: 1, closing: 1 } });
}

const siteUrl = () => (/^https:\/\//.test(env('PUBLIC_URL')) && URL.canParse(env('PUBLIC_URL')) ? env('PUBLIC_URL') : '');
/** The payment page for a printed bill. Asking again returns the same page while the total has not changed. */
export async function linkFor(order, track) {
  if (!razorpayReady()) fail(409, 'Online payment is not set up');
  if (order.status !== 'billed') fail(409, 'Print the bill first');
  const amount = order.totals.total;
  if (amount < 100) fail(409, 'This bill is too small to pay online');
  const old = await PayLink.findOne({ orderId: order._id, live: true });
  if (old?.status === 'open' && old.amount === amount && !old.closing) return old;
  if (old?.linkId) await closeLink(old);
  else if (old && Date.now() - old.createdAt > 60000) await PayLink.deleteOne({ _id: old._id });
  else if (old) fail(409, 'The payment page is being prepared. Try again in a moment.');
  let link;
  try {
    link = await PayLink.create({ outletId: order.outletId, orderId: order._id, amount, live: true });
  } catch (e) {
    if (e.code !== 11000) throw e;
    fail(409, 'The payment page is being prepared. Try again in a moment.');
  }
  try {
    const site = siteUrl();
    const made = await call('POST', '/payment_links/', {
      amount, currency: 'INR', reference_id: String(link._id), description: `Bill ${order.invoiceNo}`, expire_by: Math.floor((Date.now() + DAY) / 1000),
      notify: { sms: false, email: false }, reminder_enable: false,
      ...(site && track && { callback_url: new URL(`/track/${track}`, site).href, callback_method: 'get' }),
    });
    Object.assign(link, { linkId: made.id, url: made.short_url, status: 'open', checkedAt: new Date() });
    await link.save();
  } catch (e) {
    // Nobody was given the address of this page, so it cannot be paid.
    await PayLink.deleteOne({ _id: link._id });
    throw e;
  }
  // The bill may have been paid in cash or reopened while the page was being made.
  const now = await Order.findById(order._id);
  if (now?.status !== 'billed' || now.totals.total !== amount) {
    await closeLink(link);
    fail(409, 'The bill just changed. Try again.');
  }
  return link;
}

/** Website orders have a fixed bill once staff accept them, so the guest can pay without waiting for a printed one. */
export const canPayOnline = (o) => razorpayReady() && !o.needsAccept && !o.prepaid && o.totals.total >= 100 && (o.status === 'billed' || (o.status === 'open' && o.channel === 'web'));
export async function payOnline(orderId, track) {
  let o = await Order.findById(orderId);
  if (!o || !canPayOnline(o)) fail(409, 'This order cannot be paid online right now. Please ask the staff.');
  if (o.status === 'open') {
    const outlet = await Outlet.findById(o.outletId);
    try {
      o = await withOrder(outlet, o._id, (x, s) => billOrder(x, outlet, 'Online payment', s));
    } catch (e) {
      // A double tap: the first one already made the bill.
      if (!(e instanceof HttpError)) throw e;
      o = await Order.findById(orderId);
      if (o.status !== 'billed') throw e;
    }
  }
  return linkFor(o, track);
}

/** The same key always means the same refund, so trying again after a lost reply never pays back twice. */
export async function refundPayment(paymentId, amount, key) {
  const r = await call('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, { amount, speed: 'normal' }, { 'X-Refund-Idempotency': key });
  if (r.status === 'failed') fail(409, 'The payment service could not send this refund');
  return r.id;
}

const quiet = (e) => console.error('Payment page:', e.message);
onOrderChange(async (_outlet, o) => {
  if (!razorpayReady()) return;
  const link = await PayLink.findOne({ orderId: o._id, live: true, status: 'open' });
  if (link && (o.status !== 'billed' || o.totals.total !== link.amount)) await closeLink(link).catch(quiet);
});

let checking = false;
export async function checkLinks(age = 15000) {
  if (checking || !razorpayReady()) return;
  checking = true;
  try {
    const list = await PayLink.find({ live: true, status: 'open', checkedAt: { $lt: new Date(Date.now() - age) } }).sort({ checkedAt: 1 }).limit(10);
    for (const link of list) await (link.closing ? closeLink(link) : checkLink(link)).catch(async (e) => { quiet(e); await PayLink.updateOne({ _id: link._id }, { checkedAt: new Date() }); });
  } finally {
    checking = false;
  }
}
