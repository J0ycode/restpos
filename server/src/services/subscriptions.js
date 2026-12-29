import { model, Schema } from '../db.js';
import { fail, publish, token, tx } from '../lib.js';
import { logIn, newOrder, orderChanged, settle } from './orders.js';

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
export const settingsOf = (id) => SubscriptionSetting.findOneAndUpdate(
  { outletId: id }, { $setOnInsert: { notifyAt: '17:00' } }, { upsert: true, returnDocument: 'after' },
);

/** What a subscription keeps of its plan. */
export const copyPlan = (p) => ({
  planId: p._id, planName: p.name, period: p.period, price: p.price, taxRate: p.taxRate, weekdays: [...p.weekdays], meals: [...p.meals], mealCount: p.mealCount,
});

/** The dishes of one meal. A menu set for that date wins over the one for its weekday. */
export async function menuFor(planId, date, meal) {
  const menu = (await PlanMenu.findOne({ planId, meal, date }).lean())
    || (await PlanMenu.findOne({ planId, meal, weekday: new Date(date).getUTCDay() }).lean());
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
