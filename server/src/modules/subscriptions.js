import { existsSync, readFileSync } from 'node:fs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { priceLine, TAX_RATES } from '../../../shared/billing.js';
import { allow, fail, idParam, istDate, parse, publish, token, tx, zDate, zId, zName, zPhone, zText } from '../lib.js';
import { AddonGroup, Item, Order, Outlet } from '../models.js';
import { logIn, outletBySlug } from '../services/orders.js';
import { addDays, endDate, MEALS } from '../services/meal-dates.js';
import { knownPushHost } from '../services/push.js';
import {
  answerExtra, askExtra, cancelExtra, cancelExtras, cancelMade, checkStart, copyPlan, correctDetails, createDueMeals, dayView, dishItems, extraView, firstStart, MealNotice, MealSlot,
  namedDishes, oncePerKey, pause, Plan, PlanMenu, planView, PushDevice, saveDevice, sell, settingsOf, skip, Subscription, SubscriptionSetting, unskip,
} from '../services/subscriptions.js';

const r = Router();
const manager = allow('manager');
const counter = allow('manager', 'cashier');
const changed = (req) => publish(req.outletId, 'data', { path: '/subscriptions' });
// zDate lets 30 February through as 2 March. The first test keeps addDays from throwing on text that is no date.
const zDay = zDate.refine((s) => !Number.isNaN(Date.parse(s)) && addDays(s, 0) === s, 'Invalid date');

/* ---- settings ---- */
const zTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM').refine((t) => t >= '06:00' && t <= '23:00', 'Use a time from 06:00 to 23:00');
const zWindow = z.object({ createAt: zTime.optional(), createUntil: zTime.optional() });
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const settingsView = ({ notifyAt, cutoff, lunch, dinner }) => ({
  notifyAt, cutoff, lunch: { createAt: lunch.createAt, createUntil: lunch.createUntil }, dinner: { createAt: dinner.createAt, createUntil: dinner.createUntil },
});

r.get('/subscriptions/settings', manager, async (req, res) => res.json(settingsView(await settingsOf(req.outletId))));
r.patch('/subscriptions/settings', manager, async (req, res) => {
  const b = parse(z.object({ notifyAt: zTime.optional(), cutoff: zTime.optional(), lunch: zWindow.optional(), dinner: zWindow.optional() }), req.body);
  const old = settingsView(await settingsOf(req.outletId));
  const next = { ...old, ...b, lunch: { ...old.lunch, ...b.lunch }, dinner: { ...old.dinner, ...b.dinner } };
  if (minutes(next.cutoff) - minutes(next.notifyAt) < 60) fail(400, 'Send the notice at least one hour before the cutoff');
  for (const meal of MEALS) if (next[meal].createAt >= next[meal].createUntil) fail(400, `The ${meal} orders must start before they end`);
  await SubscriptionSetting.updateOne({ outletId: req.outletId }, { $set: next });
  changed(req);
  res.json(next);
});

/* ---- plans ---- */
const unique = (list) => new Set(list).size === list.length;
const planFields = {
  name: zName, period: z.enum(['weekly', 'monthly']), price: z.number().int().min(1).max(1e10),
  taxRate: z.number().refine((n) => TAX_RATES.includes(n), `Use one of ${TAX_RATES.join(', ')}`),
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).refine(unique, 'Choose each day once'),
  meals: z.array(z.enum(MEALS)).min(1).refine(unique, 'Choose each meal once'),
  mealCount: z.number().int().min(1), active: z.boolean().optional(),
};
const zPlan = z.object(planFields);
/** At most 50 of every meal the plan's days offer. */
function checkCount(p) {
  const most = 50 * p.weekdays.length * p.meals.length;
  if (p.mealCount > most) fail(400, `These days and meals allow at most ${most} meals`);
}
const findPlan = async (req) => (await Plan.findOne({ _id: idParam(req), outletId: req.outletId })) || fail(404, 'Plan not found');

r.get('/subscriptions/plans', counter, async (req, res) => res.json(await Plan.find({ outletId: req.outletId }).sort({ name: 1 }).lean()));
r.post('/subscriptions/plans', manager, async (req, res) => {
  const b = parse(zPlan, req.body);
  checkCount(b);
  const plan = await Plan.create({ ...b, outletId: req.outletId });
  changed(req);
  res.status(201).json(plan);
});
r.patch('/subscriptions/plans/:id', manager, async (req, res) => {
  const b = parse(zPlan.partial(), req.body);
  const plan = await findPlan(req);
  Object.assign(plan, b);
  checkCount(plan);
  await plan.save();
  changed(req);
  res.json(plan);
});

/* ---- menus ---- */
const zMenu = z.object({
  meal: z.enum(MEALS), weekday: z.number().int().min(0).max(6).optional(), date: zDay.optional(),
  dishes: z.array(z.object({ itemId: zId, variant: zText(60).optional(), qty: z.number().int().min(1).max(20) })).max(20),
}).refine((m) => (m.weekday === undefined) !== (m.date === undefined), 'Choose a weekday or a date');

async function checkDishes(outlet, dishes) {
  const [items, groups] = await Promise.all([
    Item.find({ outletId: outlet, _id: { $in: dishes.map((d) => d.itemId) } }), AddonGroup.find({ outletId: outlet }),
  ]);
  return dishes.map(({ itemId, variant = '', qty }) => {
    const item = items.find((i) => String(i._id) === itemId);
    if (!item) fail(400, 'An item is not on this outlet’s menu');
    let line;
    try {
      // A plan meal picks no add-ons, so a dish that needs one is refused here.
      line = priceLine(item, { variant, qty }, groups);
    } catch (e) {
      fail(400, e.message);
    }
    if (line.variant !== variant) fail(400, `${item.name} has no size called ${variant}`);
    return { itemId, variant, qty };
  });
}

r.get('/subscriptions/plans/:id/menu', manager, async (req, res) => {
  const plan = await findPlan(req);
  res.json(await PlanMenu.find({ planId: plan._id }, 'meal weekday date dishes').sort({ date: 1, weekday: 1, meal: -1 }).lean());
});
/** Sets one meal of one weekday or date. An empty list of dishes removes it. */
r.put('/subscriptions/plans/:id/menu', manager, async (req, res) => {
  const { meal, weekday, date, dishes } = parse(zMenu, req.body);
  const plan = await findPlan(req);
  const key = { outletId: req.outletId, planId: plan._id, meal, ...(date ? { date } : { weekday }) };
  if (dishes.length) await PlanMenu.updateOne(key, { $set: { dishes: await checkDishes(req.outletId, dishes) } }, { upsert: true });
  else await PlanMenu.deleteOne(key);
  changed(req);
  res.json({ ok: true });
});

/* ---- the day's meals ---- */
r.get('/subscriptions/day', counter, async (req, res) => {
  const { date } = parse(z.object({ date: zDay }), req.query);
  // Opening the page catches up on anything the timer has not made yet.
  await createDueMeals();
  res.json(await dayView(req.outletId, date));
});
r.post('/subscriptions/slots/:id/cancel', counter, async (req, res) => {
  await cancelMade(req.outlet, idParam(req), req.user);
  res.json({ ok: true });
});

/* ---- subscriptions ---- */
const zPay = { mode: z.enum(['cash', 'upi', 'card']), ref: zText(60).optional(), total: z.number().int().optional() };
const findSub = async (req, session = null) => (await Subscription.findOne({ _id: idParam(req), outletId: req.outletId }).session(session))
  || fail(404, 'Subscription not found');

/** Staff screens never receive the link's token or the request key with a subscription. */
async function rows(outlet, subs, now = new Date()) {
  const [settings, slots, refunded] = await Promise.all([
    settingsOf(outlet), MealSlot.find({ outletId: outlet, subscriptionId: { $in: subs.map((s) => s._id) } }).lean(),
    Order.find({ outletId: outlet, _id: { $in: subs.filter((s) => s.status === 'active').map((s) => s.orderId) }, status: 'refunded' }, '_id').lean(),
  ]);
  const bySub = Map.groupBy(slots, (s) => String(s.subscriptionId));
  return subs.map((s) => {
    const { token: _token, requestKey: _key, touchedAt: _at, ...row } = s.toObject?.() ?? s;
    const mine = bySub.get(String(s._id)) || [];
    const running = ['requested', 'active'].includes(s.status);
    return {
      ...row,
      mealsLeft: s.mealCount - mine.filter((x) => x.status === 'made').length,
      endDate: running ? endDate(s, mine, istDate(now), now, settings) : null,
      // Its whole bill was paid back, but its meals go on.
      refunded: s.status === 'active' && refunded.some((o) => String(o._id) === String(s.orderId)),
    };
  });
}
const row = async (req, sub) => (await rows(req.outletId, [sub]))[0];

r.get('/subscriptions', counter, async (req, res) => {
  res.json(await rows(req.outletId, await Subscription.find({ outletId: req.outletId }).sort({ createdAt: -1 }).lean()));
});
const zSubscriber = {
  name: zName, phone: zPhone, address: zText(300).optional(), portions: z.number().int().min(1).max(20),
  type: z.enum(['pickup', 'delivery']), startDate: zDay,
};
const checkAddress = (b) => { if (b.type === 'delivery' && !b.address) fail(400, 'Add the delivery address'); };

r.post('/subscriptions', counter, async (req, res) => {
  const b = parse(z.object({ planId: zId, ...zSubscriber, ...zPay, key: z.string().uuid().optional() }), req.body);
  const { planId, mode, ref, total, key, ...details } = b;
  checkAddress(details);
  const sub = await oncePerKey(req.outletId, key, planId, details.phone, async () => {
    const plan = await Plan.findOne({ _id: planId, outletId: req.outletId, active: true });
    if (!plan) fail(400, 'This plan is not on sale');
    const fresh = new Subscription({ ...details, ...copyPlan(plan), outletId: req.outletId, requestKey: key });
    return sell(req.outlet, fresh, { mode, ref, total }, req.user);
  });
  res.status(201).json(await row(req, sub));
});
r.patch('/subscriptions/:id', counter, async (req, res) => {
  const { name, phone, address, type } = zSubscriber;
  const b = parse(z.object({ name, phone, address, type }).partial(), req.body);
  const { _id } = await findSub(req);
  res.json(await row(req, await correctDetails(req.outletId, _id, b, req.user)));
});
r.post('/subscriptions/:id/accept', counter, async (req, res) => {
  const b = parse(z.object({ ...zPay, startDate: zDay.optional() }), req.body);
  const sub = await findSub(req);
  if (b.startDate) sub.startDate = b.startDate;
  res.json(await row(req, await sell(req.outlet, sub, b, req.user)));
});
r.post('/subscriptions/:id/reject', counter, async (req, res) => {
  const sub = await tx(async (session) => {
    const s = await Subscription.findOneAndUpdate(
      { _id: idParam(req), outletId: req.outletId, status: 'requested' }, { status: 'rejected', touchedAt: new Date() }, { returnDocument: 'after', session },
    );
    if (!s) {
      // Says 404 for a subscription that is not here at all.
      await findSub(req, session);
      fail(409, 'This request has already been answered');
    }
    await logIn(session, req.outletId, req.user, 'Meal plan request rejected', `${s.planName} for ${s.name}`);
    return s;
  });
  changed(req);
  res.json(await row(req, sub));
});
r.post('/subscriptions/:id/end', manager, async (req, res) => {
  const out = await tx(async (session) => {
    const s = await Subscription.findOneAndUpdate(
      { _id: idParam(req), outletId: req.outletId, status: 'active' }, { status: 'ended', touchedAt: new Date() }, { returnDocument: 'after', session },
    );
    if (!s) {
      // Says 404 for a subscription that is not here at all.
      await findSub(req, session);
      fail(409, 'Only an active plan can be ended');
    }
    await cancelExtras(session, { outletId: req.outletId, subscriptionId: s._id });
    const made = await MealSlot.countDocuments({ subscriptionId: s._id, status: 'made' }, { session });
    const order = await Order.findOne({ _id: s.orderId, outletId: req.outletId }).session(session);
    const mealsLeft = s.mealCount - made;
    // Nothing is refunded here. Staff use this figure with the usual refund on the plan's bill.
    const share = Math.round(((order?.totals.total || 0) * mealsLeft) / s.mealCount);
    await logIn(session, req.outletId, req.user, 'Meal plan ended', `${s.planName} for ${s.name}, ${mealsLeft} meals left`);
    return { mealsLeft, share, orderId: s.orderId };
  });
  changed(req);
  res.json(out);
});

const zSlot = z.object({ date: zDay, meal: z.enum(MEALS) });
for (const [action, apply] of [['skip', skip], ['unskip', unskip]]) {
  r.post(`/subscriptions/:id/${action}`, counter, async (req, res) => {
    const b = parse(zSlot, req.body);
    const sub = await findSub(req);
    await apply(sub, b, req.user.name);
    res.json(await row(req, sub));
  });
}
for (const [action, accepted] of [['accept', true], ['reject', false]]) {
  r.post(`/subscriptions/extras/:id/${action}`, counter, async (req, res) => {
    res.json(await answerExtra(req.outlet, idParam(req), accepted, req.user));
  });
}

const linkView = ({ token: t }) => ({ token: t ?? null, path: t ? `/my-plan/${t}` : null });
r.get('/subscriptions/:id/link', counter, async (req, res) => res.json(linkView(await findSub(req))));
r.post('/subscriptions/:id/link', manager, async (req, res) => {
  const sub = await tx(async (session) => {
    const now = new Date();
    // The request key stays, so a sale that is sent again is still answered with this one and not billed twice.
    const s = await Subscription.findOneAndUpdate(
      { _id: idParam(req), outletId: req.outletId }, { token: token(), linkReplacedAt: now, touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!s) fail(404, 'Subscription not found');
    // Whoever had the old link must not keep getting notices.
    await PushDevice.deleteMany({ subscriptionId: s._id }, { session });
    await logIn(session, req.outletId, req.user, 'Meal plan link replaced', `${s.planName} for ${s.name}`);
    return s;
  });
  res.json(linkView(sub));
});

export default r;

/* ---- customers ---- */
export const publicRouter = Router();
const limited = (limit, keyGenerator) => rateLimit({
  windowMs: 10 * 60000, limit, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes or call the restaurant.' }, ...(keyGenerator && { keyGenerator }),
});
// Requests are limited for each network, and changes to one plan for each link.
const requestLimit = limited(10);
const changeLimit = limited(60, (req) => req.params.token);
const zToken = z.string().regex(/^[\w-]{24}$/, 'This link is not valid. Please ask the restaurant.');

const storeOutlet = async (slug) => {
  const outlet = await outletBySlug(parse(zText(40), slug));
  if (!outlet?.webOrdering) fail(404, 'Online ordering is closed');
  return outlet;
};
/** Every handler of a link starts here, and then looks only inside this subscription. */
const byToken = async (req) => (await Subscription.findOne({ token: parse(zToken, req.params.token) }))
  || fail(404, 'This link is no longer valid. Please ask the restaurant.');

publicRouter.get('/public/store/:slug/plans', async (req, res) => {
  const outlet = await storeOutlet(req.params.slug);
  const [settings, plans] = await Promise.all([settingsOf(outlet._id), Plan.find({ outletId: outlet._id, active: true }).sort({ price: 1 }).lean()]);
  const menus = await PlanMenu.find({ planId: { $in: plans.map((p) => p._id) }, weekday: { $exists: true } }).sort({ weekday: 1, meal: -1 }).lean();
  const items = await dishItems(outlet._id, menus.flatMap((m) => m.dishes.map((d) => d.itemId)));
  res.json({
    outlet: { name: outlet.name, phone: outlet.phone, slug: outlet.slug, taxInclusive: outlet.taxInclusive }, cutoff: settings.cutoff, startFrom: firstStart(settings),
    plans: plans.map(({ _id, name, period, price, taxRate, weekdays, meals, mealCount }) => ({
      _id, name, period, price, taxRate, weekdays, meals, mealCount,
      menu: menus.filter((m) => String(m.planId) === String(_id)).map(({ weekday, meal, dishes }) => ({ weekday, meal, dishes: namedDishes(dishes, items) })),
    })),
  });
});

publicRouter.post('/public/store/:slug/plans/:id/request', requestLimit, async (req, res) => {
  const { key, ...details } = parse(z.object({ ...zSubscriber, key: z.string().uuid() }), req.body);
  checkAddress(details);
  const outlet = await storeOutlet(req.params.slug);
  const planId = idParam(req);
  const sub = await oncePerKey(outlet._id, key, planId, details.phone, async () => {
    const plan = await Plan.findOne({ _id: planId, outletId: outlet._id, active: true });
    if (!plan) fail(404, 'This plan is not on sale');
    checkStart(await settingsOf(outlet._id), details.startDate);
    const saved = await Subscription.create({ ...details, ...copyPlan(plan), outletId: outlet._id, requestKey: key, token: token() });
    publish(outlet._id, 'data', { path: '/subscriptions' });
    publish(outlet._id, 'call', { label: `${saved.name} asked for the ${saved.planName} plan` });
    return saved;
  });
  // Whoever sends the original request again, from a lost phone for one, must not get the new link.
  if (sub.linkReplacedAt) fail(409, 'This request was already sent, and its link was replaced. Please ask the restaurant for the new one.');
  res.status(201).json({ token: sub.token });
});

publicRouter.get('/public/plan/:token', async (req, res) => res.json(await planView(await byToken(req))));

// The built app has a copy of the manifest, and only that is in the Docker image.
const manifestFile = ['../../../web/dist/', '../../../web/public/'].map((dir) => new URL(`${dir}manifest.webmanifest`, import.meta.url)).find((f) => existsSync(f));
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
/** The app's manifest, but its home-screen icon opens this dashboard and not the staff sign-in. */
publicRouter.get('/public/plan/:token/manifest.webmanifest', async (req, res) => {
  const path = `/my-plan/${(await byToken(req)).token}`;
  res.type('application/manifest+json').json({ ...manifest, id: path, start_url: path });
});

const zEndpoint = z.string().max(1000).refine(knownPushHost, 'Notifications are not supported in this browser');
/** A browser key in base64url, of exactly this many bytes. */
const zKey = (bytes, fits = () => true) => z.string().max(100).regex(/^[\w-]+$/, 'Invalid key')
  .refine((k) => Buffer.from(k, 'base64url').length === bytes && fits(k), 'Invalid key');
// p256dh is a point on a curve, and a full point starts with the byte 4.
const zDevice = z.object({ endpoint: zEndpoint, keys: z.object({ p256dh: zKey(65, (k) => Buffer.from(k, 'base64url')[0] === 4), auth: zKey(16) }) });

publicRouter.post('/public/plan/:token/device', changeLimit, async (req, res) => {
  const b = parse(zDevice, req.body);
  await saveDevice(await byToken(req), b);
  res.status(201).json({ ok: true });
});
publicRouter.delete('/public/plan/:token/device', changeLimit, async (req, res) => {
  const { endpoint } = parse(z.object({ endpoint: z.string().max(1000) }), req.body);
  const sub = await byToken(req);
  await PushDevice.deleteMany({ subscriptionId: sub._id, endpoint });
  res.json({ ok: true });
});
publicRouter.post('/public/plan/:token/seen', changeLimit, async (req, res) => {
  const sub = await byToken(req);
  await MealNotice.updateMany({ subscriptionId: sub._id, seenAt: null }, { seenAt: new Date() });
  res.json({ ok: true });
});

for (const [action, apply] of [['skip', skip], ['unskip', unskip]]) {
  publicRouter.post(`/public/plan/:token/${action}`, changeLimit, async (req, res) => {
    const b = parse(zSlot, req.body);
    await apply(await byToken(req), b, 'customer');
    res.json({ ok: true });
  });
}
publicRouter.post('/public/plan/:token/pause', changeLimit, async (req, res) => {
  const b = parse(z.object({ from: zDay, to: zDay }), req.body);
  res.json(await pause(await byToken(req), b));
});
publicRouter.post('/public/plan/:token/extras', changeLimit, async (req, res) => {
  const b = parse(zSlot.extend({ itemId: zId, variant: zText(60).optional(), qty: z.number().int().min(1).max(20) }), req.body);
  res.status(201).json(extraView(await askExtra(await byToken(req), b)));
});
publicRouter.post('/public/plan/:token/extras/:id/cancel', changeLimit, async (req, res) => {
  await cancelExtra(await byToken(req), idParam(req));
  res.json({ ok: true });
});
