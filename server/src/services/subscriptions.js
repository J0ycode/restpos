import { model, Schema } from '../db.js';
import { fail, HttpError, istDate, publish, token, tx } from '../lib.js';
import { Item, Order, Outlet } from '../models.js';
import { isDue, MEALS, upcoming, weekdayOf, windowOf } from './meal-dates.js';
import { buildLines, cancelOrder, closeFree, logIn, newOrder, orderChanged, recalc, settle } from './orders.js';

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
}, [[{ subscriptionId: 1, date: 1 }], [{ outletId: 1, date: 1 }]]));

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

/**
 * Takes payment for a plan and makes its subscription active, all in one transaction.
 * sub is a new one that is not saved yet, or one the customer requested.
 */
export async function sell(outlet, sub, { mode, ref }, user, now = new Date()) {
  const byStaff = sub.isNew;
  let order;
  const saved = await tx(async (session) => {
    // Built or claimed inside, because the whole step runs again after a clash.
    const s = byStaff ? new Subscription(sub.toObject()) : await Subscription.findOneAndUpdate(
      { _id: sub._id, outletId: outlet._id, status: 'requested' }, { touchedAt: now }, { returnDocument: 'after', session },
    );
    if (!s) fail(409, 'This request has already been answered');
    s.startDate = sub.startDate;
    order = await newOrder(outlet, {
      type: 'pickup', channel: byStaff ? 'pos' : 'web', stage: 'delivered', packaging: 0, delivery: 0, placedAt: now,
      customer: { name: s.name, phone: s.phone, address: s.address }, createdBy: user._id, staffName: user.name,
      // No menu item and no station, so nothing reaches the kitchen or uses stock.
      lines: [{ name: s.planName, qty: s.portions, unitPrice: s.price, taxRate: s.taxRate, taxType: 'GST', station: '', addons: [] }],
    }, session);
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
    outletId, $or: [{ status: 'active' }, { _id: { $in: [...slots, ...later].map((s) => s.subscriptionId) } }],
  }).lean();
  const [history, bills] = await Promise.all([
    MealSlot.find({ outletId, subscriptionId: { $in: subs.map((s) => s._id) } }, 'subscriptionId date meal status').lean(),
    Order.find({ outletId, _id: { $in: subs.map((s) => s.orderId) } }, 'paidAt').lean(),
  ]);
  const byId = new Map(subs.map((s) => [String(s._id), s]));
  const slotsBySub = Map.groupBy(history, (s) => String(s.subscriptionId));
  const paidAt = new Map(bills.map((o) => [String(o._id), o.paidAt]));

  const dishes = new Map();
  const cooked = []; // Every line to be cooked, with its plan and meal.
  const add = (lines, planName, meal) => {
    for (const l of lines.filter((x) => x.status !== 'void')) {
      const key = JSON.stringify([l.name, l.variant || '']);
      if (!dishes.has(key)) dishes.set(key, { name: l.name, variant: l.variant || '', qty: 0 });
      dishes.get(key).qty += l.qty;
      cooked.push({ line: l, planName, meal });
    }
  };
  const warnings = new Map();
  const warn = (kind, planName, meal, detail) => warnings.set(JSON.stringify([kind, planName, meal, detail]), { kind, planName, meal, detail });
  const named = (s) => {
    const sub = byId.get(String(s.subscriptionId));
    return { _id: s._id, subscriptionId: s.subscriptionId, name: sub?.name, planName: sub?.planName, meal: s.meal, by: s.by, orderId: s.orderId };
  };

  const made = slots.filter((s) => s.status === 'made');
  const orders = await Order.find({ outletId, _id: { $in: made.map((s) => s.orderId) } }, 'lines').lean();
  for (const s of made) add(orders.find((o) => String(o._id) === String(s.orderId))?.lines || [], named(s).planName, s.meal);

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
    if (sub.status === 'active') {
      // upcoming leaves out skipped and made meals, ended times and meals beyond the plan's count.
      for (const { meal } of upcoming(sub, mine, today, now, settings).filter((x) => x.date === date)) {
        const menu = await menuLines(sub, meal);
        if (menu.lines) add(menu.lines.map((l) => ({ ...l, qty: l.qty * sub.portions })), sub.planName, meal);
        else warn(menu.kind, sub.planName, meal, menu.detail);
      }
    }
    for (const day of new Set([today, past ?? today])) {
      for (const meal of MEALS) {
        const { until } = windowOf(settings, day, meal);
        const running = sub.status === 'active' || later.some((m) => String(m.subscriptionId) === String(sub._id)
          && (m.date > day || (m.date === day && MEALS.indexOf(m.meal) > MEALS.indexOf(meal))));
        if (now < until || !running || !isDue(sub, day, meal) || mine.some((s) => s.date === day && s.meal === meal)) continue;
        // A plan paid for after the meal time has not missed that meal.
        if (paidAt.get(String(sub.orderId)) >= until) continue;
        warn('missed', sub.planName, meal, `${sub.name}, ${day}`);
      }
    }
  }

  if (date >= today) {
    const ids = cooked.flatMap(({ line }) => [line.itemId, ...(line.parts || []).map((p) => p.itemId)]);
    const out = await Item.find({ outletId, _id: { $in: ids }, available: false }, 'name').lean();
    for (const { line, planName, meal } of cooked) {
      for (const { itemId } of [line, ...(line.parts || [])]) {
        const item = out.find((i) => String(i._id) === String(itemId));
        if (item) warn('soldOut', planName, meal, item.name);
      }
    }
  }

  const ending = subs.filter((s) => s.status === 'active').map((s) => ({
    _id: s._id, name: s.name, planName: s.planName,
    mealsLeft: s.mealCount - (slotsBySub.get(String(s._id)) || []).filter((x) => x.status === 'made').length,
  })).filter((s) => s.mealsLeft <= 3);
  return {
    dishes: [...dishes.values()].sort((a, b) => a.name.localeCompare(b.name) || a.variant.localeCompare(b.variant)),
    made: made.map(named), skipped: slots.filter((s) => s.status === 'skipped').map(named), extras, warnings: [...warnings.values()], ending,
  };
}
