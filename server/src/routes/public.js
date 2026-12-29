import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { AGGREGATORS, computeTotals } from '../../../shared/billing.js';
import { config } from '../config.js';
import { allow, badKeyLimit, fail, parse, publish, requireOutlet, requireUser, validSignature, zId, zName, zText } from '../lib.js';
import { AddonGroup, Category, Feedback, Item, ItemPhoto, Order, Outlet, Table, User } from '../models.js';
import { allowOffers } from '../modules/guests.js';
import { closedCategories } from '../modules/setup.js';
import { canPayOnline, checkLink, payOnline, PayLink } from '../services/razorpay.js';
import { ordersReady } from '../services/whatsapp.js';
import { contents, missingPart } from '../services/combos.js';
import { bestSellers, guestOrder, outletBySlug } from '../services/orders.js';
import { Plan } from '../services/subscriptions.js';
import { zChoice, zCustomer } from './orders.js';

const r = Router();
const orderLimit = rateLimit({ windowMs: 10 * 60000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many orders from this network. Please ask the staff.' } });
// Guests at one restaurant share its network, so calls are also limited for each table.
const callMessage = { error: 'The staff have been told. Please give them a few minutes.' };
const callLimit = [
  rateLimit({ windowMs: 10 * 60000, limit: 100, standardHeaders: true, legacyHeaders: false, message: callMessage }),
  rateLimit({ windowMs: 5 * 60000, limit: 6, standardHeaders: true, legacyHeaders: false, message: callMessage, keyGenerator: (req) => req.params.token }),
];
// Photos come before the limit below: one menu loads many of them. The id changes with the photo, so browsers keep it.
r.get('/public/photo/:id', rateLimit({ windowMs: 60000, limit: 6000, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please wait a minute.' } }), async (req, res) => {
  const p = await ItemPhoto.findById(parse(zId, req.params.id), 'data');
  if (!p) fail(404, 'Photo not found');
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' }).send(p.data);
});
// Many guests share one address, so this only stops automated reading.
r.use('/public', rateLimit({ windowMs: 60000, limit: 600, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please wait a minute.' } }));
/** Who can sign in, for the list on the sign-in page. Empty unless the site turns it on. */
r.get('/public/logins', async (_req, res) => {
  res.json(config.loginList ? await User.find({ active: true }, '-_id name loginId role').sort({ name: 1 }).lean() : []);
});
/** The order behind a guest's link. mine is the link when it may show only that guest's own items. */
async function byLink(t, filter = {}) {
  const link = parse(zToken, t);
  const order = await Order.findOne({ $or: [{ trackToken: link }, { 'guestLinks.token': link }], ...filter }).lean();
  const guest = order?.guestLinks?.find((g) => g.token === link);
  return { order, mine: guest && !guest.trusted ? link : null };
}
const zToken = z.string().regex(/^[\w-]{24}$/, 'This link is not valid. Please ask the staff.');

// Best sellers change slowly, so guests opening the menu do not each count a month of orders.
const popular = new Map();
async function popularFor(outletId) {
  const key = String(outletId);
  const kept = popular.get(key);
  if (kept && kept.until > Date.now()) return kept.ids;
  const ids = await bestSellers(outletId);
  popular.set(key, { ids, until: Date.now() + 10 * 60000 });
  return ids;
}
async function menuFor(outlet) {
  const [closed, categories, items, addons, best] = await Promise.all([
    closedCategories(outlet._id),
    Category.find({ outletId: outlet._id }, 'name sort').sort({ sort: 1 }).lean(),
    Item.find({ outletId: outlet._id, online: true }, 'name categoryId description diet price variants addonGroupIds taxRate taxType available photo combo').sort({ name: 1 }).lean(),
    AddonGroup.find({ outletId: outlet._id }, 'name min max options').lean(),
    popularFor(outlet._id),
  ]);
  const { name, slug, address, phone, fssai, markup, packagingFee, deliveryFee, servicePct, taxInclusive, defaultTaxRate } = outlet;
  const partIds = items.flatMap((i) => (i.combo || []).map((p) => p.itemId));
  const parts = partIds.length ? await Item.find({ outletId: outlet._id, _id: { $in: partIds } }, 'name available').lean() : [];
  const shown = items.filter((i) => !closed.has(String(i.categoryId))).map(({ combo, ...i }) => (combo?.length ? { ...i, contains: contents({ combo }, parts), available: i.available && !missingPart({ combo }, parts) } : i));
  const onMenu = new Set(shown.map((i) => String(i._id)));
  return { outlet: { name, slug, address, phone, fssai, markup, packagingFee, deliveryFee, servicePct, taxInclusive, defaultTaxRate }, categories: categories.filter((c) => !closed.has(String(c._id))), items: shown, addons, popular: best.filter((id) => onMenu.has(String(id))).slice(0, 6), updates: ordersReady() };
}
const tableByToken = async (t) => {
  const table = await Table.findOne({ token: parse(zToken, t) });
  if (!table) fail(404, 'This table code is no longer valid. Please ask the staff.');
  return table;
};
const storeOutlet = async (slug) => {
  const o = await outletBySlug(parse(zText(40), slug));
  if (!o?.webOrdering) fail(404, 'Online ordering is closed');
  return o;
};

r.get('/public/table/:token', async (req, res) => {
  const table = await tableByToken(req.params.token);
  res.json({ ...(await menuFor(await Outlet.findById(table.outletId))), table: table.name });
});
r.get('/public/store/:slug', async (req, res) => {
  const outlet = await storeOutlet(req.params.slug);
  const [menu, plans] = await Promise.all([menuFor(outlet), Plan.countDocuments({ outletId: outlet._id, active: true })]);
  res.json({ ...menu, plans: plans > 0 });
});

const callStaff = (outletId, tableName, body) => {
  const { kind } = parse(z.object({ kind: z.enum(['staff', 'bill']) }), body);
  publish(outletId, 'call', { label: `${tableName} ${kind === 'bill' ? 'asks for the bill' : 'is calling staff'}` });
};
r.post('/public/table/:token/call', callLimit, async (req, res) => {
  const table = await tableByToken(req.params.token);
  callStaff(table.outletId, table.name, req.body);
  res.json({ ok: true });
});
r.post('/public/track/:token/call', callLimit, async (req, res) => {
  const { order: o } = await byLink(req.params.token, { type: 'dinein', status: { $in: ['open', 'billed'] } });
  if (!o) fail(409, 'This order is closed');
  callStaff(o.outletId, o.tableName || `Order #${o.number}`, req.body);
  res.json({ ok: true });
});

// The order is already placed here, so a problem saving the choice must not make the guest order twice.
const saveOffers = (outletId, b, source) => b.marketing && b.customer?.phone && allowOffers(outletId, b.customer.phone, source).catch((e) => console.error(e));
const zMarketing = z.boolean().default(false);
const zKey = z.string().uuid().optional();
const zLines = z.array(zChoice.extend({ qty: z.number().int().min(1).max(50) })).min(1).max(40);
r.post('/public/table/:token/orders', orderLimit, async (req, res) => {
  const b = parse(z.object({ lines: zLines, customer: zCustomer.nullish(), marketing: zMarketing, key: zKey, link: zToken.optional() }), req.body);
  const table = await tableByToken(req.params.token);
  const { track } = await guestOrder(await Outlet.findById(table.outletId), { type: 'dinein', channel: 'qr', tableId: table._id, choices: b.lines, customer: b.customer || undefined, key: b.key, link: b.link });
  await saveOffers(table.outletId, b, 'Table order page');
  res.status(201).json({ track });
});
r.post('/public/store/:slug/orders', orderLimit, async (req, res) => {
  const b = parse(z.object({ type: z.enum(['pickup', 'delivery']), lines: zLines, customer: zCustomer.extend({ name: zName }), marketing: zMarketing, updates: z.boolean().default(false), key: zKey }), req.body);
  if (b.type === 'delivery' && !b.customer.address) fail(400, 'Add your delivery address');
  const { order: o, track } = await guestOrder(await storeOutlet(req.params.slug), { type: b.type, channel: 'web', choices: b.lines, customer: b.customer, key: b.key, updates: b.updates });
  await saveOffers(o.outletId, b, 'Online order page');
  res.status(201).json({ track });
});

r.get('/public/track/:token', async (req, res) => {
  const { order: o, mine } = await byLink(req.params.token);
  if (!o) fail(404, 'Order not found');
  if (mine) {
    // Not accepted yet, so nothing shows that this phone is really at the table.
    o.lines = o.lines.filter((l) => l.via === mine);
    o.totals = computeTotals({ lines: o.lines, type: o.type, servicePct: o.servicePct, taxInclusive: o.taxInclusive, defaultTaxRate: o.defaultTaxRate });
    o.invoiceNo = undefined;
  }
  const outlet = await Outlet.findById(o.outletId).lean();
  const online = !mine && canPayOnline(o);
  if (online) {
    // The guest is probably back from the payment page, so ask now instead of at the next regular check.
    PayLink.findOneAndUpdate({ orderId: o._id, live: true, status: 'open', checkedAt: { $lt: new Date(Date.now() - 5000) } }, { checkedAt: new Date() })
      .then((l) => l && checkLink(l)).catch((e) => console.error('Payment page:', e.message));
  }
  res.json({
    outlet: { name: outlet.name, phone: outlet.phone, address: outlet.address, gstin: outlet.gstin }, number: o.number, type: o.type, tableName: o.tableName, status: o.status,
    needsAccept: o.needsAccept, stage: o.stage, totals: o.totals, invoiceNo: o.invoiceNo, cancelReason: o.cancelReason, createdAt: o.createdAt,
    // Only a refused request carries its reason. Why staff removed a dish they had sent is their own note.
    lines: o.lines.map(({ _id, name, variant, addons, qty, unitPrice, status, sentAt, voidReason, parts }) => ({ _id, name, variant, addons, qty, unitPrice, status, ...(parts?.length && { contains: parts.map((p) => `${p.qty} × ${[p.name, p.variant].filter(Boolean).join(' ')}`) }), ...(status === 'void' && !sentAt && { refused: voidReason || '' }) })),
    // One way to pay at a time, so nobody pays twice.
    online,
    pay: !mine && !online && o.status === 'billed' && !o.needsAccept && outlet.upiId ? { upiId: outlet.upiId, amount: o.totals.total, note: o.invoiceNo } : null,
    reviewed: !!(await Feedback.exists({ orderId: o._id })),
  });
});
r.post('/public/track/:token/pay', orderLimit, async (req, res) => {
  const { order: o, mine } = await byLink(req.params.token);
  if (!o || mine) fail(409, 'This order cannot be paid online right now. Please ask the staff.');
  res.json({ url: (await payOnline(o._id, req.params.token)).url });
});
r.post('/public/track/:token/feedback', orderLimit, async (req, res) => {
  const b = parse(z.object({ rating: z.number().int().min(1).max(5), comment: zText(1000).optional() }), req.body);
  const { order: o, mine } = await byLink(req.params.token, { status: 'paid' });
  if (!o || mine) fail(409, 'You can review once the bill is paid');
  if (await Feedback.exists({ orderId: o._id })) fail(409, 'You have already reviewed this order');
  await Feedback.create({ ...b, orderId: o._id, outletId: o.outletId, name: o.customer?.name, phone: o.customer?.phone });
  res.status(201).json({ ok: true });
});

/* ---- delivery platforms ---- */
// One neutral order format, signed with the outlet's secret. A partner's own format is mapped to this one.
const zPartner = z.object({
  externalId: zName, type: z.enum(['pickup', 'delivery']).default('delivery'), prepaid: z.boolean().default(true),
  customer: z.object({ name: zText().optional(), phone: zText(20).optional(), address: zText(300).optional() }).optional(),
  items: z.array(z.object({ code: zName, variant: zText(60).optional(), qty: z.number().int().min(1).max(100), note: zText(200).optional() })).min(1).max(60),
});
async function ingest(outlet, channel, body) {
  const b = parse(zPartner, body);
  const dupe = await Order.findOne({ outletId: outlet._id, channel, externalId: b.externalId });
  if (dupe) return dupe;
  const items = await Item.find({ outletId: outlet._id, code: { $in: b.items.flatMap((i) => [i.code, i.code.toUpperCase()]) } });
  const choices = b.items.map((i) => {
    const item = items.find((x) => x.code === i.code) || items.find((x) => x.code === i.code.toUpperCase());
    if (!item) fail(422, `Unknown item code ${i.code}`);
    return { itemId: String(item._id), variant: i.variant, qty: i.qty, note: i.note };
  });
  const phoneOk = zCustomer.shape.phone.safeParse(b.customer?.phone).success;
  const customer = b.customer && { ...b.customer, phone: phoneOk ? b.customer.phone : undefined };
  return (await guestOrder(outlet, { type: b.type, channel, choices, customer, externalId: b.externalId, prepaid: b.prepaid })).order;
}
const zChannel = z.enum(AGGREGATORS);
r.post('/partners/:channel/:slug/orders', badKeyLimit(), async (req, res) => {
  const channel = parse(zChannel, req.params.channel);
  const outlet = await Outlet.findOne({ slug: String(req.params.slug) }).select('+integrationSecret');
  // The platform name is signed too, so a Zomato order cannot be sent again as a Swiggy one.
  const signed = Buffer.concat([Buffer.from(`${channel}.`), req.rawBody || Buffer.alloc(0)]);
  if (!outlet?.integrationSecret || !validSignature(outlet.integrationSecret, signed, req.get('x-signature'))) fail(401, 'Bad signature');
  const o = await ingest(outlet, channel, req.body);
  res.status(201).json({ id: o._id, number: o.number, status: o.status });
});
r.post('/partners/:channel/test-order', requireUser, requireOutlet, allow('manager'), async (req, res) => {
  const channel = parse(zChannel, req.params.channel);
  const items = await Item.find({ outletId: req.outletId, available: true, addonGroupIds: { $size: 0 } }).limit(2);
  if (!items.length) fail(409, 'Add an item without add-ons first');
  const o = await ingest(req.outlet, channel, {
    externalId: `TEST-${Date.now()}`, customer: { name: 'Test order' },
    items: items.map((i) => ({ code: i.code, qty: 1, variant: i.variants[0]?.name })),
  });
  res.status(201).json(o);
});

export default r;
