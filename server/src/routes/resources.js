import { Router } from 'express';
import { z } from 'zod';
import { TAX_RATES } from '../../../shared/billing.js';
import { model as modelNamed, newId } from '../db.js';
import { allow, audit, fail, idParam, parse, publish, token, tx, zDate, zId, zMoney, zName, zOptId, zPhone, zText, zPast } from '../lib.js';
import * as M from '../models.js';
import { checkCombos } from '../services/combos.js';
import { cashMove } from '../services/orders.js';
import { MenuSchedule, zClock } from '../modules/setup.js';

const r = Router();
const zOptDate = z.union([zDate, z.literal('')]).optional();

/** List, create, edit and delete for one outlet-scoped collection. */
function crud(path, { model, schema, read = [], write = ['manager'], sort = { name: 1 }, refs = () => [], onCreate = () => ({}), remove = write, beforeEdit, beforeDelete, verify, label = (d) => d.name || d.code || d._id, filter = () => ({}), rule = () => {} }) {
  const check = async (req, data) => {
    for (const [Ref, ids] of refs(data)) {
      const list = [...new Set(ids.filter(Boolean).map(String))];
      if (list.length && (await Ref.countDocuments({ _id: { $in: list }, outletId: req.outletId })) !== list.length) fail(400, 'A linked record was not found');
    }
  };
  r.get(path, allow(...read, ...write), async (req, res) => {
    res.json(await model.find({ ...filter(req), outletId: req.outletId }).sort(sort).limit(5000).lean());
  });
  r.post(path, allow(...write), async (req, res) => {
    const data = parse(schema, req.body);
    rule(data);
    await check(req, data);
    if (verify) await verify(req, data);
    const doc = await model.create({ ...data, ...onCreate(req, data), outletId: req.outletId });
    publish(req.outletId, 'data', { path });
    res.status(201).json(doc);
  });
  r.patch(`${path}/:id`, allow(...write), async (req, res) => {
    const parsed = parse(schema.partial(), req.body);
    const data = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in req.body));
    rule(data);
    await check(req, data);
    if (beforeEdit || verify) {
      const old = await model.findOne({ _id: idParam(req), outletId: req.outletId }).lean();
      if (old && beforeEdit) await beforeEdit(old, data);
      if (old && verify) await verify(req, { ...old, ...data });
    }
    const doc = await model.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId }, { $set: data }, { returnDocument: 'after', runValidators: true });
    if (!doc) fail(404, 'Record not found');
    publish(req.outletId, 'data', { path });
    res.json(doc);
  });
  r.delete(`${path}/:id`, allow(...remove), async (req, res) => {
    await tx(async (s) => {
      const doc = await model.findOne({ _id: idParam(req), outletId: req.outletId }).session(s);
      if (!doc) fail(404, 'Record not found');
      if (beforeDelete) await beforeDelete(doc, req, s);
      await doc.deleteOne({ session: s });
      await audit(req, 'Deleted', `${path.slice(1)}: ${label(doc)}`, s);
    });
    publish(req.outletId, 'data', { path });
    res.json({ ok: true });
  });
}

// Looked up by name when needed, so this file and the stock module never import each other.
const openPurchaseOrder = (d, match, s) => modelNamed('PurchaseOrder').exists({ outletId: d.outletId, status: { $in: ['draft', 'sent', 'part'] }, ...match }).session(s);

const everyone = ['manager', 'cashier', 'captain', 'kitchen'];
crud('/categories', {
  model: M.Category, read: everyone, sort: { sort: 1, name: 1 }, schema: z.object({ name: zName, sort: z.number().int().default(0) }),
  beforeDelete: async (d, _req, s) => {
    if (await M.Item.exists({ categoryId: d._id }).session(s)) fail(409, 'Move or delete the items in this category first');
    await MenuSchedule.updateMany({ outletId: d.outletId }, { $pull: { categoryIds: d._id } }, { session: s });
  },
});
crud('/menu-schedules', {
  model: MenuSchedule, read: everyone,
  schema: z.object({
    name: zName, categoryIds: z.array(zId).min(1, 'Choose at least one category').max(200), days: z.array(z.number().int().min(0).max(6)).min(1, 'Choose at least one day').max(7),
    from: zClock, to: zClock, active: z.boolean().default(true),
  }),
  refs: (d) => [[M.Category, d.categoryIds || []]],
  rule: (d) => d.from && d.from === d.to && fail(400, 'The end time must differ from the start time'),
});
crud('/addons', {
  model: M.AddonGroup, read: everyone,
  schema: z.object({
    name: zName, min: z.number().int().min(0).max(20).default(0), max: z.number().int().min(0).max(20).default(0),
    options: z.array(z.object({ _id: zId.optional(), name: zName, price: zMoney })).min(1).max(50),
  }),
  rule: (d) => {
    if (d.max && d.min > d.max) fail(400, 'The least a guest must choose is more than the most they can choose');
    if (d.options && d.min > d.options.length) fail(400, 'Guests cannot choose more options than you have added');
  },
  beforeDelete: async (d, _req, s) => {
    const used = await M.Item.findOne({ outletId: d.outletId, addonGroupIds: d._id }, 'name').session(s).lean();
    if (used) fail(409, `${used.name} still uses these add-ons. Remove them from the item first.`);
  },
});
crud('/items', {
  model: M.Item, read: everyone,
  schema: z.object({
    name: zName, code: zName.transform((s) => s.toUpperCase()), categoryId: zId, description: zText(400).optional(), diet: z.enum(['veg', 'nonveg', 'egg']).default('veg'),
    price: zMoney, variants: z.array(z.object({ name: zName, price: zMoney })).max(12).default([]),
    addonGroupIds: z.array(zId).max(12).default([]),
    taxRate: z.number().refine((n) => TAX_RATES.includes(n), `Use one of ${TAX_RATES.join(', ')}`), taxType: z.enum(['GST', 'VAT']).default('GST'),
    hsn: zText(12).optional(), station: zText(40).optional(), available: z.boolean().default(true), online: z.boolean().default(true),
    recipe: z.array(z.object({ materialId: zId, qty: z.number().positive().max(1e6), variant: zText(60).optional() })).max(60).default([]),
    combo: z.array(z.object({ itemId: zId, variant: zText(60).optional(), qty: z.number().int().min(1).max(20) })).max(20).default([]),
  }),
  verify: (req, d) => checkCombos(req.outletId, d),
  rule: (d) => {
    const names = (d.variants || []).map((v) => v.name.toLowerCase());
    if (new Set(names).size !== names.length) fail(400, 'Two sizes have the same name');
  },
  beforeDelete: async (d, _req, s) => {
    const used = await M.Item.findOne({ outletId: d.outletId, 'combo.itemId': d._id }, 'name').session(s).lean();
    if (used) fail(409, `${used.name} still includes this dish. Remove it from the combo first.`);
    await M.ItemPhoto.deleteMany({ itemId: d._id }, { session: s });
  },
  refs: (d) => [[M.Category, [d.categoryId]], [M.AddonGroup, d.addonGroupIds || []], [M.Material, (d.recipe || []).map((x) => x.materialId)]],
});
r.post('/items/:id/availability', allow('manager', 'cashier', 'kitchen'), async (req, res) => {
  const { available } = parse(z.object({ available: z.boolean() }), req.body);
  const d = await M.Item.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId }, { available }, { returnDocument: 'after' });
  if (!d) fail(404, 'Item not found');
  publish(req.outletId, 'data', { path: '/items' });
  res.json(d);
});
// The browser shrinks the photo and turns it into a JPEG first, so only a small JPEG is accepted here.
const zPhoto = z.object({ data: z.string().max(280000, 'This photo is too large').regex(/^[A-Za-z0-9+/]+={0,2}$/, 'This photo could not be read') });
const setPhoto = (req, data) => tx(async (s) => {
  const item = await M.Item.findOne({ _id: idParam(req), outletId: req.outletId }).session(s);
  if (!item) fail(404, 'Item not found');
  await M.ItemPhoto.deleteMany({ itemId: item._id }, { session: s });
  const [photo] = data ? await M.ItemPhoto.create([{ outletId: req.outletId, itemId: item._id, data }], { session: s }) : [];
  item.photo = photo?._id;
  return item.save({ session: s });
});
r.put('/items/:id/photo', allow('manager'), async (req, res) => {
  const data = Buffer.from(parse(zPhoto, req.body).data, 'base64');
  if (data.subarray(0, 3).toString('hex') !== 'ffd8ff') fail(400, 'Use a JPEG photo');
  const d = await setPhoto(req, data);
  publish(req.outletId, 'data', { path: '/items' });
  res.json(d);
});
r.delete('/items/:id/photo', allow('manager'), async (req, res) => {
  const d = await setPhoto(req, null);
  publish(req.outletId, 'data', { path: '/items' });
  res.json(d);
});
crud('/tables', {
  model: M.Table, read: everyone, sort: { area: 1, name: 1 }, onCreate: () => ({ token: token() }),
  schema: z.object({ name: zName, area: zName, seats: z.number().int().min(1).max(100) }),
  beforeDelete: async (d, _req, s) => (await M.Order.exists({ tableId: d._id, status: { $in: ['open', 'billed'] } }).session(s)) && fail(409, 'This table has an open order'),
});
r.post('/tables/:id/new-code', allow('manager'), async (req, res) => {
  const d = await M.Table.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId }, { token: token() }, { returnDocument: 'after' });
  if (!d) fail(404, 'Table not found');
  res.json(d);
});
crud('/coupons', {
  model: M.Coupon, read: ['cashier'], sort: { code: 1 },
  schema: z.object({
    code: zName.transform((s) => s.toUpperCase()), kind: z.enum(['percent', 'flat']), value: z.number().int().min(1).max(1e8),
    minOrder: zMoney.default(0), maxOff: zMoney.default(0), validFrom: zOptDate, validTo: zOptDate,
    usageLimit: z.number().int().min(0).default(0), active: z.boolean().default(true),
  }),
  rule: (c) => {
    if (c.kind === 'percent' && c.value > 100) fail(400, 'A percentage cannot be more than 100');
    if (c.validFrom && c.validTo && c.validTo < c.validFrom) fail(400, 'The coupon ends before it starts');
  },
});
crud('/customers', {
  model: M.Customer, write: ['manager', 'cashier'], remove: ['manager'], read: ['captain'], sort: { lastVisit: -1 },
  schema: z.object({
    name: zName, phone: zPhone.transform((s) => s.replace(/\s/g, '')), email: zText().optional(), address: zText(300).optional(), birthday: zOptDate, notes: zText(400).optional(),
  }),
  beforeDelete: async (d, _req, s) => {
    if (d.due > 0) fail(409, 'This customer still owes money');
    if (await M.Order.exists({ outletId: d.outletId, customerId: d._id, status: { $in: ['open', 'billed'] } }).session(s)) fail(409, 'This customer has an open order');
  },
});
crud('/reservations', {
  model: M.Reservation, write: ['manager', 'cashier', 'captain'], sort: { at: 1 },
  filter: () => ({ at: { $gte: new Date(Date.now() - 86400000) } }),
  schema: z.object({
    kind: z.enum(['booking', 'waitlist']).default('booking'), name: zName, phone: zPhone, covers: z.number().int().min(1).max(500),
    at: z.iso.datetime(), tableId: zOptId, notes: zText(300).optional(), status: z.enum(['booked', 'seated', 'cancelled', 'noshow']).default('booked'),
  }),
  refs: (d) => [[M.Table, [d.tableId]]],
});
crud('/materials', {
  model: M.Material, read: ['kitchen'],
  schema: z.object({ name: zName, unit: z.enum(['kg', 'g', 'l', 'ml', 'pc']), group: zText(60).optional(), minStock: z.number().min(0).default(0) }),
  beforeEdit: async (old, d) => {
    if (d.unit && d.unit !== old.unit && (await M.StockMove.exists({ materialId: old._id }))) fail(409, `This material already has stock history in ${old.unit}. Add a new material for the other unit.`);
  },
  beforeDelete: async (d, _req, s) => {
    if (await M.Item.exists({ 'recipe.materialId': d._id }).session(s)) fail(409, 'A recipe still uses this material');
    if (await modelNamed('Prep').exists({ outletId: d.outletId, $or: [{ materialId: d._id }, { 'inputs.materialId': d._id }] }).session(s)) fail(409, 'A prep recipe still uses this material');
    if (await openPurchaseOrder(d, { 'lines.materialId': d._id }, s)) fail(409, 'An open purchase order includes this material');
  },
});
crud('/suppliers', {
  model: M.Supplier, schema: z.object({ name: zName, phone: zText(20).optional(), gstin: zText(20).optional(), address: zText(300).optional() }),
  beforeDelete: async (d, _req, s) => {
    if (d.due > 0) fail(409, 'You still owe this supplier money');
    if (await openPurchaseOrder(d, { supplierId: d._id }, s)) fail(409, 'This supplier has an open purchase order');
  },
});
crud('/expenses', {
  model: M.Expense, write: ['manager'], read: ['cashier'], sort: { date: -1, createdAt: -1 }, onCreate: (req) => ({ by: req.user.name }),
  label: (d) => `${d.category} ${(d.amount / 100).toFixed(2)} by ${d.mode}, ${d.date}`,
  // Cash expenses go through /register/payout so the drawer stays right.
  beforeEdit: (old) => old.mode === 'cash' && fail(409, 'This was paid from the cash drawer. Delete it and enter it again.'),
  beforeDelete: async (d, req, s) => {
    if (d.mode !== 'cash') return;
    // A closed drawer was already counted, so only the drawer the cash came from gets it back.
    const reg = await M.Register.findOne({ outletId: d.outletId, open: true, createdAt: { $lte: d.createdAt } }).session(s);
    if (reg) await cashMove(d.outletId, { kind: 'expense undone', amount: d.amount, ref: d.category, by: req.user.name }, s);
  },
  schema: z.object({ date: zPast, category: zName, amount: zMoney.min(1), mode: z.enum(['upi', 'card', 'bank']), note: zText(300).optional() }),
});

r.get('/feedback', allow('manager'), async (req, res) => res.json(await M.Feedback.find({ outletId: req.outletId }).sort({ createdAt: -1 }).limit(500).lean()));
r.get('/audit', allow('manager'), async (req, res) => res.json(await M.AuditLog.find({ outletId: req.outletId }).sort({ createdAt: -1 }).limit(500).lean()));

r.post('/menu/copy', allow(), async (req, res) => {
  const { toOutletId } = parse(z.object({ toOutletId: zId }), req.body);
  if (toOutletId === String(req.outletId)) fail(400, 'Choose another outlet');
  if (!(await M.Outlet.exists({ _id: toOutletId }))) fail(404, 'Outlet not found');
  const count = await tx(async (session) => {
    if (await M.Item.exists({ outletId: toOutletId }).session(session)) fail(409, 'That outlet already has a menu');
    const map = new Map();
    for (const Model of [M.Category, M.AddonGroup]) {
      for (const d of await Model.find({ outletId: req.outletId }).session(session).lean()) {
        const { _id, createdAt, updatedAt, ...rest } = d;
        const existing = Model === M.Category && (await Model.findOne({ outletId: toOutletId, name: d.name }).session(session));
        const [made] = existing ? [existing] : await Model.create([{ ...rest, outletId: toOutletId }], { session });
        map.set(String(_id), made._id);
      }
    }
    const items = await M.Item.find({ outletId: req.outletId }).session(session).lean();
    const made = new Map(items.map((i) => [String(i._id), newId()]));
    const photos = new Map();
    for (const p of await M.ItemPhoto.find({ outletId: req.outletId }).session(session)) {
      const [copy] = await M.ItemPhoto.create([{ outletId: toOutletId, itemId: made.get(String(p.itemId)), data: p.data }], { session });
      photos.set(String(p._id), copy._id);
    }
    // Recipes point at this outlet's stock, so they are not copied.
    await M.Item.insertMany(items.map(({ _id, createdAt, updatedAt, photo, ...i }) => ({
      ...i, _id: made.get(String(_id)), photo: photos.get(String(photo)), combo: (i.combo || []).map((p) => ({ ...p, itemId: made.get(String(p.itemId)) })), outletId: toOutletId, categoryId: map.get(String(i.categoryId)), addonGroupIds: i.addonGroupIds.map((g) => map.get(String(g))).filter(Boolean), recipe: [],
    })), { session });
    return items.length;
  });
  await audit(req, 'Menu copied', `${count} items`);
  publish(toOutletId, 'data', { path: '/items' });
  res.json({ count });
});

export default r;
