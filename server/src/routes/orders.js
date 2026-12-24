import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { allocate, lineOff } from '../../../shared/billing.js';
import { isDuplicate } from '../db.js';
import { allow, dayEnd, dayStart, fail, idParam, isManager, istDate, parse, publish, tx, zDate, zId, zMoney, zName, zOptId, zPhone, zText } from '../lib.js';
import { Coupon, Customer, Order, Table } from '../models.js';
import { comboStatus } from '../services/combos.js';
import { refundPayment } from '../services/razorpay.js';
import { acceptOrder, ACTIVE, bestSellers, billOrder, buildLines, cancelOrder, cashMove, checkDiscount, closeFree, discountLine, findCustomer, fireKot, logIn, newOrder, orderChanged, recalc, settle, voidLine, withOrder } from '../services/orders.js';

const r = Router();
const till = allow('manager', 'cashier');
const floor = allow('manager', 'cashier', 'captain');
const manager = allow('manager');

export const zChoice = z.object({
  itemId: zId, variant: zText(60).optional(), addons: z.array(zId).max(30).optional(), qty: z.number().int().min(1).max(999), note: zText(200).optional(),
});
export const zCustomer = z.object({ name: zText().optional(), phone: zPhone, address: zText(300).optional() });
const zPayments = z.array(z.object({ mode: z.enum(['cash', 'card', 'upi', 'due', 'online']), amount: zMoney, ref: zText(80).optional() })).min(1).max(50);
const zTip = z.object({ mode: z.enum(['cash', 'card', 'upi', 'online']), amount: zMoney });
const zReason = z.object({ reason: zName });

r.get('/orders', floor, async (req, res) => {
  const q = parse(z.object({ scope: z.enum(['active', 'history']).default('active'), date: zDate.optional(), phone: zText(20).optional() }), req.query);
  const filter = { outletId: req.outletId };
  if (q.scope === 'active') {
    filter.$or = [
      { status: { $in: ACTIVE } },
      { status: { $in: ['paid', 'nocharge'] }, type: { $ne: 'dinein' }, stage: { $ne: 'delivered' }, createdAt: { $gte: new Date(Date.now() - 86400000) } },
    ];
  } else {
    const date = q.date || istDate();
    filter.createdAt = { $gte: dayStart(date), $lt: dayEnd(date) };
  }
  res.json(await Order.find(filter).sort({ createdAt: -1 }).limit(1000).lean());
});

r.get('/favourites', floor, async (req, res) => res.json(await bestSellers(req.outletId)));

const zNew = z.object({
  type: z.enum(['dinein', 'pickup', 'delivery']), tableId: zOptId, covers: z.number().int().min(1).max(200).default(1),
  customer: zCustomer.nullish(), lines: z.array(zChoice).min(1).max(100), clientId: z.string().uuid(),
  fire: z.boolean().default(true), payments: zPayments.optional(), tip: zTip.optional(), placedAt: z.iso.datetime().optional(),
  paperTicket: z.boolean().default(false),
});
const sentAs = (b) => createHash('sha256').update(JSON.stringify([b.fire, !!b.payments, b.lines.map((l) => [l.itemId, l.variant || '', [...(l.addons || [])].sort(), l.note || '', l.qty])])).digest('base64');
/** The same send again is harmless. A changed one must not be taken for the first, or its new dishes would be lost. */
const sameSend = (before, b) => {
  if (before && before !== sentAs(b)) fail(412, 'Part of this order had already reached the server. Open it to check what is on it.');
};
r.post('/orders', floor, async (req, res) => {
  const b = parse(zNew, req.body);
  if (b.payments && !['owner', 'manager', 'cashier'].includes(req.user.role)) fail(403, 'Your role cannot take payments');
  if (b.tip && !b.payments) fail(400, 'A tip can only be added when the bill is paid');
  if (b.type === 'dinein' && !b.tableId) fail(400, 'Choose a table');
  if (b.type === 'delivery' && b.customer && !b.customer.address) {
    const known = await Customer.findOne({ outletId: req.outletId, phone: b.customer.phone.replace(/\s/g, '') }, 'address').lean();
    b.customer.address = known?.address;
  }
  if (b.type === 'delivery' && !b.customer?.address) fail(400, 'Add a delivery address');
  // The till retries after a dropped connection, so the same clientId must never bill twice.
  const existing = await Order.findOne({ outletId: req.outletId, clientId: b.clientId });
  if (existing) {
    sameSend(existing.sentAs, b);
    return res.json(existing);
  }
  const now = Date.now();
  const placed = b.placedAt ? new Date(b.placedAt) : new Date();
  if (placed > now + 300000 || placed < now - 7 * 86400000) fail(400, 'The time on this order is not valid. Check the clock on the till.');
  // Only a finished sale kept on a till can have its ticket on paper. An open order would hide its later tickets too.
  if (b.paperTicket && !(b.payments && b.placedAt)) fail(400, 'Only a paid offline sale can have a paper ticket');
  const late = b.payments && now - placed > 120000;
  let order;
  try {
    order = await tx(async (session) => {
      if (b.tableId && (await Order.exists({ outletId: req.outletId, tableId: b.tableId, status: { $in: ACTIVE } }).session(session))) {
        fail(409, 'This table already has an open order');
      }
      const lines = await buildLines(req.outlet, b.lines, { type: b.type, channel: 'pos', alreadySold: !!(b.placedAt && b.payments) }, session);
      const o = await newOrder(req.outlet, {
        type: b.type, channel: 'pos', tableId: b.type === 'dinein' ? b.tableId : null, covers: b.covers, customer: b.customer || undefined,
        clientId: b.clientId, lines, createdBy: req.user._id, staffName: req.user.name, placedAt: placed, createdAt: placed,
        sentAs: sentAs(b), offline: b.paperTicket ? 'paper' : late ? 'check' : undefined,
      }, session);
      if (b.fire) await fireKot(o, req.user.name, session);
      if (b.payments) await settle(o, req.outlet, b.payments, req.user.name, session, placed, b.tip);
      await o.save({ session });
      return o;
    });
  } catch (e) {
    if (!isDuplicate(e, 'clientId')) throw e;
    order = await Order.findOne({ outletId: req.outletId, clientId: b.clientId });
    sameSend(order.sentAs, b);
  }
  orderChanged(req.outlet, order);
  return res.status(201).json(order);
});

/** A sale made offline that the server refused. Money was taken, so dropping it needs a manager and leaves a record. */
r.post('/orders/discarded', manager, async (req, res) => {
  const b = parse(z.object({ clientId: z.string().uuid(), total: zMoney, placedAt: z.iso.datetime(), error: zText(300).optional() }), req.body);
  await logIn(undefined, req.outletId, req.user, 'Offline sale discarded', `${(b.total / 100).toFixed(2)} from ${b.placedAt}, ref ${b.clientId.slice(0, 8).toUpperCase()} (${b.error || 'no reason'})`);
  res.json({ ok: true });
});
r.get('/orders/:id', floor, async (req, res) => {
  const o = await Order.findOne({ _id: idParam(req), outletId: req.outletId }).lean();
  if (!o) fail(404, 'Order not found');
  res.json(o);
});

r.patch('/orders/:id', floor, async (req, res) => {
  const b = parse(z.object({
    customer: zCustomer.optional(), covers: z.number().int().min(1).max(200).optional(),
    discount: z.object({ kind: z.enum(['percent', 'flat']), value: z.number().min(0).max(1e9), reason: zText().optional() }).nullable().optional(),
    couponCode: zText(30).optional(), redeemPoints: z.number().int().min(0).optional(),
    packaging: zMoney.optional(), delivery: zMoney.optional(), waiveService: z.boolean().optional(),
  }), req.body);
  const money = ['discount', 'couponCode', 'redeemPoints', 'packaging', 'delivery', 'waiveService'].some((k) => b[k] !== undefined);
  if (money && req.user.role === 'captain') fail(403, 'Ask a cashier to change the bill');
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    if (b.covers) o.covers = b.covers;
    if (b.customer) {
      const c = await findCustomer(req.outletId, b.customer, s);
      if (String(c._id) !== String(o.customerId)) o.redeemPoints = 0;
      o.customerId = c._id;
      o.customer = { name: c.name, phone: c.phone, address: b.customer.address || c.address };
    }
    const fees = [o.packaging, o.delivery, o.servicePct];
    if (b.packaging !== undefined) o.packaging = b.packaging;
    if (b.delivery !== undefined) o.delivery = b.delivery;
    if (b.waiveService !== undefined) o.servicePct = b.waiveService || o.type !== 'dinein' ? 0 : req.outlet.servicePct;
    if (fees.join() !== [o.packaging, o.delivery, o.servicePct].join()) {
      await logIn(s, req.outletId, req.user, 'Charges changed', `Order ${o.number}: packing ${(o.packaging / 100).toFixed(2)}, delivery ${(o.delivery / 100).toFixed(2)}, service ${o.servicePct}%`);
    }
    if (b.discount !== undefined) {
      if (b.discount?.kind === 'percent' && b.discount.value > 100) fail(400, 'A discount cannot be more than 100%');
      if (b.discount?.kind === 'flat' && !Number.isInteger(b.discount.value)) fail(400, 'Invalid discount');
      o.discount = b.discount?.value ? { ...b.discount, by: req.user.name, approvedOff: 0 } : undefined;
      recalc(o);
      checkDiscount(o, req.outlet, req.user);
      const given = o.totals.discount - o.totals.itemOff;
      if (b.discount?.value) await logIn(s, req.outletId, req.user, 'Discount given', `Order ${o.number}: ${(given / 100).toFixed(2)} (${b.discount.reason || 'no reason'})`);
    }
    if (b.couponCode) {
      const c = await Coupon.findOne({ outletId: req.outletId, code: b.couponCode.toUpperCase(), active: true }).session(s);
      const today = istDate();
      if (!c || (c.validFrom && today < c.validFrom) || (c.validTo && today > c.validTo)) fail(400, 'This coupon is not valid today');
      if (c.usageLimit && c.used >= c.usageLimit) fail(400, 'This coupon has reached its limit');
      recalc(o);
      if (o.totals.subtotal - o.totals.itemOff < c.minOrder) fail(400, `This coupon needs an order of ₹${c.minOrder / 100} or more`);
      o.discount = { kind: c.kind, value: c.value, couponId: c._id, code: c.code, minOrder: c.minOrder, maxOff: c.maxOff };
    }
    if (b.redeemPoints !== undefined) {
      const c = o.customerId && (await Customer.findById(o.customerId).session(s));
      if (b.redeemPoints && (!c || c.points < b.redeemPoints)) fail(400, c ? `Only ${c.points} points available` : 'Add the customer first');
      o.redeemPoints = b.redeemPoints;
    }
  }));
});

r.post('/orders/:id/lines', floor, async (req, res) => {
  const b = parse(z.object({ lines: z.array(zChoice).min(1).max(100), fire: z.boolean().default(true), key: z.string().uuid().optional() }), req.body);
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    const before = b.key && o.rounds?.find((x) => x.key === b.key);
    if (before) return sameSend(before.sentAs, b);
    if (b.key) o.rounds = [...(o.rounds || []), { key: b.key, sentAs: sentAs(b) }];
    o.lines.push(...(await buildLines(req.outlet, b.lines, { type: o.type, channel: o.channel }, s)));
    if (b.fire) await fireKot(o, req.user.name, s);
    return undefined;
  }));
});
r.post('/orders/:id/fire', floor, async (req, res) => {
  res.json(await withOrder(req.outlet, idParam(req), (o, s) => fireKot(o, req.user.name, s)));
});
r.post('/orders/:id/lines/:lineId/void', floor, async (req, res) => {
  const b = parse(zReason.extend({ qty: z.number().int().min(1).optional() }), req.body);
  const lineId = idParam(req, 'lineId');
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    const name = o.lines.id(lineId)?.name;
    await voidLine(o, lineId, b.qty, b.reason, req.user, s);
    if (!o.lines.length && !o.invoiceNo) {
      // Nothing was ever sent, so free the table instead of leaving an empty order on it.
      o.status = 'cancelled';
      o.cancelReason = b.reason;
    }
    await logIn(s, req.outletId, req.user, 'Item removed', `Order ${o.number}: ${name} (${b.reason})`);
  }));
});

const zLineOff = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('percent'), value: z.number().positive().max(100), reason: zName }),
  z.object({ kind: z.literal('flat'), value: zMoney.min(1), reason: zName }),
  z.object({ kind: z.literal('free'), reason: zName }),
  z.object({ kind: z.literal('none') }),
]);
const LINE_AUDIT = { percent: 'Item discount', flat: 'Item discount', free: 'Complimentary item', none: 'Item discount removed' };
r.post('/orders/:id/lines/:lineId/discount', manager, async (req, res) => {
  const b = { ...parse(zLineOff, req.body), ...parse(z.object({ qty: z.number().int().min(1).optional() }), req.body) };
  const lineId = idParam(req, 'lineId');
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    const l = discountLine(o, lineId, b, req.user);
    const detail = b.kind === 'none' ? '' : ` ${(lineOff(l) / 100).toFixed(2)} (${b.reason})`;
    await logIn(s, req.outletId, req.user, LINE_AUDIT[b.kind], `Order ${o.number}: ${l.qty} × ${l.name}${detail}`);
  }));
});
r.post('/orders/:id/no-charge', manager, async (req, res) => {
  const b = parse(zReason.extend({ kind: z.enum(['staff', 'guest']) }), req.body);
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    await closeFree(o, b, req.user, s);
    recalc(o);
    await logIn(s, req.outletId, req.user, 'No charge', `Order ${o.number}: ${b.kind === 'staff' ? 'staff meal' : 'guest'} worth ${(o.totals.waived / 100).toFixed(2)} (${b.reason})`);
  }, ACTIVE));
});

r.post('/orders/:id/bill', till, async (req, res) => {
  res.json(await withOrder(req.outlet, idParam(req), (o, s) => billOrder(o, req.outlet, req.user.name, s, req.user)));
});
/** A second copy of a paid or printed bill can be handed to another table, so every one is recorded. */
r.post('/orders/:id/reprint', till, async (req, res) => {
  const o = await Order.findOne({ _id: idParam(req), outletId: req.outletId, status: { $in: ['billed', 'paid', 'refunded', 'nocharge'] } }).lean();
  if (!o) fail(409, 'This order has no bill to print');
  await logIn(undefined, req.outletId, req.user, 'Bill printed again', o.invoiceNo || `Order ${o.number}`);
  res.json(o);
});
/** Says whether this kitchen ticket was printed before, so a repeat can be marked and not cooked twice. */
r.post('/orders/:id/kot-print', floor, async (req, res) => {
  const { kotNo } = parse(z.object({ kotNo: z.number().int().min(1) }), req.body);
  const o = await Order.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, 'lines.kotNo': kotNo }, { $addToSet: { kotPrints: kotNo } }).lean();
  if (!o) fail(404, 'Kitchen ticket not found');
  res.json({ again: !!o.kotPrints?.includes(kotNo) });
});
r.post('/orders/:id/reopen', manager, async (req, res) => {
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    o.status = 'open';
    await logIn(s, req.outletId, req.user, 'Bill reopened', o.invoiceNo);
  }, ['billed']));
});
r.post('/orders/:id/settle', till, async (req, res) => {
  const { payments, tip } = parse(z.object({ payments: zPayments, tip: zTip.optional() }), req.body);
  res.json(await withOrder(req.outlet, idParam(req), (o, s) => {
    checkDiscount(o, req.outlet, req.user);
    return settle(o, req.outlet, payments, req.user.name, s, new Date(), tip);
  }, ACTIVE));
});
r.post('/orders/:id/cancel', floor, async (req, res) => {
  const { reason } = parse(zReason, req.body);
  let cooking = false;
  const done = await withOrder(req.outlet, idParam(req), async (o, s) => {
    if (o.status === 'billed' && !isManager(req.user)) fail(403, 'A manager must cancel a printed bill');
    cooking = o.lines.some((l) => ['queued', 'preparing'].includes(l.status));
    await cancelOrder(o, reason, req.user, s);
    await logIn(s, req.outletId, req.user, 'Order cancelled', `Order ${o.number} (${reason})`);
  }, ACTIVE);
  if (cooking) publish(req.outletId, 'stopped', { label: done.tableName || `#${done.number}` });
  res.json(done);
});
r.post('/orders/:id/refund', manager, async (req, res) => {
  const b = parse(z.object({ amount: zMoney.min(1), mode: z.enum(['cash', 'card', 'upi', 'online', 'gateway']), reason: zName }), req.body);
  const back = b.mode === 'gateway';
  if (back) b.mode = 'online';
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    const credit = o.payments.filter((p) => p.mode === 'due').reduce((a, p) => a + p.amount, 0);
    const done = o.refunds.reduce((a, x) => a + x.amount, 0) + b.amount;
    if (done > o.totals.total - credit) fail(400, 'That is more than the customer paid');
    if (o.refunds.some((x) => x.amount === b.amount && x.mode === b.mode && x.reason === b.reason && Date.now() - x.at < 60000)) fail(409, 'This refund was just recorded. Wait a minute if you need to give the same amount again.');
    const customer = o.customerId && (await Customer.findById(o.customerId).session(s));
    if (customer) {
      const earned = (paidBack) => Math.floor((o.earnedPoints * (o.totals.total - paidBack)) / o.totals.total);
      customer.points = Math.max(0, customer.points - (earned(done - b.amount) - earned(done)));
      customer.spent = Math.max(0, customer.spent - b.amount);
      await customer.save({ session: s });
    }
    let ref;
    if (back) {
      const paid = o.payments.find((p) => p.gateway);
      if (!paid) fail(409, 'This bill was not paid online');
      // Sent before saving, with a key made from what was refunded so far. If saving fails, trying again repeats the same refund.
      ref = await refundPayment(paid.ref, b.amount, `${o._id}-${done - b.amount}-${b.amount}`);
    }
    o.refunds.push({ ...b, ref, at: new Date(), by: req.user.name });
    if (done === o.totals.total) o.status = 'refunded';
    if (b.mode === 'cash') await cashMove(req.outletId, { kind: 'refund', amount: -b.amount, ref: o.invoiceNo, by: req.user.name }, s);
    await logIn(s, req.outletId, req.user, 'Refund', `${o.invoiceNo}: ${(b.amount / 100).toFixed(2)} (${b.reason})`);
  }, ['paid']));
});

r.post('/orders/:id/move', floor, async (req, res) => {
  const { tableId } = parse(z.object({ tableId: zId }), req.body);
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    if (o.type !== 'dinein') fail(400, 'Only table orders can move');
    const t = await Table.findOneAndUpdate({ _id: tableId, outletId: req.outletId }, { touchedAt: new Date() }, { session: s });
    if (!t) fail(404, 'Table not found');
    if (await Order.exists({ outletId: req.outletId, tableId, status: { $in: ACTIVE } }).session(s)) fail(409, 'That table is occupied. Merge the orders instead.');
    o.tableId = t._id;
    o.tableName = t.name;
  }, ACTIVE));
});
r.post('/orders/:id/merge', floor, async (req, res) => {
  const { fromId } = parse(z.object({ fromId: zId }), req.body);
  if (fromId === idParam(req)) fail(400, 'Choose a different order');
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    const from = await Order.findOne({ _id: fromId, outletId: req.outletId, status: 'open' }).session(s);
    if (!from) fail(409, 'Only open orders can be merged');
    if (from.needsAccept || o.needsAccept) fail(409, 'Accept or reject new items first');
    if (from.invoiceNo) fail(409, 'That order already has an invoice number');
    o.lines.push(...from.lines.map((l) => l.toObject()));
    o.guestLinks.push(...from.guestLinks.map((g) => g.toObject()));
    from.guestLinks = [];
    o.covers += from.covers;
    from.lines = [];
    from.status = 'cancelled';
    from.cancelReason = `Merged into order ${o.number}`;
    recalc(from);
    await from.save({ session: s });
    await logIn(s, req.outletId, req.user, 'Orders merged', `${from.number} into ${o.number}`);
  }));
});
r.post('/orders/:id/split', till, async (req, res) => {
  const b = parse(z.object({ lines: z.array(z.object({ lineId: zId, qty: z.number().int().min(1) })).min(1) }), req.body);
  let created;
  const order = await withOrder(req.outlet, idParam(req), async (o, s) => {
    const moved = [];
    recalc(o);
    const off = o.totals.discount - o.totals.itemOff;
    for (const { lineId, qty } of b.lines) {
      const l = o.lines.id(lineId);
      if (!l || ['void', 'requested'].includes(l.status) || qty > l.qty) fail(400, 'Check the quantities to split');
      const { _id, ...rest } = l.toObject();
      moved.push({ ...rest, qty });
      if (qty === l.qty) o.lines.pull(_id);
      else l.qty -= qty;
    }
    if (!o.lines.some((l) => l.status !== 'void')) fail(400, 'Leave at least one item on the first bill');
    created = await newOrder(req.outlet, {
      type: o.type, channel: o.channel, tableId: o.tableId, covers: 1, lines: moved, packaging: 0, delivery: 0, servicePct: o.servicePct, stage: o.stage,
      createdBy: req.user._id, staffName: o.staffName,
    }, s);
    created.customerId = o.customerId;
    created.customer = o.customer;
    if (off > 0) {
      // Share the discount by value, so the two bills add up to what one bill would have been.
      const worth = (x) => x.lines.filter((l) => l.status !== 'void').reduce((a, l) => a + l.unitPrice * l.qty - lineOff(l), 0);
      const share = (n) => allocate(n, [worth(o), worth(created)]);
      const [stay, go] = share(off);
      const { code, reason, by, kind, value, approvedOff, minOrder } = o.discount;
      // Splitting approves nothing. Each bill keeps its part of what a manager approved, or of the coupon's own limits.
      const least = share(minOrder || 0);
      const approved = share(Math.min(approvedOff || 0, off));
      const part = (amount, i) => {
        if (approvedOff !== undefined) return { kind: 'flat', value: amount, approvedOff: approved[i] };
        return kind === 'percent' && amount ? { kind, value, minOrder: least[i], maxOff: amount } : { kind: 'flat', value: amount, minOrder: least[i], maxOff: 0 };
      };
      o.discount = { ...o.discount.toObject(), ...part(stay, 0) };
      created.discount = go ? { ...part(go, 1), reason: reason || (code && `Coupon ${code}`), by } : undefined;
    }
    recalc(created);
    await created.save({ session: s });
  });
  res.json({ order, created });
});

r.post('/orders/:id/accept', floor, async (req, res) => {
  res.json(await withOrder(req.outlet, idParam(req), (o, s) => acceptOrder(o, req.outlet, req.user.name, s)));
});
r.post('/orders/:id/reject', floor, async (req, res) => {
  const { reason } = parse(zReason, req.body);
  res.json(await withOrder(req.outlet, idParam(req), async (o, s) => {
    if (!o.needsAccept) fail(409, 'Nothing is waiting on this order');
    if (o.lines.every((l) => ['requested', 'void'].includes(l.status))) await cancelOrder(o, reason, req.user, s);
    else {
      o.lines.filter((l) => l.status === 'requested').forEach((l) => Object.assign(l, { status: 'void', voidReason: reason, voidBy: req.user.name, voidedAt: new Date() }));
      o.guestLinks.forEach((g) => { g.customer = undefined; });
      o.needsAccept = false;
    }
  }));
});
r.post('/orders/:id/stage', floor, async (req, res) => {
  const b = parse(z.object({ stage: z.enum(['preparing', 'ready', 'dispatched', 'delivered']), rider: zText().optional() }), req.body);
  res.json(await withOrder(req.outlet, idParam(req), (o) => {
    if (o.needsAccept) fail(409, 'Accept the order first');
    o.stage = b.stage;
    if (b.rider !== undefined) o.rider = b.rider;
  }, [...ACTIVE, 'paid', 'nocharge']));
});

/* ---- kitchen display ---- */
const COOKING = ['queued', 'preparing', 'ready'];
r.get('/kitchen', allow('manager', 'kitchen', 'captain', 'cashier'), async (req, res) => {
  const orders = await Order.find(
    { outletId: req.outletId, 'lines.status': { $in: COOKING }, status: { $in: [...ACTIVE, 'paid', 'nocharge'] }, createdAt: { $gte: new Date(Date.now() - 2 * 86400000) } },
    'number type channel tableName lines offline clientId createdAt',
  ).lean();
  const tickets = new Map();
  for (const o of orders) {
    for (const l of o.lines.filter((x) => COOKING.includes(x.status))) {
      // Each dish in a combo goes to its own station. Its id is the line and its place in the combo.
      const dishes = l.parts?.length
        ? l.parts.map((p, i) => ({ ...p, _id: `${l._id}:${i}`, qty: p.qty * l.qty, combo: l.name })).filter((p) => COOKING.includes(p.status))
        : [{ _id: l._id, name: l.name, variant: l.variant, qty: l.qty, status: l.status, station: l.station }];
      for (const { _id, name, variant, qty, status, station, combo } of dishes) {
        const key = `${o._id}:${l.kotNo}:${station}`;
        if (!tickets.has(key)) {
          tickets.set(key, { key, orderId: o._id, number: o.number, type: o.type, channel: o.channel, tableName: o.tableName, kotNo: l.kotNo, station, sentAt: l.sentAt, lines: [], ...(o.offline ? { offline: { how: o.offline, at: o.createdAt, ref: o.clientId?.slice(0, 8).toUpperCase() } } : {}) });
        }
        tickets.get(key).lines.push({ _id, name, variant, addons: l.addons, qty, note: l.note, status, combo });
      }
    }
  }
  res.json([...tickets.values()].sort((a, b) => a.sentAt - b.sentAt));
});
const zDish = z.string().regex(/^[a-f\d]{24}(:\d{1,2})?$/i, 'Invalid id').toLowerCase();
r.post('/kitchen/:id', allow('manager', 'kitchen', 'captain'), async (req, res) => {
  const b = parse(z.object({ lineIds: z.array(zDish).min(1), status: z.enum(['preparing', 'ready', 'served']) }), req.body);
  let done;
  const o = await withOrder(req.outlet, idParam(req), (order) => {
    done = [];
    for (const dish of b.lineIds) {
      const [id, at] = dish.split(':');
      const l = order.lines.id(id);
      if (!l || !COOKING.includes(l.status)) continue;
      const part = l.parts?.[at];
      if (part) {
        if (!COOKING.includes(part.status)) continue;
        part.status = b.status;
      } else l.parts?.forEach((p) => { p.status = b.status; });
      l.status = l.parts?.length ? comboStatus(l.parts) : b.status;
      done.push(part ? `${part.qty * l.qty} × ${part.name}` : `${l.qty} × ${l.name}`);
      if (b.status === 'ready' && l.status === 'ready') l.readyAt = new Date();
    }
    const waiting = order.lines.some((l) => ['new', 'requested', 'queued', 'preparing'].includes(l.status));
    if (!waiting && order.stage === 'preparing') order.stage = 'ready';
  }, [...ACTIVE, 'paid', 'nocharge']);
  if (b.status === 'ready') publish(req.outletId, 'ready', { label: o.tableName || `#${o.number}`, what: done.join(', ') });
  res.json({ ok: true });
});

export default r;
