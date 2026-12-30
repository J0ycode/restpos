import { AGGREGATORS, channelKey, computeTotals, priceLine } from '../../../shared/billing.js';
import { isDuplicate, sql } from '../db.js';
import { fail, isManager, istDate, nextSeq, publish, token, tx } from '../lib.js';
import { AddonGroup, AuditLog, CashMove, Coupon, Customer, Item, Order, Outlet, Register, Table } from '../models.js';
import { closedCategories } from '../modules/setup.js';
import { comboParts, comboProblem, missingPart } from './combos.js';
import { moveForLines } from './stock.js';

export const ACTIVE = ['open', 'billed'];
const COOKING = ['queued', 'preparing', 'ready'];

export function recalc(order) {
  order.totals = computeTotals({
    lines: order.lines, type: order.type, discount: order.discount?.value ? order.discount : null,
    redeemValue: order.redeemPoints * order.pointValue, servicePct: order.servicePct,
    packaging: order.packaging, delivery: order.delivery,
    taxInclusive: order.taxInclusive, defaultTaxRate: order.defaultTaxRate, noCharge: order.noCharge,
  });
  order.markModified('totals');
}

/** Things that follow an order, such as printers and payment pages. They run after it is saved and never hold it up. */
const followers = [];
const working = new Set();
export const onOrderChange = (fn) => followers.push(fn);
export function orderChanged(outlet, order) {
  publish(outlet._id, 'order', { id: String(order._id) });
  for (const fn of followers) {
    const work = fn(outlet, order).catch((e) => console.error('After an order changed:', e.message)).finally(() => working.delete(work));
    working.add(work);
  }
}
/** Waits for that work. A command that ends by itself calls this before it closes the database. */
export async function followersDone() {
  while (working.size) await Promise.all(working);
}

/** Load an order, change it and save it as one transaction. */
export async function withOrder(outlet, id, fn, statuses = ['open']) {
  const order = await tx(async (session) => {
    const o = await Order.findOne({ _id: id, outletId: outlet._id }).session(session);
    if (!o) fail(404, 'Order not found');
    if (!statuses.includes(o.status)) fail(409, `This order is already ${o.status}`);
    await fn(o, session);
    recalc(o);
    await o.save({ session });
    return o;
  });
  orderChanged(outlet, order);
  return order;
}

/** Prices always come from the menu in the database, never from the request. */
export async function buildLines(outlet, choices, { type, channel, status = 'new', publicOnly = false, alreadySold = false }, session) {
  const items = await Item.find({ outletId: outlet._id, _id: { $in: choices.map((c) => c.itemId) } }).session(session);
  const partIds = items.flatMap((i) => i.combo.map((p) => p.itemId));
  const inside = partIds.length ? await Item.find({ outletId: outlet._id, _id: { $in: partIds } }).session(session) : [];
  const groups = await AddonGroup.find({ outletId: outlet._id }).session(session);
  // A guest page left open can still show dishes whose serving hours have ended.
  const closed = publicOnly ? await closedCategories(outlet._id, new Date(), session) : new Set();
  const markup = outlet.markup?.[channelKey(type, channel)] || 0;
  return choices.map((c) => {
    const item = items.find((i) => String(i._id) === c.itemId);
    if (!item || (publicOnly && !item.online)) fail(400, 'An item is no longer on the menu');
    if (!item.available && !alreadySold) fail(409, `${item.name} is sold out`);
    if (closed.has(String(item.categoryId))) fail(409, `${item.name} is not being served right now`);
    let line;
    try {
      line = { ...priceLine(item, c, groups, markup), status };
    } catch (e) {
      fail(400, e.message);
    }
    if (!item.combo.length) return line;
    const problem = comboProblem(item, inside);
    if (problem) fail(409, problem);
    const out = !alreadySold && missingPart(item, inside);
    if (out) fail(409, `${item.name} is sold out, because ${out.name} is`);
    const parts = comboParts(item, inside);
    return { ...line, parts, station: parts.find((p) => p.station)?.station || '' };
  });
}

/** Staff may correct saved details. A guest only proves they know a phone number, so they can add a customer but never change one. */
export async function findCustomer(outletId, c, session, byStaff = true) {
  if (!c?.phone) return null;
  const phone = c.phone.replace(/\s/g, '');
  const set = {};
  if (c.name) set.name = c.name;
  if (c.address) set.address = c.address;
  return Customer.findOneAndUpdate(
    { outletId, phone },
    byStaff ? { $set: set, $setOnInsert: { outletId, phone } } : { $setOnInsert: { ...set, outletId, phone } },
    { upsert: true, returnDocument: 'after', session },
  );
}

export async function newOrder(outlet, data, session) {
  const day = istDate(data.placedAt);
  const order = new Order({
    outletId: outlet._id, trackToken: token(), number: await nextSeq(`order:${outlet._id}:${day}`, session),
    taxInclusive: outlet.taxInclusive, defaultTaxRate: outlet.defaultTaxRate, pointValue: outlet.pointValue,
    servicePct: data.type === 'dinein' ? outlet.servicePct : 0,
    packaging: data.type === 'dinein' ? 0 : outlet.packagingFee,
    delivery: data.type === 'delivery' && !AGGREGATORS.includes(data.channel) ? outlet.deliveryFee : 0,
    ...data,
  });
  if (data.type === 'dinein' && data.tableId) {
    // Writing the table makes two people opening it at once conflict, so only one wins.
    const t = await Table.findOneAndUpdate({ _id: data.tableId, outletId: outlet._id }, { touchedAt: new Date() }, { session });
    if (!t) fail(400, 'Table not found');
    order.tableName = t.name;
  }
  const customer = await findCustomer(outlet._id, data.customer, session, data.channel === 'pos');
  if (customer) order.customerId = customer._id;
  recalc(order);
  return order;
}

export async function fireKot(order, by, session, fresh = order.lines.filter((l) => l.status === 'new')) {
  if (!fresh.length) return null;
  const kotNo = await nextSeq(`kot:${order.outletId}:${istDate()}`, session);
  const now = new Date();
  for (const l of fresh) {
    l.kotNo = kotNo;
    l.sentAt = now;
    // Nobody cooks these. At a table someone still has to bring them, so they wait as ready.
    const first = (station) => (station ? 'queued' : order.type === 'dinein' ? 'ready' : 'served');
    l.status = first(l.station);
    l.parts?.forEach((p) => { p.status = first(p.station); });
  }
  if (order.stage === 'ready') order.stage = 'preparing';
  await moveForLines(order, fresh, -1, by, session);
  return kotNo;
}

export async function giveInvoice(order, outlet, session, at = new Date()) {
  if (order.invoiceNo) return;
  const [y, m] = istDate(at).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  const fy = `${String(start).slice(2)}${String(start + 1).slice(2)}`;
  const seq = await nextSeq(`inv:${outlet._id}:${fy}`, session);
  order.invoiceNo = `${outlet.code}/${fy}/${String(seq).padStart(5, '0')}`;
}

export async function cashMove(outletId, { kind, amount, ref, by }, session) {
  if (!amount) return;
  const reg = await Register.findOne({ outletId, open: true }).session(session);
  await CashMove.create([{ outletId, registerId: reg?._id, kind, amount, ref, by }], { session });
}

/**
 * Items can change after a discount is given, so this runs again before billing.
 * A manager approves an amount of money, not whatever is added to the order later.
 */
export function checkDiscount(order, outlet, user = null) {
  if (!order.discount?.value || order.discount.code || order.discount.approvedOff === undefined) return;
  recalc(order);
  const off = order.totals.discount - order.totals.itemOff;
  if (user && isManager(user)) order.discount.approvedOff = off;
  if (off <= order.discount.approvedOff) return;
  // Item discounts were approved by a manager, so they do not count against the cashier's limit.
  const base = order.totals.subtotal - order.totals.itemOff;
  const pct = base ? (off / base) * 100 : 0;
  // A split shares the discount in whole paise, so one paisa over the limit is only rounding.
  if (pct > outlet.maxCashierDiscount + 0.01 && off - (base * outlet.maxCashierDiscount) / 100 > 1) fail(403, order.discount.approvedOff ? 'The order changed after the discount was approved. Ask a manager to approve it again.' : `Discounts above ${outlet.maxCashierDiscount}% need a manager`);
}

/** Fixes the total and gives the invoice number. The order can still be reopened by a manager. */
export async function billOrder(order, outlet, by, session, user = null) {
  if (order.needsAccept) fail(409, 'Accept or reject the new items first');
  if (!order.lines.some((l) => l.status !== 'void')) fail(400, 'Nothing to bill');
  checkDiscount(order, outlet, user);
  await fireKot(order, by, session);
  await giveInvoice(order, outlet, session);
  order.status = 'billed';
  order.billedAt = new Date();
}

export async function settle(order, outlet, payments, by, session, at = new Date(), tip = null) {
  if (order.needsAccept) fail(409, 'Accept or reject the new items first');
  if (!order.lines.some((l) => l.status !== 'void')) fail(400, 'Nothing to bill');
  checkDiscount(order, outlet);
  await fireKot(order, by, session);
  recalc(order);
  const sum = payments.reduce((a, p) => a + p.amount, 0);
  if (sum !== order.totals.total) {
    fail(409, `Payments add up to ₹${(sum / 100).toFixed(2)} but the bill is ₹${(order.totals.total / 100).toFixed(2)}`);
  }
  await giveInvoice(order, outlet, session, at);
  order.payments = payments.filter((p) => p.amount > 0).map((p) => ({ ...p, at, by }));
  order.status = 'paid';
  order.paidAt = at;
  order.billedAt ||= at;

  const total = (mode) => payments.filter((p) => p.mode === mode).reduce((a, p) => a + p.amount, 0);
  const due = total('due');
  if (due && !order.customerId) fail(400, 'Add the customer’s phone number to put this on credit');
  await cashMove(outlet._id, { kind: 'sale', amount: total('cash'), ref: order.invoiceNo, by }, session);
  // A tip belongs to the staff. It is never part of the bill, but cash tips do sit in the drawer.
  if (tip?.amount) {
    order.tips.push({ ...tip, at, by });
    if (tip.mode === 'cash') await cashMove(outlet._id, { kind: 'tip', amount: tip.amount, ref: order.invoiceNo, by }, session);
  }

  if (order.discount?.couponId && order.totals.discount > order.totals.itemOff) {
    const c = await Coupon.findOneAndUpdate(
      { _id: order.discount.couponId, $or: [{ usageLimit: 0 }, { $expr: { $lt: ['$used', '$usageLimit'] } }] },
      { $inc: { used: 1 } }, { session },
    );
    if (!c) fail(409, 'This coupon has reached its limit. Remove it to continue.');
  }
  const c = order.customerId && (await Customer.findById(order.customerId).session(session));
  if (!c && (due || order.totals.redeemed)) fail(409, 'This customer was deleted. Add the customer again.');
  if (c) {
    const spentPoints = Math.ceil(order.totals.redeemed / (order.pointValue || 1));
    if (c.points < spentPoints) fail(409, `${c.name || 'The customer'} only has ${c.points} points`);
    order.earnedPoints = Math.floor((order.totals.total / 10000) * outlet.pointsPer100);
    c.points += order.earnedPoints - spentPoints;
    c.due += due;
    c.visits += 1;
    c.spent += order.totals.total;
    c.lastVisit = at;
    await c.save({ session });
  }
}

export async function voidLine(order, lineId, qty, reason, user, session) {
  const l = order.lines.id(lineId);
  if (!l || l.status === 'void') fail(404, 'Item not found on this order');
  if (!['new', 'requested'].includes(l.status) && !isManager(user)) {
    fail(403, 'A manager must remove items already sent to the kitchen');
  }
  const n = Math.min(qty || l.qty, l.qty);
  const part = { ...l.toObject(), qty: n };
  // Untouched food goes back to stock. Anything already being cooked stays consumed.
  if (l.status === 'queued') await moveForLines(order, [part], 1, user.name, session);
  if (l.status === 'new' && n === l.qty) {
    order.lines.pull(l._id);
    return;
  }
  if (n < l.qty) {
    l.qty -= n;
    if (l.status === 'new') return;
    delete part._id;
    order.lines.push({ ...part, status: 'void', voidReason: reason, voidBy: user.name, voidedAt: new Date() });
  } else {
    l.status = 'void';
    l.voidReason = reason;
    l.voidBy = user.name;
    l.voidedAt = new Date();
  }
}

/** Discount one item, or give it free. With a smaller qty only that many are changed. */
export function discountLine(order, lineId, { kind, value, qty, reason }, user) {
  const l = order.lines.id(lineId);
  if (!l || l.status === 'void') fail(404, 'Item not found on this order');
  if (l.status === 'requested') fail(409, 'Accept or reject the new items first');
  if (kind === 'flat' && value > l.unitPrice) fail(400, 'The discount is more than the item costs');
  if (qty > l.qty) fail(400, `There are only ${l.qty} on this order`);
  let target = l;
  if (qty && qty < l.qty) {
    const { _id, ...rest } = l.toObject();
    l.qty -= qty;
    target = order.lines[order.lines.push({ ...rest, qty }) - 1];
  }
  target.off = kind === 'none' ? undefined : { kind, value, reason, by: user.name };
  return target;
}

/** Close an order without selling it: staff meals and guests of the house. Stock is still used. */
export async function closeFree(order, { kind, reason }, user, session) {
  if (order.needsAccept) fail(409, 'Accept or reject the new items first');
  if (!order.lines.some((l) => l.status !== 'void')) fail(400, 'Nothing on this order');
  await fireKot(order, user.name, session);
  order.noCharge = { kind, reason, by: user.name, at: new Date() };
  order.status = 'nocharge';
}

export async function cancelOrder(order, reason, user, session) {
  if (order.lines.some((l) => [...COOKING, 'served'].includes(l.status)) && !isManager(user)) {
    fail(403, 'A manager must cancel orders already sent to the kitchen');
  }
  const back = order.lines.filter((l) => l.status === 'queued');
  if (back.length) await moveForLines(order, back, 1, user.name, session);
  for (const l of order.lines) {
    if (l.status === 'void') continue;
    l.status = 'void';
    l.voidReason = reason;
    l.voidBy = user.name;
    l.voidedAt = new Date();
  }
  order.status = 'cancelled';
  order.needsAccept = false;
  order.cancelReason = reason;
}

export async function acceptOrder(order, outlet, by, session) {
  if (!order.needsAccept) fail(409, 'Nothing is waiting on this order');
  // Only what the guest asked for goes to the kitchen. Dishes staff are holding stay on hold.
  const asked = order.lines.filter((l) => l.status === 'requested');
  order.needsAccept = false;
  for (const g of order.guestLinks.filter((x) => asked.some((l) => l.via === x.token))) {
    g.trusted = true;
    if (g.customer?.phone && !order.customerId) {
      const { name, phone, address } = g.customer;
      order.customer = { name, phone, address };
      order.customerId = (await findCustomer(outlet._id, order.customer, session, false))._id;
    }
    g.customer = undefined;
  }
  await fireKot(order, by, session, asked);
  if (order.prepaid) {
    recalc(order);
    await settle(order, outlet, [{ mode: 'online', amount: order.totals.total, ref: order.externalId }], by, session);
  }
}

/** Orders from guests (table QR, web page) and delivery platforms. They wait for staff to accept. */
export async function guestOrder(outlet, data) {
  const { type, channel, tableId, choices, customer, externalId, prepaid, key, link: known, updates } = data;
  // A phone that lost the reply sends the same key again, and gets the order it already placed.
  const same = (session) => key && Order.findOne({ outletId: outlet._id, guestKeys: key }).session(session);
  const linkOf = (o) => o.guestLinks.find((g) => g.keys.includes(key))?.token || o.trackToken;
  const before = await same();
  if (before) return { order: before, track: linkOf(before) };
  const place = () => tx(async (session) => {
    // Two copies of one request can arrive together. The one that had to wait finds the other's dishes here.
    const twin = await same(session);
    if (twin) {
      track = linkOf(twin);
      repeat = true;
      return twin;
    }
    const lines = await buildLines(outlet, choices, {
      type, channel, status: 'requested', publicOnly: !AGGREGATORS.includes(channel),
    }, session);
    let o = null;
    if (tableId) {
      await Table.updateOne({ _id: tableId }, { touchedAt: new Date() }, { session });
      o = await Order.findOne({ outletId: outlet._id, tableId, status: { $in: ACTIVE } }).session(session);
      if (o?.status === 'billed') fail(409, 'The bill for this table is ready. Please ask the staff to add more items.');
    }
    const joined = Boolean(o);
    if (o) o.lines.push(...lines);
    else o = await newOrder(outlet, { type, channel, tableId, customer, externalId, prepaid, lines, updates }, session);
    if (key) o.guestKeys = [...(o.guestKeys || []), key];
    if (channel === 'qr') {
      // Anyone with a photo of the table code can order, so a new phone gets a link that shows only its own items.
      let link = o.guestLinks.find((g) => g.token === known);
      if (!link) link = o.guestLinks[o.guestLinks.push({ token: token(), keys: [], trusted: false }) - 1];
      if (key) link.keys.push(key);
      // Someone else's open bill gets these details only when staff accept the items.
      if (joined && customer?.phone && !o.customerId) link.customer = customer;
      o.lines.slice(-lines.length).forEach((l) => { l.via = link.token; });
      track = link.token;
    } else track = o.trackToken;
    o.needsAccept = true;
    if (o.lines.length > 200) fail(400, 'This order has too many items');
    recalc(o);
    await o.save({ session });
    return o;
  });
  let order;
  let track;
  let repeat = false;
  try {
    order = await place();
  } catch (e) {
    if (!isDuplicate(e, 'guestKeys')) throw e;
    const placed = await same();
    return { order: placed, track: linkOf(placed) };
  }
  if (repeat) return { order, track };
  publish(outlet._id, 'incoming', { id: String(order._id), channel, label: order.tableName || `#${order.number}` });
  return { order, track };
}

export const logIn = (session, outletId, user, action, detail) =>
  AuditLog.create([{ outletId, by: user.name, action, detail }], { session });
export const outletBySlug = (slug) => Outlet.findOne({ slug });

/** Item ids by number sold over the last 30 days, best seller first. */
export async function bestSellers(outletId) {
  const rows = await sql(`
    SELECT l->>'itemId' AS "_id" FROM "orders" o CROSS JOIN LATERAL jsonb_array_elements(o."lines") AS l
    WHERE o."outletId" = $1 AND o."status" = ANY($2::text[]) AND o."createdAt" >= $3::timestamptz AND COALESCE(l->>'status', '') NOT IN ('void', 'requested') AND l->>'itemId' IS NOT NULL
    GROUP BY 1 ORDER BY COALESCE(sum((l->>'qty')::float8), 0) DESC, 1 NULLS FIRST LIMIT 24`,
  [outletId, [...ACTIVE, 'paid', 'refunded'], new Date(Date.now() - 30 * 86400000)]);
  return rows.map((x) => x._id);
}
