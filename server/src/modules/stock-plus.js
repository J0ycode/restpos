import { Router } from 'express';
import { z } from 'zod';
import { model, Schema, sql } from '../db.js';
import { allow, audit, dayEnd, dayStart, fail, idParam, isManager, istDate, nextSeq, parse, publish, tx, zDate, zId, zMoney, zText, zPast } from '../lib.js';
import { Item, Material, Purchase, Supplier } from '../models.js';
import { recipeFor } from '../services/combos.js';
import { exactSum } from '../services/reports.js';
import { moveStock, round4 } from '../services/stock.js';

const Id = Schema.Types.ObjectId;
const outletId = { type: Id, ref: 'Outlet', required: true };
const schema = (def, ...indexes) => {
  const s = new Schema(def, { timestamps: true });
  indexes.forEach(([keys, opts]) => s.index(keys, opts));
  return s;
};

export const StockLot = model('StockLot', schema(
  { outletId, materialId: { type: Id, ref: 'Material' }, qty: Number, left: Number, rate: Number, expiry: String, ref: String },
  [{ outletId: 1, materialId: 1, expiry: 1 }], [{ outletId: 1, expiry: 1 }],
));
/** Which lots an order used, so a removed item goes back where it came from. */
export const LotUse = model('LotUse', schema(
  { outletId, materialId: Id, lotId: Id, orderId: Id, qty: Number },
  [{ orderId: 1, materialId: 1 }],
));
export const PurchaseOrder = model('PurchaseOrder', schema({
  outletId, number: Number, supplierId: { type: Id, ref: 'Supplier' }, expectedOn: String, note: String, by: String, sentAt: Date,
  status: { type: String, enum: ['draft', 'sent', 'part', 'received', 'cancelled'], default: 'draft' },
  lines: [{ materialId: Id, name: String, unit: String, qty: Number, rate: Number, received: { type: Number, default: 0 } }],
  receipts: [{ _id: false, purchaseId: Id, date: String, billNo: String, total: Number, by: String }],
}, [{ outletId: 1, number: 1 }, { unique: true }], [{ outletId: 1, status: 1 }]));
export const Prep = model('Prep', schema({
  outletId, materialId: Id, yieldQty: Number, shelfDays: { type: Number, default: 0 },
  inputs: [{ _id: false, materialId: Id, qty: Number }],
}, [{ outletId: 1, materialId: 1 }, { unique: true }]));

const r = Router();
const manager = allow('manager');
const kitchen = allow('manager', 'kitchen');
const zQty = z.number().positive().max(1e7);
const zOptDate = z.union([zDate, z.literal('')]).optional();
const zRange = z.object({ from: zDate, to: zDate }).refine((q) => q.from <= q.to, 'The start date must come first');
const OPEN = ['draft', 'sent', 'part'];
const BATCH = 'Batch: ';
const key = String;
const byId = (docs) => new Map(docs.map((d) => [key(d._id), d]));
const changed = (req, ...paths) => paths.forEach((path) => publish(req.outletId, 'data', { path }));
const materialsOf = (req, ids, s = null) => Material.find({ outletId: req.outletId, _id: { $in: ids } }).session(s).lean();

/* ---- receiving goods ---- */
const receiptHead = { billNo: zText(40).optional(), date: zPast, tax: zMoney.default(0), paid: zMoney.default(0) };

/** Add bought goods to stock, record the purchase and update what is owed. */
async function receive(req, { lines, ...head }, s) {
  const total = lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0) + head.tax;
  if (head.paid > total) fail(400, 'Paid amount is more than the bill');
  const saved = [];
  for (const { materialId, qty, rate, expiry } of lines) {
    if (expiry && expiry < head.date) fail(400, 'An expiry date is before the date received');
    const m = await moveStock({ outletId: req.outletId, materialId, qty, rate, expiry, kind: 'purchase', ref: head.billNo, by: req.user.name }, s);
    if (!m) fail(400, 'Material not found');
    saved.push({ materialId, qty, rate, name: m.name });
  }
  const sup = await Supplier.findOneAndUpdate({ _id: head.supplierId, outletId: req.outletId }, { $inc: { due: total - head.paid } }, { session: s });
  if (!sup) fail(400, 'Supplier not found');
  const [p] = await Purchase.create([{ ...head, lines: saved, total, outletId: req.outletId, by: req.user.name }], { session: s });
  return p;
}
r.post('/stock-receipts', manager, async (req, res) => {
  const b = parse(z.object({
    ...receiptHead, supplierId: zId,
    lines: z.array(z.object({ materialId: zId, qty: zQty, rate: zMoney, expiry: zOptDate })).min(1).max(100),
  }), req.body);
  const doc = await tx((s) => receive(req, b, s));
  changed(req, '/materials', '/suppliers', '/purchases', '/stock-lots');
  res.status(201).json(doc);
});

/* ---- purchase orders ---- */
const zOrder = z.object({
  supplierId: zId, expectedOn: zOptDate, note: zText(300).optional(),
  lines: z.array(z.object({ materialId: zId, qty: zQty, rate: zMoney.default(0) })).min(1).max(100),
});
async function orderBody(req) {
  const b = parse(zOrder, req.body);
  if (!(await Supplier.exists({ _id: b.supplierId, outletId: req.outletId }))) fail(400, 'Supplier not found');
  if (new Set(b.lines.map((l) => l.materialId)).size !== b.lines.length) fail(400, 'A material is listed twice');
  const mats = byId(await materialsOf(req, b.lines.map((l) => l.materialId)));
  return { ...b, lines: b.lines.map((l) => {
    const m = mats.get(l.materialId) || fail(400, 'Material not found');
    return { ...l, name: m.name, unit: m.unit };
  }) };
}
const poKey = (req) => `po:${req.outletId}`;
/** Change an order only while it is in one of the given states. */
async function stepOrder(req, from, set, refusal) {
  const filter = { _id: idParam(req), outletId: req.outletId };
  const doc = await PurchaseOrder.findOneAndUpdate({ ...filter, status: { $in: from } }, { $set: set }, { returnDocument: 'after' });
  if (!doc) fail(...((await PurchaseOrder.exists(filter)) ? [409, refusal] : [404, 'Order not found']));
  changed(req, '/purchase-orders');
  return doc;
}
r.get('/purchase-orders', manager, async (req, res) => {
  res.json(await PurchaseOrder.find({ outletId: req.outletId }).sort({ number: -1 }).limit(300).populate('supplierId', 'name phone').lean());
});
r.post('/purchase-orders', manager, async (req, res) => {
  const b = await orderBody(req);
  const doc = await tx(async (s) => (await PurchaseOrder.create([{ ...b, outletId: req.outletId, number: await nextSeq(poKey(req), s), by: req.user.name }], { session: s }))[0]);
  changed(req, '/purchase-orders');
  res.status(201).json(doc);
});
r.patch('/purchase-orders/:id', manager, async (req, res) => {
  res.json(await stepOrder(req, ['draft'], await orderBody(req), 'Only a draft can be edited'));
});
r.post('/purchase-orders/:id/send', manager, async (req, res) => {
  res.json(await stepOrder(req, ['draft'], { status: 'sent', sentAt: new Date() }, 'This order is no longer a draft'));
});
r.post('/purchase-orders/:id/cancel', manager, async (req, res) => {
  const doc = await stepOrder(req, ['draft', 'sent'], { status: 'cancelled' }, 'Goods have been received or the order is closed, so it cannot be cancelled');
  await audit(req, 'Purchase order cancelled', `PO ${doc.number}`);
  res.json(doc);
});
r.post('/purchase-orders/:id/close', manager, async (req, res) => {
  const doc = await stepOrder(req, ['part'], { status: 'received' }, 'Only a part received order can be closed');
  await audit(req, 'Purchase order closed short', `PO ${doc.number}`);
  res.json(doc);
});
r.post('/purchase-orders/:id/receive', manager, async (req, res) => {
  const b = parse(z.object({
    ...receiptHead, seen: z.number().int().min(0),
    lines: z.array(z.object({ lineId: zId, qty: zQty, rate: zMoney, expiry: zOptDate })).min(1).max(100),
  }), req.body);
  const id = idParam(req);
  const doc = await tx(async (s) => {
    const po = await PurchaseOrder.findOne({ _id: id, outletId: req.outletId }).session(s);
    if (!po) fail(404, 'Order not found');
    if (!['sent', 'part'].includes(po.status)) fail(409, po.status === 'draft' ? 'Mark the order as sent first' : `This order is already ${po.status}`);
    // The caller says how many deliveries it knew about, so a repeated or stale request cannot add stock twice.
    if (po.receipts.length !== b.seen) fail(409, 'A delivery was already recorded on this order. Open it again to see what is left.');
    const lines = b.lines.map(({ lineId, ...got }) => {
      const l = po.lines.id(lineId) || fail(400, 'Item not found on this order');
      if (l.received >= l.qty) fail(409, `${l.name} is already fully received`);
      if (l.received + got.qty > l.qty * 1.1 + 1e-6) fail(400, `${l.name}: that is over 10% more than you ordered. Record the extra as a separate purchase.`);
      l.received = round4(l.received + got.qty);
      return { ...got, materialId: l.materialId };
    });
    const { billNo, date, tax, paid } = b;
    const p = await receive(req, { supplierId: po.supplierId, billNo: billNo || `PO ${po.number}`, date, tax, paid, lines }, s);
    po.receipts.push({ purchaseId: p._id, date, billNo: p.billNo, total: p.total, by: req.user.name });
    po.status = po.lines.every((l) => l.received >= l.qty) ? 'received' : 'part';
    return po.save({ session: s });
  });
  changed(req, '/purchase-orders', '/materials', '/suppliers', '/purchases', '/stock-lots');
  res.json(doc);
});

const STEP = { kg: 0.1, l: 0.1, g: 10, ml: 10, pc: 1 };
const USE_DAYS = 14;
/** What dishes and batches took out of stock, by material, from one moment up to another. */
const usedBetween = (outletId, ids, from, to, s) => sql(`
  SELECT "materialId" AS "_id", ${exactSum('-"qty"')} AS "qty" FROM "stockmoves"
  WHERE "outletId" = $1 AND "materialId" = ANY($2::text[]) AND "createdAt" >= $3::timestamptz AND ($4::timestamptz IS NULL OR "createdAt" < $4::timestamptz)
    AND ("kind" IN ('sale', 'sale-return') OR ("kind" = 'transfer-out' AND starts_with("ref", $5)))
  GROUP BY 1`, [outletId, ids, from, to, BATCH], s);

/** Draft one order per supplier for everything at or below its reorder level. */
r.post('/purchase-orders/from-low', manager, async (req, res) => {
  const out = await tx(async (s) => {
    const at = { outletId: req.outletId };
    const result = { orders: [], noSupplier: [], onOrder: [], toMake: [] };
    const low = await Material.find({ ...at, $expr: { $lte: ['$stock', '$minStock'] } }).sort({ name: 1 }).session(s).lean();
    const ids = low.map((m) => m._id);
    const made = new Set((await Prep.find({ ...at, materialId: { $in: ids } }, 'materialId').session(s).lean()).map((p) => key(p.materialId)));
    const coming = new Map();
    for (const po of await PurchaseOrder.find({ ...at, status: { $in: OPEN } }).session(s).lean()) {
      for (const l of po.lines) coming.set(key(l.materialId), (coming.get(key(l.materialId)) || 0) + Math.max(0, l.qty - l.received));
    }
    const last = byId(await sql(`
      SELECT DISTINCT ON (l->>'materialId') l->>'materialId' AS "_id", p."supplierId", (l->>'qty')::float8 AS "qty", (l->>'rate')::float8 AS "rate"
      FROM "purchases" p JOIN "suppliers" sup ON sup."_id" = p."supplierId" CROSS JOIN LATERAL jsonb_array_elements(p."lines") WITH ORDINALITY AS x(l, n)
      WHERE p."outletId" = $1 AND l->>'materialId' = ANY($2::text[])
      ORDER BY l->>'materialId', p."date" DESC NULLS LAST, p."createdAt" DESC, p."_id" DESC, n`, [req.outletId, ids], s));
    const use = byId(await usedBetween(req.outletId, ids, new Date(Date.now() - USE_DAYS * 86400000), null, s));

    const drafts = new Map();
    for (const m of low) {
      const id = key(m._id);
      const onOrder = coming.get(id) || 0;
      const past = last.get(id);
      if (made.has(id)) result.toMake.push(m.name);
      else if (onOrder && m.stock + onOrder > m.minStock) result.onOrder.push(m.name);
      else if (!past) result.noSupplier.push(m.name);
      else {
        // Enough to reach twice the reorder level, or the reorder level plus a week of use if that is more.
        const target = Math.max(2 * m.minStock, m.minStock + ((use.get(id)?.qty || 0) * 7) / USE_DAYS);
        const want = target - m.stock - onOrder;
        const step = STEP[m.unit] || 1;
        const qty = want > 0 ? round4(Math.ceil(want / step - 1e-6) * step) : past.qty;
        const sup = key(past.supplierId);
        drafts.set(sup, [...(drafts.get(sup) || []), { materialId: m._id, name: m.name, unit: m.unit, qty, rate: past.rate }]);
      }
    }
    for (const [supplierId, lines] of drafts) {
      const [po] = await PurchaseOrder.create([{ ...at, supplierId, lines, number: await nextSeq(poKey(req), s), by: req.user.name, note: '' }], { session: s });
      result.orders.push(po);
    }
    return result;
  });
  if (out.orders.length) changed(req, '/purchase-orders');
  res.status(out.orders.length ? 201 : 200).json(out);
});

/* ---- prepared items ---- */
const zPrep = z.object({
  materialId: zId, yieldQty: zQty, shelfDays: z.number().int().min(0).max(3650).default(0),
  inputs: z.array(z.object({ materialId: zId, qty: zQty })).min(1).max(60),
});
async function prepBody(req, self) {
  const b = parse(zPrep, req.body);
  const ids = b.inputs.map((i) => i.materialId);
  if (ids.includes(b.materialId)) fail(400, 'A prepared item cannot be made from itself');
  if (new Set(ids).size !== ids.length) fail(400, 'A material is listed twice');
  if ((await materialsOf(req, [b.materialId, ...ids])).length !== ids.length + 1) fail(400, 'Material not found');
  if (await Prep.exists({ outletId: req.outletId, materialId: b.materialId, _id: { $ne: self } })) fail(409, 'That material already has a batch recipe');
  return b;
}
r.get('/preps', kitchen, async (req, res) => {
  const preps = await Prep.find({ outletId: req.outletId }).lean();
  const mats = byId(await materialsOf(req, preps.flatMap((p) => [p.materialId, ...p.inputs.map((i) => i.materialId)])));
  res.json(preps.map((p) => {
    const inputs = p.inputs.map((i) => {
      const m = mats.get(key(i.materialId));
      return { ...i, name: m?.name || 'Deleted material', unit: m?.unit || '', cost: Math.round(i.qty * (m?.avgCost || 0)) };
    });
    const m = mats.get(key(p.materialId));
    return { ...p, inputs, name: m?.name || 'Deleted material', unit: m?.unit || '', stock: m?.stock || 0, cost: inputs.reduce((a, i) => a + i.cost, 0) };
  }).sort((a, b) => a.name.localeCompare(b.name)));
});
r.post('/preps', manager, async (req, res) => {
  const doc = await Prep.create({ ...(await prepBody(req, null)), outletId: req.outletId });
  changed(req, '/preps');
  res.status(201).json(doc);
});
r.patch('/preps/:id', manager, async (req, res) => {
  const id = idParam(req);
  const doc = await Prep.findOneAndUpdate({ _id: id, outletId: req.outletId }, { $set: await prepBody(req, id) }, { returnDocument: 'after' });
  if (!doc) fail(404, 'Record not found');
  changed(req, '/preps');
  res.json(doc);
});
r.delete('/preps/:id', manager, async (req, res) => {
  const doc = await Prep.findOneAndDelete({ _id: idParam(req), outletId: req.outletId });
  if (!doc) fail(404, 'Record not found');
  const m = await Material.findOne({ _id: doc.materialId, outletId: req.outletId }, 'name').lean();
  await audit(req, 'Deleted', `batch recipe: ${m?.name || doc._id}`);
  changed(req, '/preps');
  res.json({ ok: true });
});
r.post('/preps/:id/make', kitchen, async (req, res) => {
  const b = parse(z.object({ times: z.number().positive().max(1000), made: zQty.optional(), expiry: zOptDate, allowShort: z.boolean().default(false) }), req.body);
  if (b.expiry && b.expiry < istDate()) fail(400, 'The expiry date has already passed');
  const id = idParam(req);
  const out = await tx(async (s) => {
    const prep = await Prep.findOne({ _id: id, outletId: req.outletId }).session(s).lean();
    if (!prep) fail(404, 'Record not found');
    const mats = byId(await materialsOf(req, [prep.materialId, ...prep.inputs.map((i) => i.materialId)], s));
    if (mats.size !== prep.inputs.length + 1) fail(409, 'A material in this recipe was deleted. Edit the recipe first.');
    const inputs = prep.inputs.map((i) => ({ m: mats.get(key(i.materialId)), qty: round4(i.qty * b.times) }));
    const short = inputs.filter((i) => i.m.stock < i.qty);
    if (short.length && !b.allowShort) fail(409, `Not enough in stock: ${short.map((i) => `${i.m.name} (${i.m.stock} of ${i.qty} ${i.m.unit})`).join(', ')}`);
    // Deliveries are sometimes entered late, so the kitchen may still make a little. More than that would create stock from nothing.
    // The limit counts what is already below zero, so many small batches do not get around it.
    const deep = inputs.some((i, n) => round4(i.m.stock - i.qty) < -round4(prep.inputs[n].qty * 2));
    if (deep && !isManager(req.user)) fail(403, 'Stock shows too little for this. Ask a manager to record it.');
    const expected = round4(prep.yieldQty * b.times);
    const made = b.made ?? expected;
    if (made > expected * 1.5 && !isManager(req.user)) fail(403, `This recipe makes about ${expected}. Ask a manager to record ${made}.`);
    // A batch moves cost from one material to another. Logged as transfers, so reports count it once, when the dish is sold.
    const move = { outletId: req.outletId, ref: `${BATCH}${mats.get(key(prep.materialId)).name}`, by: req.user.name };
    const cost = Math.round(inputs.reduce((a, i) => a + i.qty * i.m.avgCost, 0));
    for (const i of inputs) await moveStock({ ...move, materialId: i.m._id, qty: -i.qty, kind: 'transfer-out' }, s);
    const m = await moveStock({ ...move, materialId: prep.materialId, qty: made, rate: cost / made, expiry: b.expiry, kind: 'transfer-in' }, s);
    const unusual = [made !== expected && `made ${made} ${m.unit}, recipe says ${expected}`, short.length && `not enough in stock: ${short.map((i) => i.m.name).join(', ')}`].filter(Boolean);
    return { unusual, result: { name: m.name, unit: m.unit, stock: m.stock, made, cost, unitCost: Math.round(cost / made) } };
  });
  if (out.unusual.length) await audit(req, 'Batch differs', `${out.result.name}: ${out.unusual.join('; ')}`);
  changed(req, '/materials', '/preps', '/stock-lots');
  res.status(201).json(out.result);
});

/* ---- expiry ---- */
r.get('/stock-lots', kitchen, async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(0).max(3650).default(7) }), req.query);
  const now = istDate();
  const lots = await StockLot.find({ outletId: req.outletId, left: { $gt: 0 }, expiry: { $lte: istDate(new Date(Date.now() + days * 86400000)) } })
    .sort({ expiry: 1, _id: 1 }).limit(500).populate('materialId', 'name unit').lean();
  res.json(lots.filter((l) => l.materialId).map(({ materialId: m, ...l }) => ({
    ...l, materialId: m._id, name: m.name, unit: m.unit, value: Math.round(l.left * l.rate), daysLeft: Math.round((Date.parse(l.expiry) - Date.parse(now)) / 86400000),
  })));
});
r.post('/stock-lots/:id/waste', kitchen, async (req, res) => {
  const b = parse(z.object({ qty: zQty, note: zText(200).optional() }), req.body);
  const id = idParam(req);
  const out = await tx(async (s) => {
    const lot = await StockLot.findOne({ _id: id, outletId: req.outletId }).session(s).lean();
    if (!lot) fail(404, 'Stock not found');
    if (b.qty > lot.left) fail(409, `Only ${lot.left} is left with this date`);
    const m = await moveStock({ outletId: req.outletId, materialId: lot.materialId, lotId: lot._id, qty: -b.qty, kind: 'wastage', note: b.note || `Expiry ${lot.expiry}`, by: req.user.name }, s);
    return m || fail(404, 'Material not found');
  });
  changed(req, '/materials', '/stock-lots');
  res.json(out);
});

/* ---- full stock count ---- */
r.post('/stock-counts', manager, async (req, res) => {
  const b = parse(z.object({
    note: zText(200).optional(),
    lines: z.array(z.object({ materialId: zId, expected: z.number(), counted: z.number().min(0).max(1e7) })).min(1).max(1000),
  }), req.body);
  if (new Set(b.lines.map((l) => l.materialId)).size !== b.lines.length) fail(400, 'A material is listed twice');
  const out = await tx(async (s) => {
    const mats = byId(await materialsOf(req, b.lines.map((l) => l.materialId), s));
    if (mats.size !== b.lines.length) fail(400, 'Material not found');
    const moved = b.lines.map((l) => mats.get(l.materialId)).filter((m, i) => m.stock !== b.lines[i].expected);
    if (moved.length) fail(409, `Stock changed since the preview: ${moved.slice(0, 5).map((m) => m.name).join(', ')}. Check those counts and preview again.`);
    let value = 0;
    for (const l of b.lines) {
      const m = mats.get(l.materialId);
      const qty = round4(l.counted - m.stock);
      value += Math.round(qty * m.avgCost);
      // A count that matches is logged too, so the variance report can show it was checked.
      await moveStock({ outletId: req.outletId, materialId: m._id, qty, kind: 'count', ref: 'Count sheet', note: b.note, by: req.user.name }, s);
    }
    await audit(req, 'Stock counted', `${b.lines.length} materials, difference ${(value / 100).toFixed(2)}`, s);
    return { count: b.lines.length, value };
  });
  changed(req, '/materials', '/stock-lots');
  res.status(201).json(out);
});
r.get('/stock-variance', manager, async (req, res) => {
  const { from, to } = parse(zRange, req.query);
  const [start, end] = [dayStart(from), dayEnd(to)];
  const counts = await sql(`
    SELECT "materialId" AS "_id", ${exactSum('"qty"')} AS "diff", ${exactSum('"qty" * "cost"')} AS "value", count(*) AS "counts", max("createdAt") AS "last"
    FROM "stockmoves" WHERE "outletId" = $1 AND "kind" = 'count' AND "createdAt" >= $2::timestamptz AND "createdAt" < $3::timestamptz GROUP BY 1`, [req.outletId, start, end]);
  if (!counts.length) return res.json({ rows: [], value: 0 });
  const ids = counts.map((c) => c._id);
  const [mats, used, later] = await Promise.all([
    materialsOf(req, ids),
    usedBetween(req.outletId, ids, start, end),
    sql(`
      SELECT s."materialId" AS "_id", ${exactSum('s."qty"')} AS "qty"
      FROM "stockmoves" s JOIN unnest($2::text[], $3::timestamptz[]) AS c("id", "last") ON c."id" = s."materialId" AND s."createdAt" > c."last"
      WHERE s."outletId" = $1 GROUP BY 1`, [req.outletId, ids, counts.map((c) => c.last)]),
  ]);
  const [mat, use, since] = [mats, used, later].map(byId);
  const rows = counts.filter((c) => mat.has(key(c._id))).map((c) => {
    const id = key(c._id);
    const m = mat.get(id);
    // Walk back from today's stock to the last count, then remove the corrections made in the period.
    const counted = round4(m.stock - (since.get(id)?.qty || 0));
    const usedInPeriod = round4(use.get(id)?.qty || 0);
    return {
      _id: id, name: m.name, unit: m.unit, counts: c.counts, last: c.last, counted, expected: round4(counted - c.diff), diff: round4(c.diff),
      value: Math.round(c.value), used: usedInPeriod, pct: usedInPeriod > 0 ? Math.round((c.diff / usedInPeriod) * 1000) / 10 : null,
    };
  }).sort((a, b) => a.value - b.value);
  return res.json({ rows, value: rows.reduce((a, x) => a + x.value, 0) });
});

/* ---- food cost ---- */
r.get('/food-cost', manager, async (req, res) => {
  const { min } = parse(z.object({ min: z.coerce.number().min(0).max(100).default(60) }), req.query);
  const items = await Item.find({ outletId: req.outletId }, 'name code price variants recipe combo taxRate').sort({ name: 1 }).lean();
  const mats = byId(await materialsOf(req, items.flatMap((i) => (i.recipe || []).map((x) => x.materialId))));
  res.json(items.flatMap((i) => (i.variants?.length ? i.variants : [{ name: '', price: i.price }]).map((v) => {
    const { rows: recipe, complete } = recipeFor(i, v.name, items);
    const uncosted = recipe.filter((x) => !mats.get(key(x.materialId))?.avgCost).map((x) => mats.get(key(x.materialId))?.name || 'Deleted material');
    if (recipe.length && !complete) uncosted.push('A dish without a recipe');
    const cost = Math.round(recipe.reduce((a, x) => a + x.qty * (mats.get(key(x.materialId))?.avgCost || 0), 0));
    const net = req.outlet.taxInclusive ? Math.round(v.price / (1 + (i.taxRate ?? req.outlet.defaultTaxRate) / 100)) : v.price;
    const margin = net > 0 ? Math.round(((net - cost) / net) * 1000) / 10 : null;
    let flag = 'ok';
    if (!recipe.length) flag = 'no-recipe';
    else if (margin === null || margin < min) flag = 'thin';
    else if (uncosted.length) flag = 'uncosted';
    return { _id: `${i._id}:${v.name}`, name: i.name, code: i.code, variant: v.name, price: net, cost, profit: net - cost, margin: recipe.length ? margin : null, flag, uncosted };
  })));
});

export default r;
