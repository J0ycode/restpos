import mongoose from 'mongoose';
import { fail } from '../lib.js';
import { onOrderChange } from './orders.js';

const { Schema, model } = mongoose;
const Id = Schema.Types.ObjectId;
const env = (k) => process.env[k] || '';
const sentSchema = new Schema({
  outletId: { type: Id, required: true, index: true }, orderId: { type: Id, required: true }, kind: String, to: String,
  status: { type: String, enum: ['sending', 'sent', 'failed'], default: 'sending' }, error: String, messageId: String,
}, { timestamps: true });
// Each update goes out once, however often the order changes afterwards.
sentSchema.index({ orderId: 1, kind: 1 }, { unique: true });
export const GuestMessage = model('GuestMessage', sentSchema);

const connected = () => !!(env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_ID') && /^https?:\/\//.test(env('PUBLIC_URL')) && URL.canParse(env('PUBLIC_URL')));
export const ordersReady = () => connected() && !!env('WHATSAPP_ORDER_TEMPLATE');
export const offersReady = () => connected() && !!env('WHATSAPP_OFFER_TEMPLATE');

/** Without a country code WhatsApp guesses one, so Indian numbers get theirs here. */
export const fullPhone = (phone) => {
  const raw = String(phone || '').trim();
  const d = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return `+${d}`;
  const local = d.replace(/^0+/, '');
  return local.length === 10 ? `+91${local}` : `+${local}`;
};

export async function sendTemplate(name, to, values) {
  let res;
  let data;
  try {
    res = await fetch(`${env('WHATSAPP_URL') || 'https://graph.facebook.com'}/${env('WHATSAPP_VERSION') || 'v27.0'}/${env('WHATSAPP_PHONE_ID')}/messages`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: fullPhone(to), type: 'template',
        template: { name, language: { code: env('WHATSAPP_LANG') || 'en' }, components: [{ type: 'body', parameters: values.map((text) => ({ type: 'text', text: String(text).replace(/\s+/g, ' ').trim() })) }] },
      }),
    });
    data = await res.json();
  } catch {
    fail(409, 'WhatsApp did not answer');
  }
  if (!res.ok) fail(409, `WhatsApp refused this: ${String(data?.error?.error_data?.details || data?.error?.message || `error ${res.status}`).slice(0, 200)}`);
  return data.messages?.[0]?.id;
}

const SAYS = { accepted: 'has been accepted', ready: 'is ready to collect', dispatched: 'is on its way', cancelled: 'was cancelled', paid: 'is paid', bill: 'has its bill ready' };
export const sendUpdate = (outlet, order, kind) => sendTemplate(env('WHATSAPP_ORDER_TEMPLATE'), order.customer.phone, [
  order.customer.name || 'guest', outlet.name, SAYS[kind], new URL(`/track/${order.trackToken}`, env('PUBLIC_URL')).href,
]);

function due(o) {
  if (o.status === 'cancelled') return ['cancelled'];
  if (o.needsAccept) return [];
  const list = ['accepted'];
  if (o.type === 'pickup' && o.stage === 'ready') list.push('ready');
  if (o.stage === 'dispatched') list.push('dispatched');
  if (o.status === 'paid') list.push('paid');
  return list;
}
/** Only guests who ticked the box on the order page get these. */
onOrderChange(async (outlet, o) => {
  if (!o.updates || !o.customer?.phone || !ordersReady()) return;
  for (const kind of due(o)) {
    let m;
    try {
      m = await GuestMessage.create({ outletId: outlet._id, orderId: o._id, kind, to: o.customer.phone });
    } catch (e) {
      if (e.code === 11000) continue;
      throw e;
    }
    try {
      Object.assign(m, { status: 'sent', messageId: await sendUpdate(outlet, o, kind) });
    } catch (e) {
      Object.assign(m, { status: 'failed', error: e.message });
    }
    await m.save();
  }
});
export const sendOffer = (to, outletName, text, stop) => sendTemplate(env('WHATSAPP_OFFER_TEMPLATE'), to, [outletName, text, stop]);
