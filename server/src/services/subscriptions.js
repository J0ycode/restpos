import { channelKey, priceLine } from '../../../shared/billing.js';
import { isDuplicate, model, Schema } from '../db.js';
import { fail, HttpError, istDate, publish, token, tx } from '../lib.js';
import { Category, Item, Order, Outlet } from '../models.js';
import { addDays, at as timeOn, endDate, isDue, isOpen, MEALS, upcoming, weekdayOf, windowOf } from './meal-dates.js';
import { buildLines, cancelOrder, closeFree, fireKot, logIn, newOrder, orderChanged, recalc, settle } from './orders.js';
import { pushReady, sendPush } from './push.js';

const Id = Schema.Types.ObjectId;
const outletId = { type: Id, ref: 'Outlet', required: true, index: true };
const subscriptionId = { type: Id, required: true };
const S = (def, indexes = []) => {
  const s = new Schema(def, { timestamps: true });
  indexes.forEach(([keys, opts]) => s.index(keys, opts));
  return s;
};
const at = (value) => ({ type: String, default: value });

/* ---- models ---- */
export const SubscriptionSetting = model('SubscriptionSetting', S({
  outletId: { type: Id, ref: 'Outlet', required: true, unique: true },
  notifyAt: at('17:00'), cutoff: at('20:00'),
  lunch: { createAt: at('09:00'), createUntil: at('15:00') },
  dinner: { createAt: at('16:00'), createUntil: at('22:00') },
}));

export const Plan = model('Plan', S({
  outletId, name: String, period: { type: String, enum: ['weekly', 'monthly'] }, price: Number, taxRate: Number,
  weekdays: [Number], meals: [String], mealCount: Number, active: { type: Boolean, default: true },
}, [[{ outletId: 1, name: 1 }, { unique: true }]]));

export const PlanMenu = model('PlanMenu', S({
  outletId, planId: { type: Id, required: true }, meal: String, weekday: Number, date: String,
  dishes: [{ _id: false, itemId: Id, variant: String, qty: Number }],
}, [
  [{ planId: 1, meal: 1, weekday: 1 }, { unique: true, partialFilterExpression: { weekday: { $exists: true } } }],
  [{ planId: 1, meal: 1, date: 1 }, { unique: true, partialFilterExpression: { date: { $exists: true } } }],
]));

export const Subscription = model('Subscription', S({
  outletId, customerId: Id, name: String, phone: String, address: String,
  // The plan as it was when bought or asked for. Later changes to the plan do not reach it.
  planId: Id, planName: String, period: String, price: Number, taxRate: Number, weekdays: [Number], meals: [String], mealCount: Number,
  portions: Number, type: { type: String, enum: ['pickup', 'delivery'] }, startDate: String,
  status: { type: String, enum: ['requested', 'active', 'finished', 'ended', 'rejected'], default: 'requested' },
  // Backups drop the token, so a restored subscription has none until staff make a new link.
  token: String, requestKey: String, orderId: Id, touchedAt: Date,
  // Set when staff replace the link. The public request route then no longer answers this request key with a link.
  linkReplacedAt: Date,
}, [
  [{ token: 1 }, { unique: true, partialFilterExpression: { token: { $type: 'string' } } }],
  [{ outletId: 1, requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string' } } }],
  [{ outletId: 1, status: 1 }],
]));

export const MealSlot = model('MealSlot', S({
  outletId, subscriptionId, date: String, meal: String, status: { type: String, enum: ['skipped', 'made'] }, by: String, orderId: Id,
}, [[{ subscriptionId: 1, date: 1, meal: 1 }, { unique: true }], [{ outletId: 1, date: 1 }]]));

export const MealExtra = model('MealExtra', S({
  outletId, subscriptionId, date: String, meal: String, itemId: Id, variant: String, qty: Number, name: String, unitPrice: Number,
  status: { type: String, enum: ['requested', 'accepted', 'rejected', 'cancelled', 'expired'], default: 'requested' }, orderId: Id,
}, [[{ subscriptionId: 1, date: 1 }], [{ outletId: 1, date: 1 }], [{ status: 1, date: 1 }]]));

// The key names keep both browser keys out of backup downloads.
export const PushDevice = model('PushDevice', S({
  outletId, subscriptionId, endpoint: String, authKey: String, publicKey: String,
}, [[{ subscriptionId: 1, endpoint: 1 }, { unique: true }]]));

export const MealNotice = model('MealNotice', S({
  outletId, subscriptionId, date: String, text: String, seenAt: Date,
}, [[{ subscriptionId: 1, date: 1 }, { unique: true }]]));

/* ---- settings, menus and selling ---- */
export const settingsOf = async (id) => (await SubscriptionSetting.findOne({ outletId: id })) || SubscriptionSetting.findOneAndUpdate(
  { outletId: id }, { $setOnInsert: { notifyAt: '17:00' } }, { upsert: true, returnDocument: 'after' },
);

/** What a subscription keeps of its plan. */
export const copyPlan = (p) => ({
  planId: p._id, planName: p.name, period: p.period, price: p.price, taxRate: p.taxRate, weekdays: [...p.weekdays], meals: [...p.meals], mealCount: p.mealCount,
});

/** The dishes of one meal. A menu set for that date wins over the one for its weekday. */
export async function menuFor(planId, date, meal, session = null) {
  const menu = (await PlanMenu.findOne({ planId, meal, date }).session(session).lean())
    || (await PlanMenu.findOne({ planId, meal, weekday: weekdayOf(date) }).session(session).lean());
  return menu?.dishes ?? null;
}

export function checkStart(settings, startDate, now = new Date()) {
  checkAhead(startDate, now);
  if (!isOpen(settings, startDate, now)) fail(409, 'It is too late to start on that date. Choose a later one.');
}

/** The first date a new plan may start on. */
export const firstStart = (settings, now = new Date()) => {
  const tomorrow = addDays(istDate(now), 1);
  return isOpen(settings, tomorrow, now) ? tomorrow : addDays(tomorrow, 1);
};

/** The subscription already saved for this request key. The key sent again with other details is refused. */
export async function sameRequest(outletId, key, planId, phone) {
  const sub = key && await Subscription.findOne({ outletId, requestKey: key });
  if (!sub) return null;
  const digits = (p) => p.replace(/\s/g, '');
  if (String(sub.planId) !== planId || digits(sub.phone) !== digits(phone)) fail(409, 'This request was already sent with other details');
  return sub;
}

/** Saves a new subscription once, also when the same request arrives twice at the same moment. */
export async function oncePerKey(outletId, key, planId, phone, save) {
  const before = await sameRequest(outletId, key, planId, phone);
  if (before) return before;
  try {
    return await save();
  } catch (e) {
    if (!isDuplicate(e, 'requestKey')) throw e;
    return sameRequest(outletId, key, planId, phone);
  }
}

/**
 * Takes payment for a plan and makes its subscription active, all in one transaction.
 * sub is a new one that is not saved yet, or one the customer requested.
 * total is what staff were shown. The price or the tax setting may have changed since then.
 */
export async function sell(outlet, sub, { mode, ref, total }, user, now = new Date()) {
  const byStaff = sub.isNew;
  const settings = await settingsOf(outlet._id);
  let order;
  const saved = await tx(async (session) => {
    // Built or claimed inside, because the whole step runs again after a clash.
    const s = byStaff ? new Subscription(sub.toObject()) : await Subscription.findOneAndUpdate(
      { _id: sub._id, outletId: outlet._id, status: 'requested' }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!s) fail(409, 'This request has already been answered');
    checkStart(settings, sub.startDate, now);
    s.startDate = sub.startDate;
    order = await newOrder(outlet, {
      type: 'pickup', channel: byStaff ? 'pos' : 'web', stage: 'delivered', packaging: 0, delivery: 0, placedAt: now,
      customer: { name: s.name, phone: s.phone, address: s.address }, createdBy: user._id, staffName: user.name,
      // No menu item and no station, so nothing reaches the kitchen or uses stock.
      lines: [{ name: s.planName, qty: s.portions, unitPrice: s.price, taxRate: s.taxRate, taxType: 'GST', station: '', addons: [] }],
    }, session);
    if (total !== undefined && total !== order.totals.total) fail(409, `The total is now ₹${order.totals.total / 100}. Nothing was billed. Reload the page and check the price.`);
    await settle(order, outlet, [{ mode, ref, amount: order.totals.total }], user.name, session, now);
    await order.save({ session });
    Object.assign(s, { status: 'active', orderId: order._id, customerId: order.customerId, touchedAt: now });
    s.token ||= token();
    await s.save({ session });
    await logIn(session, outlet._id, user, 'Meal plan sold', `${s.planName} x${s.portions}, ${order.invoiceNo}`);
    return s;
  });
  orderChanged(outlet, order);
  publish(outlet._id, 'data', { path: '/subscriptions' });
  return saved;
}

/* ---- the day's meals ---- */
const BY = 'Meal plan';

/** The order lines of one meal. Availability is not checked, because the meal is already paid for. */
async function mealLines(outlet, sub, dishes, portions, session) {
  const choices = dishes.map((d) => ({ itemId: String(d.itemId), variant: d.variant, qty: d.qty * portions }));
  const lines = await buildLines(outlet, choices, { type: sub.type, channel: 'web', alreadySold: true }, session);
  // A dish whose sizes were removed would otherwise be cooked without anyone noticing.
  const lost = dishes.findIndex((d, i) => lines[i].variant !== d.variant);
  if (lost >= 0) fail(400, `${lines[lost].name} no longer has a size called ${dishes[lost].variant}`);
  return lines;
}

/** Makes one subscription's order for one meal, unless it has been made or skipped already. */
async function makeMeal(outlet, id, date, meal, now) {
  const order = await tx(async (session) => {
    // Writing the subscription first makes two runs clash, so the later one runs again and sees this meal.
    const sub = await Subscription.findOneAndUpdate(
      { _id: id, outletId: outlet._id, status: 'active' }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!sub || await MealSlot.exists({ subscriptionId: id, date, meal }).session(session)) return null;
    const made = await MealSlot.countDocuments({ subscriptionId: id, status: 'made' }, { session });
    if (made >= sub.mealCount) return null;
    const dishes = await menuFor(sub.planId, date, meal, session);
    if (!dishes) return null;
    const meals = await newOrder(outlet, {
      type: sub.type, channel: 'web', packaging: 0, delivery: 0, placedAt: now, staffName: BY,
      customer: { name: sub.name, phone: sub.phone, address: sub.address },
      lines: await mealLines(outlet, sub, dishes, sub.portions, session),
    }, session);
    await closeFree(meals, { kind: 'plan', reason: sub.planName }, { name: BY }, session);
    recalc(meals);
    await meals.save({ session });
    await MealSlot.create([{ outletId: outlet._id, subscriptionId: id, date, meal, status: 'made', by: BY, orderId: meals._id }], { session });
    if (made + 1 >= sub.mealCount) {
      sub.status = 'finished';
      await sub.save({ session });
    }
    return meals;
  });
  if (!order) return;
  orderChanged(outlet, order);
  publish(outlet._id, 'data', { path: '/subscriptions' });
}

/**
 * Sends every meal that is due now to the kitchen. It is safe to run again, also while another run is going.
 * One failure is logged and does not stop the others.
 */
export async function createDueMeals(now = new Date()) {
  await makeMeals(now);
  await makeExtras(now);
  await expireExtras(now);
}

async function makeMeals(now) {
  const subs = await Subscription.find({ status: 'active' }, 'outletId startDate weekdays meals').lean();
  const date = istDate(now);
  for (const [outletId, mine] of Map.groupBy(subs, (s) => String(s.outletId))) {
    try {
      const settings = await settingsOf(outletId);
      const open = MEALS.filter((meal) => {
        const { from, until } = windowOf(settings, date, meal);
        return now >= from && now < until;
      });
      if (!open.length) continue;
      const [outlet, slots] = await Promise.all([Outlet.findById(outletId), MealSlot.find({ outletId, date }, 'subscriptionId meal').lean()]);
      const done = new Set(slots.map((s) => `${s.subscriptionId} ${s.meal}`));
      for (const meal of open) {
        for (const sub of mine.filter((s) => isDue(s, date, meal) && !done.has(`${s._id} ${meal}`))) {
          try {
            await makeMeal(outlet, sub._id, date, meal, now);
          } catch (e) {
            console.error(`Meal plan ${sub._id}, ${date} ${meal}:`, e.message);
          }
        }
      }
    } catch (e) {
      console.error(`Meal plans of outlet ${outletId}:`, e.message);
    }
  }
}

/** Cancels the order of a meal that was already made, and gives the meal back. */
export async function cancelMade(outlet, slotId, user) {
  let cooking;
  const order = await tx(async (session) => {
    cooking = false;
    const slot = await MealSlot.findOne({ _id: slotId, outletId: outlet._id }).session(session);
    if (!slot) fail(404, 'Meal not found');
    if (slot.status !== 'made') fail(409, 'This meal is not in the kitchen');
    const sub = await Subscription.findOneAndUpdate(
      { _id: slot.subscriptionId, outletId: outlet._id }, { touchedAt: new Date() }, { returnDocument: 'after', session },
    );
    const o = await Order.findOne({ _id: slot.orderId, outletId: outlet._id }).session(session);
    if (!o) fail(404, 'Order not found');
    cooking = o.lines.some((l) => ['queued', 'preparing'].includes(l.status));
    await cancelOrder(o, 'Meal cancelled', user, session);
    recalc(o);
    await o.save({ session });
    Object.assign(slot, { status: 'skipped', by: user.name });
    await slot.save({ session });
    await cancelExtras(session, { outletId: outlet._id, subscriptionId: slot.subscriptionId, date: slot.date, meal: slot.meal });
    if (sub?.status === 'finished') {
      sub.status = 'active';
      await sub.save({ session });
    }
    await logIn(session, outlet._id, user, 'Plan meal cancelled', `${sub?.planName} for ${sub?.name}, ${slot.date} ${slot.meal}`);
    return o;
  });
  orderChanged(outlet, order);
  if (cooking) publish(outlet._id, 'stopped', { label: `#${order.number}` });
  publish(outlet._id, 'data', { path: '/subscriptions' });
}

/** Whether a meal's time ended without an order or a skip. It is not used up. One from before the plan was paid for was not missed. */
function wasMissed(sub, slots, date, meal, paidAt, now, settings) {
  const { until } = windowOf(settings, date, meal);
  return now >= until && isDue(sub, date, meal) && !slots.some((s) => s.date === date && s.meal === meal) && !(paidAt >= until);
}

/** What staff need to know about one date: what to cook, what changed and what went wrong. */
export async function dayView(outletId, date, now = new Date()) {
  const today = istDate(now);
  const past = date < today ? date : null;
  const [outlet, settings, slots, extras, later] = await Promise.all([
    Outlet.findById(outletId), settingsOf(outletId), MealSlot.find({ outletId, date }).lean(), MealExtra.find({ outletId, date }).lean(),
    // A plan that is over now may still have been running at an earlier meal.
    MealSlot.find({ outletId, status: 'made', date: { $gte: past ?? today } }, 'subscriptionId date meal').lean(),
  ]);
  const subs = await Subscription.find({
    outletId, $or: [{ status: 'active' }, { _id: { $in: [...slots, ...later, ...extras].map((s) => s.subscriptionId) } }],
  }).lean();
  const [devices, history, bills, plans] = await Promise.all([
    PushDevice.find({ outletId }, 'subscriptionId').lean(),
    MealSlot.find({ outletId, subscriptionId: { $in: subs.map((s) => s._id) } }, 'subscriptionId date meal status').lean(),
    Order.find({ outletId, _id: { $in: subs.map((s) => s.orderId) } }, 'paidAt status').lean(),
    Plan.find({ outletId, _id: { $in: subs.map((s) => s.planId) } }, 'name').lean(),
  ]);
  const byId = new Map(subs.map((s) => [String(s._id), s]));
  const notified = new Set(devices.map((d) => String(d.subscriptionId)));
  const slotsBySub = Map.groupBy(history, (s) => String(s.subscriptionId));
  const billOf = new Map(bills.map((o) => [String(o._id), o]));

  const dishes = new Map();
  const cooked = []; // Every line to be cooked, with its subscription and meal.
  const add = (lines, sub, meal) => {
    for (const l of lines.filter((x) => x.status !== 'void')) {
      const key = JSON.stringify([l.name, l.variant || '']);
      if (!dishes.has(key)) dishes.set(key, { name: l.name, variant: l.variant || '', qty: 0 });
      dishes.get(key).qty += l.qty;
      cooked.push({ line: l, sub, meal });
    }
  };
  const warnings = new Map();
  // A subscription keeps the name its plan had when it was bought. Staff look for the one it has now.
  const warn = (kind, { planId, planName: bought }, meal, detail) => warnings.set(JSON.stringify([kind, planId, meal, detail]), {
    kind, planId, planName: plans.find((p) => String(p._id) === String(planId))?.name ?? bought, meal, detail,
  });
  const named = (s) => {
    const sub = byId.get(String(s.subscriptionId));
    return { _id: s._id, subscriptionId: s.subscriptionId, name: sub?.name, planName: sub?.planName, meal: s.meal, by: s.by, orderId: s.orderId };
  };

  const made = slots.filter((s) => s.status === 'made');
  const orders = await Order.find({ outletId, _id: { $in: made.map((s) => s.orderId) } }, 'lines').lean();
  for (const s of made) add(orders.find((o) => String(o._id) === String(s.orderId))?.lines || [], byId.get(String(s.subscriptionId)), s.meal);

  // Subscribers of one plan share its menu, so each menu is checked once.
  const menus = new Map();
  const menuLines = (sub, meal) => {
    const key = `${sub.planId} ${meal}`;
    if (!menus.has(key)) {
      menus.set(key, (async () => {
        const list = await menuFor(sub.planId, date, meal);
        if (!list) return { kind: 'noMenu', detail: `No menu for ${date}` };
        try {
          return { lines: await mealLines(outlet, sub, list, 1, null) };
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return { kind: 'badDish', detail: e.message };
        }
      })());
    }
    return menus.get(key);
  };

  for (const sub of subs) {
    const mine = slotsBySub.get(String(sub._id)) || [];
    const bill = billOf.get(String(sub.orderId));
    if (sub.status === 'active') {
      if (bill?.status === 'refunded') warn('refunded', sub, undefined, sub.name);
      // upcoming leaves out skipped and made meals, ended times and meals beyond the plan's count.
      for (const { meal } of upcoming(sub, mine, today, now, settings).filter((x) => x.date === date)) {
        const menu = await menuLines(sub, meal);
        if (menu.lines) add(menu.lines.map((l) => ({ ...l, qty: l.qty * sub.portions })), sub, meal);
        else warn(menu.kind, sub, meal, menu.detail);
      }
    }
    for (const day of new Set([today, past ?? today])) {
      for (const meal of MEALS) {
        const running = sub.status === 'active' || later.some((m) => String(m.subscriptionId) === String(sub._id)
          && (m.date > day || (m.date === day && MEALS.indexOf(m.meal) > MEALS.indexOf(meal))));
        if (running && wasMissed(sub, mine, day, meal, bill?.paidAt, now, settings)) warn('missed', sub, meal, `${sub.name}, ${day}`);
      }
    }
  }

  if (date >= today) {
    const ids = cooked.flatMap(({ line }) => [line.itemId, ...(line.parts || []).map((p) => p.itemId)]);
    const out = await Item.find({ outletId, _id: { $in: ids }, available: false }, 'name').lean();
    for (const { line, sub, meal } of cooked) {
      for (const { itemId } of [line, ...(line.parts || [])]) {
        const item = out.find((i) => String(i._id) === String(itemId));
        if (item) warn('soldOut', sub, meal, item.name);
      }
    }
  }

  const ending = subs.filter((s) => s.status === 'active').map((s) => ({
    _id: s._id, name: s.name, planName: s.planName,
    mealsLeft: s.mealCount - (slotsBySub.get(String(s._id)) || []).filter((x) => x.status === 'made').length,
  })).filter((s) => s.mealsLeft <= 3);
  return {
    // Staff who take a payment need the first day a plan may start on.
    startFrom: firstStart(settings, now),
    dishes: [...dishes.values()].sort((a, b) => a.name.localeCompare(b.name) || a.variant.localeCompare(b.variant)),
    made: made.map(named), skipped: slots.filter((s) => s.status === 'skipped').map(named),
    extras: extras.map((e) => ({ ...e, subscriberName: byId.get(String(e.subscriptionId))?.name })), warnings: [...warnings.values()], ending,
    withoutPush: subs.filter((s) => s.status === 'active' && !notified.has(String(s._id))).map((s) => s.name),
  };
}

/* ---- extra food ---- */
/** Cancels requested and accepted extras that no order has been made for. */
export const cancelExtras = (session, filter) => MealExtra.updateMany(
  { ...filter, status: { $in: ['requested', 'accepted'] }, orderId: null }, { status: 'cancelled' }, { session },
);

/** One open, unpaid order for the accepted extras of a meal that was made. Unanswered ones expire. */
async function orderExtras(outlet, { subscriptionId: id, date, meal }, now) {
  const order = await tx(async (session) => {
    // Writing the subscription first makes two runs clash, so the later one finds these extras ordered already.
    const sub = await Subscription.findOneAndUpdate({ _id: id, outletId: outlet._id }, { touchedAt: now }, { returnDocument: 'after', session });
    if (!sub || !(await MealSlot.exists({ subscriptionId: id, date, meal, status: 'made' }).session(session))) return null;
    const mine = { outletId: outlet._id, subscriptionId: id, date, meal, orderId: null };
    await MealExtra.updateMany({ ...mine, status: 'requested' }, { status: 'expired' }, { session });
    const lines = [];
    const ordered = [];
    for (const extra of await MealExtra.find({ ...mine, status: 'accepted' }).session(session)) {
      try {
        const [line] = await mealLines(outlet, sub, [extra], 1, session);
        lines.push({ ...line, unitPrice: extra.unitPrice });
        ordered.push(extra);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        // The item or its size was deleted, so it cannot be cooked any more.
        extra.status = 'expired';
        await extra.save({ session });
      }
    }
    if (!lines.length) return null;
    const extras = await newOrder(outlet, {
      type: sub.type, channel: 'web', packaging: 0, delivery: 0, placedAt: now, staffName: BY,
      customer: { name: sub.name, phone: sub.phone, address: sub.address }, lines,
    }, session);
    await fireKot(extras, BY, session);
    recalc(extras);
    await extras.save({ session });
    for (const extra of ordered) {
      extra.orderId = extras._id;
      await extra.save({ session });
    }
    return extras;
  });
  if (order) orderChanged(outlet, order);
  publish(outlet._id, 'data', { path: '/subscriptions' });
}

/** Starts from today's made meals, not from active plans, because a plan can finish with its last meal. */
async function makeExtras(now) {
  const date = istDate(now);
  const made = await MealSlot.find({ date, status: 'made' }, 'outletId subscriptionId meal').lean();
  if (!made.length) return;
  const waiting = await MealExtra.find(
    { date, subscriptionId: { $in: made.map((s) => s.subscriptionId) }, status: { $in: ['requested', 'accepted'] }, orderId: null }, 'subscriptionId meal',
  ).lean();
  const due = new Set(waiting.map((e) => `${e.subscriptionId} ${e.meal}`));
  for (const slot of made.filter((s) => due.has(`${s.subscriptionId} ${s.meal}`))) {
    try {
      const { from, until } = windowOf(await settingsOf(slot.outletId), date, slot.meal);
      if (now >= from && now < until) await orderExtras(await Outlet.findById(slot.outletId), { ...slot, date }, now);
    } catch (e) {
      console.error(`Extras of meal plan ${slot.subscriptionId}, ${date} ${slot.meal}:`, e.message);
    }
  }
}

/** Extras that were not ordered by the end of their meal's time expire, also when the meal was never made. */
async function expireExtras(now) {
  const waiting = { status: { $in: ['requested', 'accepted'] }, orderId: null };
  const extras = await MealExtra.find({ ...waiting, date: { $lte: istDate(now) } }, 'outletId date meal').lean();
  for (const [outletId, mine] of Map.groupBy(extras, (e) => String(e.outletId))) {
    try {
      const settings = await settingsOf(outletId);
      const over = mine.filter((e) => now >= windowOf(settings, e.date, e.meal).until);
      if (!over.length) continue;
      await MealExtra.updateMany({ ...waiting, _id: { $in: over.map((e) => e._id) } }, { status: 'expired' });
      publish(outletId, 'data', { path: '/subscriptions' });
    } catch (e) {
      console.error(`Extras of outlet ${outletId}:`, e.message);
    }
  }
}

/* ---- notices and devices ---- */
const DEVICES = 5;
const AT_ONCE = 5;

/** 20:00 is shown as 8 PM, and 20:30 as 8:30 PM. */
function clock(time) {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
}

/** The notice about one date, or null when no meal with a menu is coming then. */
async function noticeText(sub, slots, date, now, settings, session) {
  const parts = [];
  for (const { meal } of upcoming(sub, slots, istDate(now), now, settings).filter((x) => x.date === date)) {
    const menu = await menuFor(sub.planId, date, meal, session);
    if (!menu) continue;
    const items = await Item.find({ outletId: sub.outletId, _id: { $in: menu.map((d) => d.itemId) } }, 'name variants').session(session).lean();
    const dishes = namedDishes(menu, items).map((d) => (d.variant ? `${d.name} (${d.variant})` : d.name));
    if (dishes.length) parts.push(`${meal === 'lunch' ? 'Lunch' : 'Dinner'}: ${dishes.join(', ')}.`);
  }
  return parts.length ? `Tomorrow: ${parts.join(' ')} Cancel before ${clock(settings.cutoff)}.` : null;
}

/** Saves one subscription's notice, then sends it to each of its devices. clock gives the time of this moment. */
async function notify(outlet, id, date, clock, settings) {
  let found;
  try {
    found = await tx(async (session) => {
      const now = clock();
      if (!isOpen(settings, date, now)) return null;
      // Read now, not when the run began, and written first so a change made at this moment clashes with it.
      const sub = await Subscription.findOneAndUpdate(
        { _id: id, outletId: outlet._id, status: 'active' }, { touchedAt: now }, { returnDocument: 'after', session },
      );
      if (!sub) return null;
      const slots = await MealSlot.find({ subscriptionId: id }).session(session).lean();
      const text = await noticeText(sub, slots, date, now, settings, session);
      if (!text) return null;
      // Saved before sending: of two runs at the same moment, only the one that saves it sends it.
      await MealNotice.create([{ outletId: outlet._id, subscriptionId: id, date, text }], { session });
      return { text, token: sub.token, devices: await PushDevice.find({ subscriptionId: id }).session(session).lean() };
    });
  } catch (e) {
    if (isDuplicate(e)) return;
    throw e;
  }
  if (!found) return;
  publish(outlet._id, 'data', { path: '/subscriptions' });
  const { text, token: link, devices } = found;
  const now = clock();
  // A restored subscription has no link to open until staff make a new one.
  if (!pushReady() || !link || !isOpen(settings, date, now)) return;
  const payload = { title: outlet.name, body: text, url: `/my-plan/${link}` };
  const ttl = Math.round((timeOn(istDate(now), settings.cutoff) - now) / 1000);
  await Promise.all(devices.map(async (device) => {
    if (await sendPush(device, payload, ttl) === 'gone') await PushDevice.deleteOne({ _id: device._id });
  }));
}

/**
 * Tells each subscriber what is coming tomorrow, once, from notifyAt until the cutoff.
 * One failure is logged and does not stop the others.
 */
export async function sendNotices(now = new Date()) {
  // A long run must see the cutoff pass, so the time it has taken is added to now.
  const began = Date.now();
  const clock = () => new Date(now.getTime() + Date.now() - began);
  const today = istDate(now);
  const date = addDays(today, 1);
  const subs = await Subscription.find({ status: 'active' }, 'outletId').lean();
  for (const [outletId, mine] of Map.groupBy(subs, (s) => String(s.outletId))) {
    try {
      const settings = await settingsOf(outletId);
      if (now < timeOn(today, settings.notifyAt) || !isOpen(settings, date, now)) continue;
      const done = new Set((await MealNotice.find({ outletId, date }, 'subscriptionId').lean()).map((n) => String(n.subscriptionId)));
      const left = mine.filter((s) => !done.has(String(s._id)));
      if (!left.length) continue;
      const outlet = await Outlet.findById(outletId);
      // A few at a time, so one slow push service does not hold up everyone else.
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        for (let sub = left.shift(); sub; sub = left.shift()) {
          try {
            await notify(outlet, sub._id, date, clock, settings);
          } catch (e) {
            console.error(`Notice of meal plan ${sub._id}, ${date}:`, e.message);
          }
        }
      }));
    } catch (e) {
      console.error(`Meal notices of outlet ${outletId}:`, e.message);
    }
  }
}

/** Saves a browser to notify. A subscription keeps its five newest. */
export const saveDevice = (sub, { endpoint, keys }, now = new Date()) => tx(async (session) => {
  // Looked up by the link again, so a link replaced a moment ago cannot add a device.
  const s = await Subscription.findOneAndUpdate(
    { _id: sub._id, outletId: sub.outletId, token: sub.token }, { touchedAt: now }, { returnDocument: 'after', session },
  );
  if (!s) fail(404, 'This link is no longer valid. Please ask the restaurant.');
  await PushDevice.updateOne(
    { subscriptionId: s._id, endpoint }, { $set: { outletId: s.outletId, authKey: keys.auth, publicKey: keys.p256dh } }, { upsert: true, session },
  );
  const all = await PushDevice.find({ subscriptionId: s._id }).sort({ createdAt: -1 }).session(session).lean();
  const extra = all.filter((d) => d.endpoint !== endpoint).slice(DEVICES - 1);
  if (extra.length) await PushDevice.deleteMany({ _id: { $in: extra.map((d) => d._id) } }, { session });
});

/* ---- what the customer and staff can change ---- */
const AHEAD = 60;
const EXTRAS_WAITING = 10;
const TOO_LATE = 'It is too late to change this meal';

/**
 * Runs one change to an active subscription. Writing the subscription first makes the change clash with
 * createDueMeals, so whichever is second runs again and sees what the first one did.
 */
async function change(sub, now, fn) {
  const settings = await settingsOf(sub.outletId);
  const out = await tx(async (session) => {
    const s = await Subscription.findOneAndUpdate(
      { _id: sub._id, outletId: sub.outletId, status: 'active' }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!s) fail(409, 'This plan cannot be changed');
    return fn(s, session, settings);
  });
  publish(sub.outletId, 'data', { path: '/subscriptions' });
  return out;
}

const slotOf = (s, date, meal) => ({ outletId: s.outletId, subscriptionId: s._id, date, meal });

function checkAhead(date, now) {
  if (date > addDays(istDate(now), AHEAD)) fail(400, `Choose a date within ${AHEAD} days`);
}

/** Customers are held to the cutoff. Staff have until the meal's orders are created. */
function checkTime(settings, { date, meal }, by, now) {
  const open = by === 'customer' ? isOpen(settings, date, now) : now < windowOf(settings, date, meal).from;
  if (!open) fail(409, TOO_LATE);
}

async function addSkip(s, { date, meal }, by, session) {
  await MealSlot.create([{ ...slotOf(s, date, meal), status: 'skipped', by }], { session });
  await cancelExtras(session, slotOf(s, date, meal));
}

/** Corrects who a plan is for and how they get it. Its bill, meals already made and the customer records stay as they are. */
export async function correctDetails(outletId, id, fields, user, now = new Date()) {
  const out = await tx(async (session) => {
    const s = await Subscription.findOneAndUpdate(
      { _id: id, outletId, status: { $in: ['requested', 'active'] } }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!s) fail(409, 'This plan is over, so its details can no longer be changed');
    const changed = Object.keys(fields).filter((k) => fields[k] !== undefined && fields[k] !== (s[k] ?? ''));
    Object.assign(s, Object.fromEntries(changed.map((k) => [k, fields[k]])));
    if (s.type === 'delivery' && !s.address) fail(400, 'Add the delivery address');
    if (!changed.length) return s;
    await s.save({ session });
    const bill = s.orderId && await Order.findOne({ _id: s.orderId, outletId }, 'invoiceNo').session(session).lean();
    await logIn(session, outletId, user, 'Meal plan details changed', `${s.planName}, ${bill?.invoiceNo ?? 'request'}: ${changed.join(', ')}`);
    return s;
  });
  publish(outletId, 'data', { path: '/subscriptions' });
  return out;
}

export const skip = (sub, { date, meal }, by, now = new Date()) => change(sub, now, async (s, session, settings) => {
  checkAhead(date, now);
  checkTime(settings, { date, meal }, by, now);
  if (!isDue(s, date, meal)) fail(400, 'No meal is due then');
  const slot = await MealSlot.findOne(slotOf(s, date, meal)).session(session);
  if (slot?.status === 'made') fail(409, 'This meal is already in the kitchen');
  if (!slot) await addSkip(s, { date, meal }, by, session);
});

export const unskip = (sub, { date, meal }, by, now = new Date()) => change(sub, now, async (s, session, settings) => {
  checkTime(settings, { date, meal }, by, now);
  const slot = await MealSlot.findOne(slotOf(s, date, meal)).session(session);
  if (!slot) return;
  // A meal that had an order was cancelled in the kitchen, and is not made a second time.
  if (slot.status !== 'skipped' || slot.orderId) fail(409, 'This meal cannot be brought back');
  if (by === 'customer' && slot.by !== 'customer') fail(409, 'The restaurant cancelled this meal. Please call the restaurant to get it back.');
  await slot.deleteOne({ session });
});

/**
 * Skips every day of these dates that the customer may still skip. The reply counts only meals the plan still has,
 * and says which ones it is too late for.
 */
export async function pause(sub, { from, to }, now = new Date()) {
  if (from > to || from < istDate(now)) fail(400, 'Choose dates from today onwards, in order');
  checkAhead(to, now);
  return change(sub, now, async (s, session, settings) => {
    const slots = await MealSlot.find({ subscriptionId: s._id }).session(session).lean();
    const coming = new Set(upcoming(s, slots, istDate(now), now, settings).map((x) => `${x.date} ${x.meal}`));
    const skipped = [];
    const late = [];
    for (let date = from; date <= to; date = addDays(date, 1)) {
      for (const meal of MEALS.filter((m) => isDue(s, date, m))) {
        const slot = slots.find((x) => x.date === date && x.meal === meal);
        if (slot?.status === 'skipped') continue;
        const has = coming.has(`${date} ${meal}`);
        if (slot || !isOpen(settings, date, now)) {
          if (slot || has) late.push({ date, meal });
        } else {
          await addSkip(s, { date, meal }, 'customer', session);
          if (has) skipped.push({ date, meal });
        }
      }
    }
    return { skipped, late };
  });
}

/** Asks for more food with one meal. The price of this moment is the price that will be charged. */
export const askExtra = (sub, { date, meal, itemId, variant = '', qty }, now = new Date()) => change(sub, now, async (s, session, settings) => {
  checkAhead(date, now);
  if (!isOpen(settings, date, now)) fail(409, TOO_LATE);
  const slots = await MealSlot.find({ subscriptionId: s._id }).session(session).lean();
  if (!upcoming(s, slots, istDate(now), now, settings).some((x) => x.date === date && x.meal === meal)) fail(409, 'No meal is coming then');
  const waiting = await MealExtra.countDocuments({ subscriptionId: s._id, status: 'requested', date: { $gte: istDate(now) } }, { session });
  if (waiting >= EXTRAS_WAITING) fail(409, 'Please wait for the restaurant to answer your earlier requests');
  const item = await Item.findOne({ _id: itemId, outletId: s.outletId, online: true }).session(session);
  if (!item || item.addonGroupIds.length) fail(400, 'This item cannot be asked for');
  const outlet = await Outlet.findById(s.outletId).session(session);
  const [line] = await mealLines(outlet, s, [{ itemId, variant, qty }], 1, session);
  const [extra] = await MealExtra.create([{ ...slotOf(s, date, meal), itemId, variant, qty, name: line.name, unitPrice: line.unitPrice }], { session });
  return extra;
});

export const cancelExtra = (sub, id, now = new Date()) => change(sub, now, async (s, session, settings) => {
  const extra = await MealExtra.findOne({ _id: id, outletId: s.outletId, subscriptionId: s._id }).session(session);
  if (!extra) fail(404, 'Request not found');
  if (!isOpen(settings, extra.date, now)) fail(409, TOO_LATE);
  if (!['requested', 'accepted'].includes(extra.status) || extra.orderId) fail(409, 'This request can no longer be cancelled');
  extra.status = 'cancelled';
  await extra.save({ session });
});

/** Staff say yes or no to a request. Yes is possible until the meal's orders are created. */
export async function answerExtra(outlet, id, accepted, user, now = new Date()) {
  const notFound = () => fail(404, 'Request not found');
  const found = (await MealExtra.findOne({ _id: id, outletId: outlet._id }, 'subscriptionId').lean()) || notFound();
  const settings = await settingsOf(outlet._id);
  const out = await tx(async (session) => {
    const sub = await Subscription.findOneAndUpdate(
      { _id: found.subscriptionId, outletId: outlet._id }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    const extra = (await MealExtra.findOne({ _id: id, outletId: outlet._id }).session(session)) || notFound();
    if (extra.status !== 'requested') fail(409, 'This request has already been answered');
    if (accepted) {
      const { from } = windowOf(settings, extra.date, extra.meal);
      if (sub?.status !== 'active' || now >= from) fail(409, 'It is too late to accept this request');
    }
    extra.status = accepted ? 'accepted' : 'rejected';
    await extra.save({ session });
    await logIn(session, outlet._id, user, `Meal plan extra ${extra.status}`, `${extra.qty} x ${extra.name} for ${sub?.name}, ${extra.date} ${extra.meal}`);
    return extra;
  });
  publish(outlet._id, 'data', { path: '/subscriptions' });
  return out;
}

/* ---- what the customer sees ---- */
/** What a customer may see of an extra. */
export const extraView = ({ _id, date, meal, name, variant, qty, unitPrice, status }) => ({ _id, date, meal, name, variant, qty, unitPrice, status });

/** Items with what a page needs to draw them: diet, photo and the name of their category. */
export async function dishItems(outletId, ids) {
  const [items, categories] = await Promise.all([
    Item.find({ outletId, _id: { $in: ids } }, 'name variants diet photo categoryId').lean(), Category.find({ outletId }, 'name').lean(),
  ]);
  return items.map((i) => ({ ...i, category: categoryOf(i, categories) }));
}
const categoryOf = (item, categories) => categories.find((c) => String(c._id) === String(item.categoryId))?.name;
const faceOf = (item) => ({ diet: item?.diet, photo: item?.photo ?? null, category: item?.category });

/** A menu's dishes with their names. A menu with a deleted dish or size counts as no menu. */
export function namedDishes(dishes, items, portions = 1) {
  const list = (dishes || []).map((d) => {
    const item = items.find((i) => String(i._id) === String(d.itemId));
    const fits = item && (item.variants?.length ? item.variants.some((v) => v.name === d.variant) : !d.variant);
    return fits ? { name: item.name, variant: d.variant || '', qty: d.qty * portions, ...faceOf(item) } : null;
  });
  return list.includes(null) ? [] : list;
}

/** Online items without add-ons, at the prices an extra would be charged. */
async function extraItems(outlet, type) {
  const [items, categories] = await Promise.all([
    Item.find({ outletId: outlet._id, online: true, addonGroupIds: { $size: 0 } }, 'name categoryId description diet price variants photo available').sort({ name: 1 }).lean(),
    Category.find({ outletId: outlet._id }, 'name').lean(),
  ]);
  const markup = outlet.markup?.[channelKey(type, 'web')] || 0;
  const price = (item, variant) => priceLine(item, { variant, qty: 1 }, [], markup).unitPrice;
  return items.map(({ _id, name, description, diet, photo, available, ...item }) => ({
    _id, name, description, diet, photo, available, category: categoryOf(item, categories),
    price: item.variants?.length ? null : price(item),
    variants: (item.variants || []).map((v) => ({ name: v.name, price: price(item, v.name) })),
  }));
}

const DAYS = 14;

/** The customer's page. It never holds a phone number or an address. */
export async function planView(sub, now = new Date()) {
  const today = istDate(now);
  const [outlet, settings, slots, extras, notice, bill] = await Promise.all([
    Outlet.findById(sub.outletId), settingsOf(sub.outletId), MealSlot.find({ subscriptionId: sub._id }).lean(),
    MealExtra.find({ subscriptionId: sub._id, date: { $gte: today } }).sort({ date: 1, meal: -1, createdAt: 1 }).lean(),
    // Only while it is still about tomorrow.
    MealNotice.findOne({ subscriptionId: sub._id, date: addDays(today, 1) }).lean(),
    Order.findOne({ _id: sub.orderId, outletId: sub.outletId }, 'paidAt').lean(),
  ]);
  const running = ['requested', 'active'].includes(sub.status);
  const coming = new Set((running ? upcoming(sub, slots, today, now, settings) : []).map((x) => `${x.date} ${x.meal}`));
  const shown = [];
  for (let n = 0; n < DAYS; n++) {
    const date = addDays(today, n);
    for (const meal of MEALS) {
      const slot = slots.find((s) => s.date === date && s.meal === meal);
      const missed = sub.status === 'active' && wasMissed(sub, slots, date, meal, bill?.paidAt, now, settings);
      if (slot || missed || coming.has(`${date} ${meal}`)) shown.push({ date, meal, slot, missed });
    }
  }
  const menus = await Promise.all(shown.map((d) => (d.slot?.status === 'made' ? null : menuFor(sub.planId, d.date, d.meal))));
  const [orders, extra] = await Promise.all([
    Order.find({ outletId: sub.outletId, _id: { $in: shown.filter((d) => d.slot?.status === 'made').map((d) => d.slot.orderId) } }, 'lines').lean(),
    extraItems(outlet, sub.type),
  ]);
  const items = await dishItems(sub.outletId, [...menus.flatMap((m) => m || []), ...orders.flatMap((o) => o.lines)].map((d) => d.itemId));
  const days = shown.map(({ date, meal, slot, missed }, i) => {
    const state = slot?.status ?? (missed ? 'missed' : 'due');
    const byRestaurant = state === 'skipped' && slot.by !== 'customer';
    const dishes = state === 'made'
      ? (orders.find((o) => String(o._id) === String(slot.orderId))?.lines || []).filter((l) => l.status !== 'void').map(({ itemId, name, variant, qty }) => ({ name, variant: variant || '', qty, ...faceOf(items.find((i) => String(i._id) === String(itemId))) }))
      : namedDishes(menus[i], items, sub.portions);
    return { date, meal, dishes, state, byRestaurant, open: sub.status === 'active' && state !== 'made' && !byRestaurant && !slot?.orderId && isOpen(settings, date, now) };
  });
  const { planName, period, portions, type, weekdays, meals, mealCount, price, startDate } = sub;
  return {
    outlet: { name: outlet.name, phone: outlet.phone, taxInclusive: outlet.taxInclusive, slug: outlet.webOrdering ? outlet.slug : null }, name: sub.name, today,
    plan: { name: planName, period, portions, type, weekdays, meals, mealCount, price, startDate },
    status: sub.status, mealsLeft: mealCount - slots.filter((s) => s.status === 'made').length,
    endDate: running ? endDate(sub, slots, today, now, settings) : null,
    cutoff: settings.cutoff, days, extras: extras.map(extraView), items: extra,
    notice: notice ? { date: notice.date, text: notice.text, seen: !!notice.seenAt } : null,
    pushKey: pushReady() ? process.env.PUSH_PUBLIC_KEY : null,
  };
}
