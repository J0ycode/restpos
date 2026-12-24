import { Router } from 'express';
import { offersReady, sendOffer } from '../services/whatsapp.js';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { model, Schema, sql } from '../db.js';
import { allow, audit, fail, idParam, istDate, parse, publish, sign, token, tx, zMoney, zName, zPhone, zText } from '../lib.js';
import { Coupon, Customer, Order, Outlet, Reservation } from '../models.js';
import { outletBySlug } from '../services/orders.js';

const Id = Schema.Types.ObjectId;
const outletId = { type: Id, ref: 'Outlet', required: true, index: true };
const stamped = { timestamps: true };
const HOUR = 3600000;
const DAY = 24 * HOUR;

/* ---- models ---- */
const DEFAULT_TIERS = [{ name: 'Silver', minSpend: 500000 }, { name: 'Gold', minSpend: 2000000 }, { name: 'Platinum', minSpend: 5000000 }];
export const GuestSetting = model('GuestSetting', new Schema({
  outletId: { type: Id, ref: 'Outlet', required: true, unique: true },
  screenToken: { type: String, unique: true },
  waitlistOpen: { type: Boolean, default: false },
  tiers: { type: [{ _id: false, name: String, minSpend: Number }], default: DEFAULT_TIERS },
}, stamped));

// Kept by phone number, not by customer, so an opt-out survives the customer being deleted and added again.
const consentSchema = new Schema({
  outletId, phoneKey: { type: String, required: true }, optIn: { type: Boolean, required: true },
  at: { type: Date, required: true }, source: String, token: { type: String, unique: true },
}, stamped);
consentSchema.index({ outletId: 1, phoneKey: 1 }, { unique: true });
export const Consent = model('MarketingConsent', consentSchema);

export const Campaign = model('Campaign', new Schema({
  outletId, segment: String, tier: String, message: String, code: String, provider: String, by: String,
}, stamped));
const messageSchema = new Schema({
  outletId, campaignId: { type: Id, required: true }, customerId: Id, name: String, phone: String, phoneKey: String, text: String,
  status: { type: String, enum: ['pending', 'opened', 'sending', 'sent', 'failed', 'skipped'], default: 'pending' }, at: Date,
}, stamped);
messageSchema.index({ campaignId: 1, phoneKey: 1 }, { unique: true });
export const CampaignMessage = model('CampaignMessage', messageSchema);

const ticketSchema = new Schema({ outletId, reservationId: { type: Id, required: true, unique: true }, token: { type: String, unique: true } }, stamped);
ticketSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 86400 });
export const WaitTicket = model('WaitTicket', ticketSchema);

/* ---- shared helpers ---- */
/** One key for "98000 00010", "+91 9800000010" and "09800000010". */
export const phoneKey = (phone) => {
  const d = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
};
const settingsFor = (id) => GuestSetting.findOneAndUpdate({ outletId: id }, { $setOnInsert: { screenToken: token() } }, { upsert: true, returnDocument: 'after' });

/** A guest ticked the offers box. Anyone can type any number, so this never overrides an earlier opt-out. */
export const allowOffers = (id, phone, source) => Consent.updateOne(
  { outletId: id, phoneKey: phoneKey(phone) }, { $setOnInsert: { optIn: true, at: new Date(), source, token: token() } }, { upsert: true },
);

async function yearSpend(id) {
  const since = new Date();
  since.setFullYear(since.getFullYear() - 1);
  const rows = await sql(`
    SELECT o."customerId" AS "_id",
      COALESCE(sum((o."totals"->>'total')::float8 - (SELECT COALESCE(sum((f->>'amount')::float8), 0) FROM jsonb_array_elements(o."refunds") AS f)), 0) AS "spend"
    FROM "orders" o WHERE o."outletId" = $1 AND o."status" IN ('paid', 'refunded') AND o."paidAt" >= $2::timestamptz AND o."customerId" IS NOT NULL
    GROUP BY 1`, [id, since]);
  return new Map(rows.map((x) => [String(x._id), x.spend]));
}
const tierOf = (tiers, spend) => tiers.filter((t) => spend >= t.minSpend).sort((a, b) => b.minSpend - a.minSpend)[0]?.name || '';

const r = Router();
const manager = allow('manager');
const zToken = z.string().regex(/^[\w-]{24}$/, 'This link is not valid. Please ask the staff.');

/* ---- settings ---- */
const view = (s, outlet) => ({ screenToken: s.screenToken, waitlistOpen: s.waitlistOpen, tiers: s.tiers, slug: outlet.slug });
r.get('/guests/settings', manager, async (req, res) => res.json(view(await settingsFor(req.outletId), req.outlet)));
r.patch('/guests/settings', manager, async (req, res) => {
  const b = parse(z.object({
    waitlistOpen: z.boolean().optional(),
    tiers: z.array(z.object({ name: zName, minSpend: zMoney.min(1) })).max(6)
      .refine((l) => new Set(l.map((t) => t.name.toLowerCase())).size === l.length, 'Give each tier its own name')
      .refine((l) => new Set(l.map((t) => t.minSpend)).size === l.length, 'Give each tier its own amount').optional(),
  }), req.body);
  if (b.tiers) b.tiers.sort((x, y) => x.minSpend - y.minSpend);
  await settingsFor(req.outletId);
  const s = await GuestSetting.findOneAndUpdate({ outletId: req.outletId }, { $set: b }, { returnDocument: 'after' });
  publish(req.outletId, 'data', { path: '/guests/' });
  res.json(view(s, req.outlet));
});
r.post('/guests/screen-token', manager, async (req, res) => {
  await settingsFor(req.outletId);
  const s = await GuestSetting.findOneAndUpdate({ outletId: req.outletId }, { screenToken: token() }, { returnDocument: 'after' });
  await audit(req, 'Order screen link replaced');
  res.json(view(s, req.outlet));
});

/* ---- tiers and consent on the customer record ---- */
r.get('/guests/records', allow('manager', 'cashier', 'captain'), async (req, res) => {
  const [s, spend, consents, customers] = await Promise.all([
    settingsFor(req.outletId), yearSpend(req.outletId), Consent.find({ outletId: req.outletId }).lean(), Customer.find({ outletId: req.outletId }, 'phone').lean(),
  ]);
  const byPhone = new Map(consents.map((c) => [c.phoneKey, c]));
  res.json(customers.map((c) => {
    const yearly = spend.get(String(c._id)) || 0;
    const k = byPhone.get(phoneKey(c.phone));
    return { customerId: c._id, spend: yearly, tier: tierOf(s.tiers, yearly), consent: k ? { optIn: k.optIn, at: k.at, source: k.source } : null };
  }));
});
r.post('/customers/:id/consent', allow('manager', 'cashier'), async (req, res) => {
  const { optIn } = parse(z.object({ optIn: z.boolean() }), req.body);
  const c = await Customer.findOne({ _id: idParam(req), outletId: req.outletId });
  if (!c) fail(404, 'Customer not found');
  const k = await Consent.findOneAndUpdate(
    { outletId: req.outletId, phoneKey: phoneKey(c.phone) },
    { $set: { optIn, at: new Date(), source: `Staff: ${req.user.name}` }, $setOnInsert: { token: token() } },
    { upsert: true, returnDocument: 'after' },
  );
  await audit(req, optIn ? 'Offers allowed' : 'Offers stopped', c.name || c.phone);
  publish(req.outletId, 'data', { path: '/guests/' });
  res.json({ optIn: k.optIn, at: k.at, source: k.source });
});

/* ---- campaigns ---- */
const env = (k) => process.env[k] || '';
const safeUrl = (raw) => {
  if (!URL.canParse(raw)) return false;
  const u = new URL(raw);
  return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname));
};
/** A provider has a label, ready(), and either manual: true (staff open each chat) or send(message). */
const PROVIDERS = {
  chat: { label: 'WhatsApp links you open one by one', manual: true, ready: () => true },
  whatsapp: { label: 'WhatsApp Business, sent for you', ready: offersReady, maxText: 700, send: ({ to, outlet }, { text, stop }) => sendOffer(to, outlet, text, stop) },
  webhook: {
    label: 'Automatic sending service',
    ready: () => safeUrl(env('CAMPAIGN_WEBHOOK_URL')) && env('CAMPAIGN_WEBHOOK_SECRET').length >= 16 && safeUrl(env('PUBLIC_URL')),
    async send(message) {
      const raw = JSON.stringify({ ...message, sentAt: new Date().toISOString() });
      const res = await fetch(env('CAMPAIGN_WEBHOOK_URL'), {
        method: 'POST', body: raw, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', 'X-Signature': sign(env('CAMPAIGN_WEBHOOK_SECRET'), raw) },
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`Campaign service answered ${res.status}`);
    },
  },
};

const zCampaign = z.object({
  segment: z.enum(['regular', 'away', 'birthday', 'tier']), tier: zText().optional(), message: z.string().trim().min(1, 'Write a message').max(1000), code: zText(40).optional(),
});
const PLACEHOLDERS = ['name', 'code', 'outlet'];
async function plan(req) {
  const b = parse(zCampaign, req.body);
  const code = (b.code || '').toUpperCase();
  const unknown = [...b.message.matchAll(/\{(\w*)\}/g)].find((m) => !PLACEHOLDERS.includes(m[1]));
  if (unknown) fail(400, `${unknown[0]} is not a known placeholder. Use {name}, {code} or {outlet}.`);
  if (code && !b.message.includes('{code}')) fail(400, 'Put {code} in the message where the coupon should appear');
  if (!code && b.message.includes('{code}')) fail(400, 'Choose a coupon for {code}');
  if (code) {
    const c = await Coupon.findOne({ outletId: req.outletId, code, active: true });
    if (!c || (c.validTo && c.validTo < istDate()) || (c.usageLimit && c.used >= c.usageLimit)) fail(400, 'This coupon is not active');
  }
  const filter = { outletId: req.outletId };
  if (b.segment === 'regular') filter.visits = { $gte: 5 };
  if (b.segment === 'away') filter.lastVisit = { $lt: new Date(Date.now() - 30 * DAY) };
  if (b.segment === 'birthday') filter.birthday = new RegExp(`^\\d{4}-${istDate().slice(5, 7)}-`);
  let list = await Customer.find(filter, 'name phone').sort({ lastVisit: -1 }).lean();
  if (b.segment === 'tier') {
    const { tiers } = await settingsFor(req.outletId);
    if (!tiers.some((t) => t.name === b.tier)) fail(400, 'Choose a tier');
    const spend = await yearSpend(req.outletId);
    list = list.filter((c) => tierOf(tiers, spend.get(String(c._id)) || 0) === b.tier);
  }
  const agreed = new Set((await Consent.find({ outletId: req.outletId, optIn: true }, 'phoneKey').lean()).map((c) => c.phoneKey));
  const people = new Map();
  for (const c of list) {
    const key = phoneKey(c.phone);
    if (!agreed.has(key) || people.has(key)) continue;
    const values = { name: c.name || 'guest', code, outlet: req.outlet.name };
    people.set(key, { customerId: c._id, name: c.name, phone: c.phone, phoneKey: key, text: b.message.replace(/\{(\w+)\}/g, (_, k) => values[k]) });
  }
  return { ...b, code, matched: list.length, people: [...people.values()] };
}
const findCampaign = async (req) => (await Campaign.findOne({ _id: idParam(req), outletId: req.outletId }).lean()) || fail(404, 'Campaign not found');

r.get('/campaigns', manager, async (req, res) => {
  const [list, counts] = await Promise.all([
    Campaign.find({ outletId: req.outletId }).sort({ createdAt: -1 }).limit(100).lean(),
    sql(`SELECT "campaignId" AS "_id", count(*) AS "total", count(*) FILTER (WHERE "status" IN ('opened', 'sent')) AS "done" FROM "campaignmessages" WHERE "outletId" = $1 GROUP BY 1`, [req.outletId]),
  ]);
  const by = new Map(counts.map((c) => [String(c._id), c]));
  res.json(list.map((c) => ({ ...c, total: by.get(String(c._id))?.total || 0, done: by.get(String(c._id))?.done || 0 })));
});
r.get('/campaigns/options', manager, async (req, res) => {
  const { tiers } = await settingsFor(req.outletId);
  res.json({ tiers: tiers.map((t) => t.name), providers: Object.entries(PROVIDERS).filter(([, p]) => p.ready()).map(([id, p]) => ({ id, label: p.label })) });
});
r.post('/campaigns/preview', manager, async (req, res) => {
  const p = await plan(req);
  res.json({ matched: p.matched, included: p.people.length, samples: p.people.slice(0, 3).map(({ name, text }) => ({ name, text })) });
});
r.post('/campaigns', manager, async (req, res) => {
  const { provider } = parse(z.object({ provider: z.enum(Object.keys(PROVIDERS)) }), { provider: req.body?.provider });
  if (!PROVIDERS[provider].ready()) fail(409, 'This way of sending is not set up');
  const p = await plan(req);
  if (!p.people.length) fail(409, 'Nobody in this group has agreed to receive offers');
  const { maxText } = PROVIDERS[provider];
  if (maxText && p.people.some((x) => x.text.length > maxText)) fail(400, `WhatsApp allows up to ${maxText} letters here. Make the message shorter.`);
  const campaign = await tx(async (session) => {
    const [c] = await Campaign.create([{ outletId: req.outletId, segment: p.segment, tier: p.segment === 'tier' ? p.tier : undefined, message: p.message, code: p.code, provider, by: req.user.name }], { session });
    await CampaignMessage.insertMany(p.people.map((x) => ({ ...x, outletId: req.outletId, campaignId: c._id })), { session });
    await audit(req, 'Campaign created', `${p.people.length} customers`, session);
    return c;
  });
  res.status(201).json(campaign);
});
r.get('/campaigns/:id', manager, async (req, res) => {
  const c = await findCampaign(req);
  const messages = await CampaignMessage.find({ campaignId: c._id, outletId: req.outletId }, 'name phone phoneKey text status at').sort({ _id: 1 }).lean();
  const agreed = new Set((await Consent.find({ outletId: req.outletId, optIn: true }, 'phoneKey').lean()).map((k) => k.phoneKey));
  res.json({ ...c, manual: !!PROVIDERS[c.provider].manual, messages: messages.map(({ phoneKey: key, ...m }) => ({ ...m, allowed: agreed.has(key) })) });
});

/** Consent is checked again right before each message, because people can opt out after the list was made. */
const consentNow = async (m) => (await Customer.exists({ _id: m.customerId, outletId: m.outletId })) && Consent.findOne({ outletId: m.outletId, phoneKey: m.phoneKey, optIn: true }).lean();
r.post('/campaigns/:id/messages/:messageId/open', manager, async (req, res) => {
  const c = await findCampaign(req);
  if (!PROVIDERS[c.provider].manual) fail(409, 'This campaign is sent automatically');
  const m = await CampaignMessage.findOne({ _id: idParam(req, 'messageId'), campaignId: c._id, outletId: req.outletId });
  if (!m) fail(404, 'Message not found');
  const k = await consentNow(m);
  if (!k) fail(409, 'This customer no longer wants offers');
  m.status = 'opened';
  m.at = new Date();
  await m.save();
  res.json({ phone: m.phone, text: m.text, stopPath: `/guest/stop/${k.token}` });
});

const BATCH = 20;
async function sendNext(campaign, outlet, provider) {
  // A message left in "sending" by a crash is picked up again. The service can drop repeats by id.
  const m = await CampaignMessage.findOneAndUpdate(
    { campaignId: campaign._id, outletId: outlet._id, $or: [{ status: 'pending' }, { status: 'sending', at: { $lt: new Date(Date.now() - 5 * 60000) } }] },
    { status: 'sending', at: new Date() }, { returnDocument: 'after' },
  );
  if (!m) return;
  const k = await consentNow(m);
  let status = 'skipped';
  if (k) {
    try {
      const stop = new URL(`/guest/stop/${k.token}`, env('PUBLIC_URL')).href;
      await provider.send({ id: String(m._id), to: m.phone, outlet: outlet.name, text: `${m.text}\n\nStop offers: ${stop}` }, { text: m.text, stop });
      status = 'sent';
    } catch (e) {
      console.error('Campaign message failed:', e.message);
      status = 'failed';
    }
  }
  await CampaignMessage.updateOne({ _id: m._id }, { status, at: new Date() });
}
r.post('/campaigns/:id/send', manager, async (req, res) => {
  const { retry } = parse(z.object({ retry: z.boolean().default(false) }), req.body);
  const c = await findCampaign(req);
  const provider = PROVIDERS[c.provider];
  if (provider.manual) fail(409, 'Open each chat yourself for this campaign');
  if (!provider.ready()) fail(409, 'This way of sending is not set up');
  if (retry) await CampaignMessage.updateMany({ campaignId: c._id, outletId: req.outletId, status: 'failed' }, { status: 'pending' });
  await Promise.all(Array.from({ length: BATCH }, () => sendNext(c, req.outlet, provider)));
  const count = (status) => CampaignMessage.countDocuments({ campaignId: c._id, outletId: req.outletId, status });
  const [left, failed] = await Promise.all([count('pending'), count('failed')]);
  res.json({ left, failed });
});

/* ---- pages without sign-in ---- */
export const publicRouter = Router();
const writeLimit = rateLimit({ windowMs: 10 * 60000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests from this network. Please ask the staff.' } });

publicRouter.get('/public/screen/:token', async (req, res) => {
  const s = await GuestSetting.findOne({ screenToken: parse(zToken, req.params.token) }).lean();
  if (!s) fail(404, 'This screen link is no longer valid. Get a new one from the manager.');
  const [outlet, orders] = await Promise.all([
    Outlet.findById(s.outletId, 'name').lean(),
    Order.find({
      outletId: s.outletId, type: 'pickup', needsAccept: false, status: { $in: ['open', 'billed', 'paid'] }, stage: { $in: ['preparing', 'ready'] },
      createdAt: { $gte: new Date(Date.now() - 4 * HOUR) },
    }, 'number stage updatedAt lines.status').sort({ createdAt: 1 }).lean(),
  ]);
  const preparing = [];
  const ready = [];
  for (const o of orders) {
    const live = o.lines.map((l) => l.status).filter((x) => !['void', 'new', 'requested'].includes(x));
    if (!live.length) continue;
    if (o.stage !== 'ready' && !live.every((x) => ['ready', 'served'].includes(x))) preparing.push(o.number);
    // Orders nobody marked as collected leave the screen by themselves.
    else if (Date.now() - o.updatedAt < 45 * 60000) ready.push(o.number);
  }
  res.json({ outlet: outlet.name, preparing, ready });
});

const waiting = (id) => ({ outletId: id, kind: 'waitlist', status: 'booked', at: { $gte: new Date(Date.now() - 12 * HOUR), $lte: new Date() } });
async function waitlistOutlet(slug) {
  const outlet = await outletBySlug(parse(zText(40), slug));
  if (!outlet) fail(404, 'Restaurant not found');
  return { outlet, open: !!(await GuestSetting.exists({ outletId: outlet._id, waitlistOpen: true })) };
}
publicRouter.get('/public/waitlist/:slug', async (req, res) => {
  const { outlet, open } = await waitlistOutlet(req.params.slug);
  res.json({ outlet: outlet.name, phone: outlet.phone, open, waiting: open ? await Reservation.countDocuments(waiting(outlet._id)) : 0 });
});
publicRouter.post('/public/waitlist/:slug/join', writeLimit, async (req, res) => {
  const b = parse(z.object({ name: zName, phone: zPhone, covers: z.number().int().min(1).max(50), marketing: z.boolean().default(false) }), req.body);
  const { outlet, open } = await waitlistOutlet(req.params.slug);
  if (!open) fail(409, 'The waitlist is closed right now');
  if ((await Reservation.countDocuments(waiting(outlet._id))) >= 200) fail(409, 'The waitlist is full right now');
  const ticket = await tx(async (session) => {
    const [w] = await Reservation.create([{ outletId: outlet._id, kind: 'waitlist', name: b.name, phone: b.phone, covers: b.covers, at: new Date() }], { session });
    const [t] = await WaitTicket.create([{ outletId: outlet._id, reservationId: w._id, token: token() }], { session });
    return t;
  });
  if (b.marketing) await allowOffers(outlet._id, b.phone, 'Waitlist page').catch((e) => console.error(e));
  publish(outlet._id, 'data', { path: '/reservations' });
  publish(outlet._id, 'call', { label: `${b.name} joined the waitlist, ${b.covers} guests` });
  res.status(201).json({ place: ticket.token });
});

async function placeByToken(raw) {
  const t = await WaitTicket.findOne({ token: parse(zToken, raw) }).lean();
  const w = t && (await Reservation.findOne({ _id: t.reservationId, outletId: t.outletId }).lean());
  if (!w) fail(404, 'This waitlist place is no longer valid');
  return w;
}
publicRouter.get('/public/place/:token', async (req, res) => {
  const w = await placeByToken(req.params.token);
  const outlet = await Outlet.findById(w.outletId, 'name phone slug').lean();
  const live = w.kind === 'waitlist' && w.status === 'booked' && Date.now() - w.at < 12 * HOUR;
  const ahead = live ? await Reservation.countDocuments({ ...waiting(w.outletId), $or: [{ at: { $lt: w.at } }, { at: w.at, _id: { $lt: w._id } }] }) : 0;
  res.json({ outlet: outlet.name, slug: outlet.slug, phone: outlet.phone, covers: w.covers, status: live ? 'waiting' : w.status === 'seated' ? 'seated' : 'closed', position: live ? ahead + 1 : null });
});
publicRouter.post('/public/place/:token/leave', writeLimit, async (req, res) => {
  const w = await placeByToken(req.params.token);
  const done = await Reservation.updateOne({ _id: w._id, outletId: w.outletId, kind: 'waitlist', status: 'booked' }, { status: 'cancelled' });
  if (!done.matchedCount) fail(409, 'You are no longer on the waitlist');
  publish(w.outletId, 'data', { path: '/reservations' });
  res.json({ ok: true });
});

publicRouter.get('/public/stop/:token', async (req, res) => {
  const k = await Consent.findOne({ token: parse(zToken, req.params.token) }).lean();
  if (!k) fail(404, 'This link is no longer valid');
  res.json({ outlet: (await Outlet.findById(k.outletId, 'name').lean()).name, stopped: !k.optIn });
});
publicRouter.post('/public/stop/:token', writeLimit, async (req, res) => {
  const k = await Consent.findOne({ token: parse(zToken, req.params.token) });
  if (!k) fail(404, 'This link is no longer valid');
  if (k.optIn) {
    Object.assign(k, { optIn: false, at: new Date(), source: 'Stop link' });
    await k.save();
    publish(k.outletId, 'data', { path: '/guests/' });
  }
  res.json({ ok: true });
});

export default r;
