import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express, { Router } from 'express';
import { z } from 'zod';
import { TAX_RATES } from '../../../shared/billing.js';
import { model, models, Schema } from '../db.js';
import { allow, audit, dayStart, fail, idParam, isManager, istDate, parse, publish, tx, zDate, zId, zName, zOptId, zText } from '../lib.js';
import { comboProblem } from '../services/combos.js';
import { Attendance, Category, Counter, Item, Outlet, Payslip, Table, User } from '../models.js';

const Id = Schema.Types.ObjectId;
const outletId = { type: Id, ref: 'Outlet', required: true, index: true };

/* ---- models ---- */
export const MenuSchedule = model('MenuSchedule', new Schema({
  outletId, name: String, categoryIds: [Id], days: [Number], from: String, to: String, active: { type: Boolean, default: true },
}, { timestamps: true }));
const setupState = new Schema({ outletId: { ...outletId, unique: true, index: undefined }, skipped: [String], printerCheckedAt: Date, printerCheckedBy: String }, { timestamps: true });
export const SetupState = model('SetupState', setupState);
const shiftSchema = new Schema({ outletId, userId: { type: Id, required: true }, date: String, from: String, to: String, note: String }, { timestamps: true });
shiftSchema.index({ outletId: 1, userId: 1, date: 1 }, { unique: true });
export const Shift = model('Shift', shiftSchema);
const leaveSchema = new Schema({
  outletId, userId: { type: Id, required: true }, name: String, from: String, to: String, reason: String,
  status: { type: String, enum: ['pending', 'approved', 'declined', 'cancelled'], default: 'pending' }, paid: Boolean,
  decidedBy: String, decidedAt: Date, answer: String,
  // What attendance said before approval, so taking the approval back restores it.
  filled: [{ _id: false, date: String, was: String }],
}, { timestamps: true });
leaveSchema.index({ outletId: 1, from: 1 });
export const Leave = model('Leave', leaveSchema);

const r = Router();
const manager = allow('manager');
const tell = (req, ...paths) => paths.forEach((path) => publish(req.outletId, 'data', { path }));
export const zClock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const minutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const addDays = (date, n) => istDate(new Date(dayStart(date).getTime() + n * 86400000));

/* ---- CSV ---- */
/** Reads quoted fields, doubled quotes and line breaks inside quotes. Each record keeps the line it starts on. */
export function parseCsv(input) {
  const text = input.replace(/^\uFEFF/, '');
  const records = [];
  const errors = [];
  let line = 1;
  let openedAt = 1;
  let cell = '';
  let quoted = false;
  let closed = false;
  let record = { line, cells: [] };
  const endCell = () => {
    record.cells.push(cell);
    cell = '';
    closed = false;
  };
  const endRecord = () => {
    endCell();
    if (record.cells.some((c) => c.trim())) records.push(record);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const crlf = c === '\r' && text[i + 1] === '\n';
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        closed = true;
      } else {
        cell += c;
        if (c === '\n' || (c === '\r' && !crlf)) line++;
      }
    } else if (c === '"' && !cell && !closed) {
      quoted = true;
      openedAt = line;
    } else if (c === ',') endCell();
    else if (c === '\n' || c === '\r') {
      if (crlf) i++;
      endRecord();
      line++;
      record = { line, cells: [] };
    } else if (!closed) cell += c;
    else if (c.trim()) {
      errors.push({ line, message: 'There is text after a closing quote' });
      closed = false;
    }
  }
  if (quoted) errors.push({ line: openedAt, message: 'A quote is opened here and never closed' });
  endRecord();
  return { records, errors };
}
// Spreadsheets run cells that start with these characters as formulas. A leading apostrophe keeps them as text.
const guardCell = (v) => (/^\s*[=+\-@']|^[\t\r\n]/.test(v) ? `'${v}` : v);
const unguardCell = (v) => (/^'(\s*[=+\-@']|[\t\r\n])/.test(v) ? v.slice(1) : v);
const csvCell = (value) => {
  const v = guardCell(String(value ?? ''));
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
};
export const toCsv = (rows) => `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

/* ---- menu columns ---- */
const rupeeText = (paise) => ((paise || 0) / 100).toFixed(2);
const readRupees = (t) => {
  const m = t.replace(/^₹\s*/, '').match(/^(\d{1,8}|\d{1,3}(?:,\d{2,3})*,\d{3})(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error(`"${t.slice(0, 40)}" is not a price in rupees`);
  return Number(m[1].replaceAll(',', '')) * 100 + Number((m[2] || '0').padEnd(2, '0'));
};
const readText = (schema) => (t) => {
  const out = schema.safeParse(t);
  if (!out.success) throw new Error(out.error.issues[0].message);
  return out.data;
};
const readChoice = (choices) => (t) => {
  const key = t.toLowerCase();
  if (!Object.hasOwn(choices, key)) throw new Error(`Use one of ${Object.keys(choices).join(', ')}`);
  return choices[key];
};
const yesNo = { yes: true, no: false };
const readSizes = (t) => {
  const sizes = (t.match(/(?:\\[\s\S]|[^|\\])+/g) || []).map((part) => {
    const at = part.lastIndexOf(':');
    if (at < 1) throw new Error('Write sizes like Half:120.00|Full:200.00');
    return { name: readText(zName)(part.slice(0, at).replace(/\\([\s\S])/g, '$1')), price: readRupees(part.slice(at + 1).trim()) };
  });
  if (sizes.length > 12) throw new Error('Use at most 12 sizes');
  if (new Set(sizes.map((s) => s.name)).size !== sizes.length) throw new Error('Two sizes have the same name');
  return sizes;
};
// empty: what a blank cell stores. Without it a blank cell leaves the item as it is.
const COLUMNS = [
  { key: 'code', head: 'Code', need: true, read: (t) => readText(zName)(t).toUpperCase(), write: (i) => i.code },
  { key: 'name', head: 'Name', need: true, read: readText(zName), write: (i) => i.name },
  { key: 'category', head: 'Category', need: true, read: readText(zName), write: (i, category) => category },
  { key: 'diet', head: 'Food type', read: readChoice({ veg: 'veg', nonveg: 'nonveg', egg: 'egg' }), write: (i) => i.diet },
  { key: 'price', head: 'Price', need: true, blankOk: true, read: readRupees, write: (i) => rupeeText(i.price) },
  { key: 'variants', head: 'Sizes', empty: [], read: readSizes, write: (i) => i.variants.map((v) => `${v.name.replace(/[\\|]/g, '\\$&')}:${rupeeText(v.price)}`).join('|') },
  { key: 'taxRate', head: 'Tax rate', read: (t) => readChoice(Object.fromEntries(TAX_RATES.map((n) => [String(n), n])))(t.replace(/\s*%$/, '')), write: (i) => i.taxRate },
  { key: 'taxType', head: 'Tax type', read: readChoice({ gst: 'GST', vat: 'VAT' }), write: (i) => i.taxType },
  { key: 'hsn', head: 'HSN or SAC', empty: '', read: readText(zText(12)), write: (i) => i.hsn },
  { key: 'station', head: 'Kitchen station', empty: '', read: readText(zText(40)), write: (i) => i.station },
  { key: 'description', head: 'Description', empty: '', read: readText(zText(400)), write: (i) => i.description },
  { key: 'available', head: 'On sale', read: readChoice(yesNo), write: (i) => (i.available ? 'yes' : 'no') },
  { key: 'online', head: 'Show online', read: readChoice(yesNo), write: (i) => (i.online ? 'yes' : 'no') },
];
const MAX_ROWS = 5000;

/** Checks a whole file against this outlet's menu. Nothing is written here. */
async function readMenu(outlet, text, session = null) {
  const { records, errors } = parseCsv(text);
  const plan = { errors, create: [], update: [], newCategories: [] };
  if (text.includes('\uFFFD')) errors.unshift({ line: 1, message: 'Some letters could not be read. Save the file as "CSV UTF-8" and try again' });
  if (errors.length) return plan;
  if (!records.length) errors.push({ line: 1, message: 'The file is empty' });
  if (records.length > MAX_ROWS + 1) errors.push({ line: records[MAX_ROWS + 1].line, message: `Import at most ${MAX_ROWS} items at a time` });
  if (errors.length) return plan;

  const [head, ...rows] = records;
  const names = head.cells.map((c) => c.trim().toLowerCase());
  while (names.length && !names.at(-1)) names.pop();
  const cols = names.map((n) => COLUMNS.find((c) => c.head.toLowerCase() === n));
  names.forEach((n, i) => {
    if (!cols[i]) errors.push({ line: head.line, message: n ? `"${n.slice(0, 40)}" is not a known column` : `Column ${i + 1} has no heading` });
    else if (names.indexOf(n) !== i) errors.push({ line: head.line, column: cols[i].head, message: 'This column appears twice' });
  });
  COLUMNS.filter((c) => c.need && !cols.includes(c)).forEach((c) => errors.push({ line: head.line, column: c.head, message: 'This column is missing' }));
  if (!rows.length) errors.push({ line: head.line, message: 'There are no items below the headings' });
  if (errors.length) return plan;

  // One after the other: a transaction cannot run two queries at once.
  const items = await Item.find({ outletId: outlet._id }, 'code station').session(session).lean();
  const categories = await Category.find({ outletId: outlet._id }, 'name').session(session).lean();
  const byCode = new Map(items.map((i) => [i.code.toUpperCase(), i]));
  const exact = new Map(categories.map((c) => [c.name, c.name]));
  const loose = new Map(categories.map((c) => [c.name.toLowerCase(), c.name]));
  const seen = new Map();
  for (const { line, cells } of rows) {
    const before = errors.length;
    const bad = (column, message) => errors.push({ line, column, message });
    const v = {};
    if (cells.slice(cols.length).some((c) => c.trim())) bad(undefined, `This row has more than ${cols.length} columns. Put quotes around text that contains commas`);
    cols.forEach((c, i) => {
      const raw = unguardCell((cells[i] ?? '').trim()).trim();
      if (!raw) {
        if (c.need && !c.blankOk) bad(c.head, 'Required');
        else if ('empty' in c) v[c.key] = c.empty;
        return;
      }
      try {
        v[c.key] = c.read(raw);
      } catch (e) {
        bad(c.head, e.message);
      }
    });
    if (v.price === undefined && !errors.slice(before).some((e) => ['Price', 'Sizes'].includes(e.column))) {
      if (v.variants?.length) v.price = v.variants[0].price;
      else bad('Price', 'Required, unless the item has sizes');
    }
    const old = byCode.get(v.code);
    if (v.station && !outlet.stations.includes(v.station) && old?.station !== v.station) bad('Kitchen station', `Use one of ${outlet.stations.join(', ')}, or leave it empty`);
    if (v.code) {
      if (seen.has(v.code)) bad('Code', `${v.code} is already used on line ${seen.get(v.code)}`);
      else seen.set(v.code, line);
    }
    if (errors.length > before) continue;
    const key = v.category.toLowerCase();
    if (!exact.has(v.category) && !loose.has(key)) {
      loose.set(key, v.category);
      plan.newCategories.push(v.category);
    }
    const { category, ...data } = v;
    plan[old ? 'update' : 'create'].push({ line, id: old?._id, category: exact.get(category) || loose.get(key), data });
  }
  return plan;
}

const csvBody = express.text({ type: 'text/csv', limit: '2mb' });
const csvText = (req) => (typeof req.body === 'string' && req.body ? req.body : fail(400, 'Choose a CSV file'));
const sendCsv = (res, name, rows) => res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` }).send(toCsv(rows));
const heads = COLUMNS.map((c) => c.head);

r.get('/menu/template', manager, (req, res) => {
  const station = req.outlet.stations[0];
  const sample = { diet: 'veg', variants: [], taxRate: req.outlet.defaultTaxRate, taxType: 'GST', hsn: '996331', station, available: true, online: true };
  sendCsv(res, 'menu-template.csv', [heads, ...[
    [{ ...sample, code: 'EX01', name: 'Example lentil soup', price: 14000, description: 'Slow cooked, mildly spiced' }, 'Example soups'],
    [{ ...sample, code: 'EX02', name: 'Example rice bowl', price: 12000, variants: [{ name: 'Half', price: 12000 }, { name: 'Full', price: 20000 }] }, 'Example bowls'],
  ].map(([item, category]) => COLUMNS.map((c) => c.write(item, category)))]);
});
r.get('/menu/export', manager, async (req, res) => {
  const [items, categories] = await Promise.all([Item.find({ outletId: req.outletId }).sort({ code: 1 }).lean(), Category.find({ outletId: req.outletId }, 'name').lean()]);
  const names = new Map(categories.map((c) => [String(c._id), c.name]));
  await audit(req, 'Menu exported', `${items.length} items`);
  sendCsv(res, `menu-${req.outlet.slug}-${istDate()}.csv`, [heads, ...items.map((i) => COLUMNS.map((c) => c.write(i, names.get(String(i.categoryId)))))]);
});
r.post('/menu/import/preview', manager, csvBody, async (req, res) => {
  const { errors, create, update, newCategories } = await readMenu(req.outlet, csvText(req));
  const show = (action) => ({ line, category, data }) => ({ line, action, code: data.code, name: data.name, category, price: data.price, variants: data.variants || [] });
  res.json({ errors, create: create.length, update: update.length, newCategories, rows: [...create.map(show('add')), ...update.map(show('update'))].sort((a, b) => a.line - b.line) });
});
r.post('/menu/import', manager, csvBody, async (req, res) => {
  const text = csvText(req);
  const done = await tx(async (s) => {
    const { errors, create, update, newCategories } = await readMenu(req.outlet, text, s);
    if (errors.length) fail(400, `Nothing was imported. ${errors.length} ${errors.length === 1 ? 'problem' : 'problems'} to fix, first on line ${errors[0].line}`);
    const last = await Category.findOne({ outletId: req.outletId }).sort({ sort: -1 }).session(s);
    if (newCategories.length) await Category.insertMany(newCategories.map((name, i) => ({ outletId: req.outletId, name, sort: (last?.sort ?? -1) + 1 + i })), { session: s });
    const ids = new Map((await Category.find({ outletId: req.outletId }, 'name').session(s).lean()).map((c) => [c.name, c._id]));
    if (create.length) {
      await Item.insertMany(create.map((x) => ({ taxRate: req.outlet.defaultTaxRate, ...x.data, categoryId: ids.get(x.category), outletId: req.outletId })), { session: s });
    }
    if (update.length) {
      await Item.bulkWrite(update.map((x) => ({ updateOne: { filter: { _id: x.id, outletId: req.outletId }, update: { $set: { ...x.data, categoryId: ids.get(x.category) } } } })), { session: s });
    }
    const items = await Item.find({ outletId: req.outletId }).session(s).lean();
    const problem = items.filter((i) => i.combo?.length).map((i) => comboProblem(i, items)).find(Boolean);
    if (problem) fail(400, `Nothing was imported. ${problem}`);
    await audit(req, 'Menu imported', `${create.length} added, ${update.length} updated, ${newCategories.length} new categories`, s);
    return { created: create.length, updated: update.length, categories: newCategories.length };
  });
  tell(req, '/items', '/categories');
  res.json(done);
});

/* ---- bulk edit ---- */
const zPrices = z.object({
  categoryId: zOptId, kind: z.enum(['percent', 'flat']), change: z.number().refine((n) => n !== 0, 'Enter an amount'),
  round: z.union([z.literal(0), z.literal(100), z.literal(500), z.literal(1000)]).default(0),
}).superRefine((b, ctx) => {
  if (b.kind === 'percent' && (b.change < -90 || b.change > 500)) ctx.addIssue({ code: 'custom', path: ['change'], message: 'Use a percentage between -90 and 500' });
  if (b.kind === 'flat' && (!Number.isInteger(b.change) || Math.abs(b.change) > 1e7)) ctx.addIssue({ code: 'custom', path: ['change'], message: 'Use a smaller amount' });
});
/** A price of zero stays zero: it marks a free item, or an item priced by size. */
const shiftPrice = (price, { kind, change, round }) => {
  if (!price) return price;
  const raw = kind === 'percent' ? (price * (10000 + Math.round(change * 100))) / 10000 : price + change;
  return Math.round(raw / (round || 1)) * (round || 1);
};
async function planPrices(req, b, session = null) {
  const items = await Item.find({ outletId: req.outletId, ...(b.categoryId ? { categoryId: b.categoryId } : {}) }, 'name code price variants').sort({ name: 1 }).session(session).lean();
  const rows = items.map((i) => ({
    _id: i._id, name: i.name, code: i.code, before: { price: i.price, variants: i.variants },
    after: { price: shiftPrice(i.price, b), variants: i.variants.map((v) => ({ name: v.name, price: shiftPrice(v.price, b) })) },
  }));
  const free = rows.find((x) => [x.after.price, ...x.after.variants.map((v) => v.price)].some((p, n) => p <= 0 && [x.before.price, ...x.before.variants.map((v) => v.price)][n] > 0));
  if (free) fail(400, `${free.name} would cost nothing. Use a smaller cut`);
  // Saving needs this back, so a stale preview or a second click cannot change prices twice.
  const check = createHash('sha256').update(JSON.stringify(rows.map((x) => [x._id, x.before, x.after]))).digest('hex');
  return { check, rows: rows.filter((x) => JSON.stringify(x.before) !== JSON.stringify(x.after)) };
}
r.post('/menu/prices/preview', manager, async (req, res) => res.json(await planPrices(req, parse(zPrices, req.body))));
r.post('/menu/prices', manager, async (req, res) => {
  const { check } = parse(z.object({ check: z.string().length(64) }), req.body);
  const b = parse(zPrices, req.body);
  const count = await tx(async (s) => {
    const plan = await planPrices(req, b, s);
    if (plan.check !== check) fail(409, 'The menu changed since this preview. Preview again');
    if (!plan.rows.length) fail(400, 'No price would change');
    await Item.bulkWrite(plan.rows.map((x) => ({ updateOne: { filter: { _id: x._id, outletId: req.outletId }, update: { $set: x.after } } })), { session: s });
    const where = b.categoryId ? (await Category.findOne({ _id: b.categoryId, outletId: req.outletId }).session(s))?.name : 'all categories';
    await audit(req, 'Prices changed', `${plan.rows.length} items in ${where}: ${b.change > 0 ? '+' : ''}${b.kind === 'percent' ? `${b.change}%` : rupeeText(b.change)}`, s);
    return plan.rows.length;
  });
  tell(req, '/items');
  res.json({ count });
});
r.post('/menu/availability', manager, async (req, res) => {
  const b = parse(z.object({ itemIds: z.array(zId).min(1, 'Choose at least one item').max(MAX_ROWS), available: z.boolean() }), req.body);
  const out = await Item.updateMany({ outletId: req.outletId, _id: { $in: b.itemIds }, available: !b.available }, { $set: { available: b.available } });
  await audit(req, b.available ? 'Items put on sale' : 'Items marked sold out', `${out.modifiedCount} items`);
  tell(req, '/items');
  res.json({ count: out.modifiedCount });
});

/* ---- menu schedules (IST). Create, edit and delete are in routes/resources.js ---- */
export function inWindow({ days, from, to }, at) {
  const ist = new Date(at.getTime() + 330 * 60000);
  const day = ist.getUTCDay();
  const now = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [a, b] = [minutes(from), minutes(to)];
  if (a < b) return days.includes(day) && now >= a && now < b;
  // Past midnight the window still belongs to the day it started on.
  return (days.includes(day) && now >= a) || (days.includes((day + 6) % 7) && now < b);
}
/** Category ids that a schedule keeps off the menu at this moment. A category in no active schedule is always open. */
export async function closedCategories(outlet, at = new Date(), session = null) {
  const list = await MenuSchedule.find({ outletId: outlet, active: true }).session(session).lean();
  const open = new Set(list.filter((x) => inWindow(x, at)).flatMap((x) => x.categoryIds.map(String)));
  return new Set(list.flatMap((x) => x.categoryIds.map(String)).filter((id) => !open.has(id)));
}
r.get('/menu-schedules/open', async (req, res) => {
  const at = new Date();
  const [closed, categories] = await Promise.all([closedCategories(req.outletId, at), Category.find({ outletId: req.outletId }, '_id').lean()]);
  res.json({ at, open: categories.map((c) => String(c._id)).filter((id) => !closed.has(id)), closed: [...closed] });
});

/* ---- setup checklist ---- */
const STEPS = ['tax', 'tables', 'menu', 'staff', 'upi', 'printer'];
r.get('/setup/checklist', manager, async (req, res) => {
  const o = req.outlet;
  const [tables, items, staff, state] = await Promise.all([
    Table.countDocuments({ outletId: o._id }), Item.countDocuments({ outletId: o._id }),
    User.countDocuments({ outletIds: o._id, active: true, role: { $ne: 'owner' } }), SetupState.findOne({ outletId: o._id }).lean(),
  ]);
  const found = {
    tax: [Boolean(o.gstin), o.gstin ? `GSTIN ${o.gstin}${o.fssai ? '' : '. FSSAI licence is still empty'}` : 'No GSTIN yet, so bills are not tax invoices'],
    tables: [tables > 0, `${tables} added`], menu: [items > 0, `${items} items`], staff: [staff > 0, `${staff} besides the owner`],
    upi: [Boolean(o.upiId), o.upiId || 'No UPI ID yet, so bills have no payment QR'],
    printer: [Boolean(state?.printerCheckedAt), state?.printerCheckedAt ? `Checked by ${state.printerCheckedBy} on ${istDate(state.printerCheckedAt)}` : 'No test page confirmed yet'],
  };
  const steps = STEPS.map((key) => ({ key, done: found[key][0], detail: found[key][1], skipped: !found[key][0] && Boolean(state?.skipped.includes(key)) }));
  res.json({ steps, left: steps.filter((x) => !x.done && !x.skipped).length });
});
r.post('/setup/checklist/skip', manager, async (req, res) => {
  const b = parse(z.object({ key: z.enum(STEPS), skipped: z.boolean() }), req.body);
  await SetupState.updateOne({ outletId: req.outletId }, { [b.skipped ? '$addToSet' : '$pull']: { skipped: b.key } }, { upsert: true });
  tell(req, '/setup/checklist');
  res.json({ ok: true });
});
r.post('/setup/printer-checked', manager, async (req, res) => {
  await SetupState.updateOne({ outletId: req.outletId }, { $set: { printerCheckedAt: new Date(), printerCheckedBy: req.user.name } }, { upsert: true });
  await audit(req, 'Printer checked');
  tell(req, '/setup/checklist');
  res.json({ ok: true });
});

/* ---- shifts ---- */
const GRACE = 10;
/** Compares one shift with that day's clock times. Differences of 10 minutes or less are ignored. */
export function shiftMarks(shift, attendance, onLeave, now = new Date()) {
  if (onLeave) return { state: 'leave' };
  const start = dayStart(shift.date).getTime() + minutes(shift.from) * 60000;
  const end = dayStart(shift.date).getTime() + (minutes(shift.to) + (shift.to <= shift.from ? 1440 : 0)) * 60000;
  const over = (ms) => (Math.floor(ms / 60000) > GRACE ? Math.floor(ms / 60000) : 0);
  if (!attendance?.inAt) return { state: now.getTime() >= end ? 'missed' : over(now.getTime() - start) ? 'notin' : 'planned' };
  const { inAt, outAt, breaks } = attendance;
  return { state: 'worked', inAt, outAt, ...(breaks?.length ? { breaks } : {}), late: over(inAt.getTime() - start), early: over(start - inAt.getTime()), leftEarly: outAt ? over(end - outAt.getTime()) : 0 };
}
async function shiftsBetween(outlet, from, to, userId) {
  const who = { outletId: outlet, ...(userId ? { userId } : {}) };
  const date = { $gte: from, $lte: to };
  const [shifts, marks, leave] = await Promise.all([
    Shift.find({ ...who, date }).sort({ date: 1 }).lean(), Attendance.find({ ...who, date }).lean(),
    Leave.find({ ...who, status: 'approved', from: { $lte: to }, to: { $gte: from } }, 'userId from to').lean(),
  ]);
  const same = (a, b) => String(a.userId) === String(b.userId);
  return {
    leave,
    shifts: shifts.map((x) => ({ ...x, marks: shiftMarks(x, marks.find((m) => same(m, x) && m.date === x.date), leave.some((l) => same(l, x) && l.from <= x.date && l.to >= x.date)) })),
  };
}
const zWeek = z.object({ from: zDate });
r.get('/roster', manager, async (req, res) => {
  const { from } = parse(zWeek, req.query);
  const [team, week] = await Promise.all([User.find({ outletIds: req.outletId, active: true }, 'name role').sort({ name: 1 }).lean(), shiftsBetween(req.outletId, from, addDays(from, 6))]);
  res.json({ team, ...week });
});
r.put('/roster', manager, async (req, res) => {
  const b = parse(z.object({ userId: zId, date: zDate, from: zClock, to: zClock, note: zText(200).default('') }).refine((x) => x.from !== x.to, 'The shift must end at a different time'), req.body);
  if (!(await User.exists({ _id: b.userId, outletIds: req.outletId, active: true }))) fail(404, 'Staff member not found');
  if (await Leave.exists({ outletId: req.outletId, userId: b.userId, status: 'approved', from: { $lte: b.date }, to: { $gte: b.date } })) fail(409, 'This person is on leave that day');
  const { userId, date, ...set } = b;
  const doc = await Shift.findOneAndUpdate({ outletId: req.outletId, userId, date }, { $set: set }, { upsert: true, returnDocument: 'after' });
  tell(req, '/roster', '/my/shifts');
  res.json(doc);
});
r.delete('/roster/:id', manager, async (req, res) => {
  if (!(await Shift.findOneAndDelete({ _id: idParam(req), outletId: req.outletId }))) fail(404, 'Shift not found');
  tell(req, '/roster', '/my/shifts');
  res.json({ ok: true });
});
r.post('/roster/copy', manager, async (req, res) => {
  const { from } = parse(zWeek, req.body);
  const [last, team, { leave }] = await Promise.all([
    Shift.find({ outletId: req.outletId, date: { $gte: addDays(from, -7), $lt: from } }).lean(),
    User.find({ outletIds: req.outletId, active: true }, '_id').lean(), shiftsBetween(req.outletId, from, addDays(from, 6)),
  ]);
  const here = new Set(team.map((u) => String(u._id)));
  const next = last.map((x) => ({ ...x, date: addDays(x.date, 7) }))
    .filter((x) => here.has(String(x.userId)) && !leave.some((l) => String(l.userId) === String(x.userId) && l.from <= x.date && l.to >= x.date));
  if (!next.length) fail(400, 'There are no shifts to copy from the week before');
  // Days that already have a shift keep it.
  const out = await Shift.bulkWrite(next.map((x) => ({ updateOne: { filter: { outletId: req.outletId, userId: x.userId, date: x.date }, update: { $setOnInsert: { from: x.from, to: x.to, note: x.note } }, upsert: true } })));
  tell(req, '/roster', '/my/shifts');
  res.json({ count: out.upsertedCount });
});

/* ---- leave ---- */
const leaveChanged = (req) => tell(req, '/leave', '/my/leave', '/my/shifts', '/roster', '/attendance', '/payroll');
r.get('/leave', manager, async (req, res) => {
  res.json(await Leave.find({ outletId: req.outletId }, '-filled').sort({ createdAt: -1 }).limit(300).lean());
});
/** Pay depends on leave, so nobody decides their own and only the owner decides for managers. */
async function decidable(req, session) {
  const leave = await Leave.findOne({ _id: idParam(req), outletId: req.outletId }).session(session);
  if (!leave) fail(404, 'Leave request not found');
  if (req.user.role !== 'owner') {
    if (String(leave.userId) === String(req.user._id)) fail(403, 'Someone else must decide your leave');
    const who = await User.findById(leave.userId, 'role').session(session);
    if (who && isManager(who)) fail(403, 'Only the owner can decide leave for managers');
  }
  return leave;
}
r.post('/leave/:id/decide', manager, async (req, res) => {
  const b = parse(z.object({ decision: z.enum(['paid', 'unpaid', 'declined']), answer: zText(200).default('') }), req.body);
  const doc = await tx(async (s) => {
    const l = await decidable(req, s);
    if (l.status !== 'pending') fail(409, `This request is already ${l.status}`);
    const approved = b.decision !== 'declined';
    Object.assign(l, { status: approved ? 'approved' : 'declined', answer: b.answer, decidedBy: req.user.name, decidedAt: new Date() });
    if (approved) {
      l.paid = b.decision === 'paid';
      const marks = await Attendance.find({ outletId: req.outletId, userId: l.userId, date: { $gte: l.from, $lte: l.to } }).session(s).lean();
      for (let date = l.from; date <= l.to; date = addDays(date, 1)) {
        const m = marks.find((x) => x.date === date);
        // Days already worked and weekly offs stay as they are.
        if (!m?.inAt && m?.status !== 'off') l.filled.push({ date, was: m?.status });
      }
      if (l.filled.length) {
        await Attendance.bulkWrite(l.filled.map(({ date }) => ({
          updateOne: { filter: { outletId: req.outletId, userId: l.userId, date }, update: { $set: { status: l.paid ? 'leave' : 'absent' } }, upsert: true },
        })), { session: s });
      }
    }
    await l.save({ session: s });
    await audit(req, approved ? 'Leave approved' : 'Leave declined', `${l.name}, ${l.from} to ${l.to}${approved ? `, ${b.decision}` : ''}`, s);
    return l;
  });
  leaveChanged(req);
  res.json(doc);
});
r.post('/leave/:id/withdraw', manager, async (req, res) => {
  const doc = await tx(async (s) => {
    const l = await decidable(req, s);
    if (l.status !== 'approved') fail(409, 'Only approved leave can be taken back');
    const status = l.paid ? 'leave' : 'absent';
    for (const { date, was } of l.filled) {
      const key = { outletId: req.outletId, userId: l.userId, date, status, inAt: null };
      if (was) await Attendance.updateOne(key, { $set: { status: was } }, { session: s });
      else await Attendance.deleteOne(key, { session: s });
    }
    Object.assign(l, { status: 'cancelled', filled: [], decidedBy: req.user.name, decidedAt: new Date() });
    await l.save({ session: s });
    await audit(req, 'Leave taken back', `${l.name}, ${l.from} to ${l.to}`, s);
    return l;
  });
  leaveChanged(req);
  res.json(doc);
});

/* ---- my own shifts, leave and payslips: every role ---- */
r.get('/my/shifts', async (req, res) => {
  const { from } = parse(zWeek, req.query);
  res.json(await shiftsBetween(req.outletId, from, addDays(from, 6), req.user._id));
});
r.get('/my/leave', async (req, res) => {
  res.json(await Leave.find({ outletId: req.outletId, userId: req.user._id }, '-filled').sort({ createdAt: -1 }).limit(100).lean());
});
r.post('/my/leave', async (req, res) => {
  const b = parse(z.object({ from: zDate, to: zDate, reason: zName.max(300) }).refine((x) => x.from <= x.to, 'The first day must come before the last day'), req.body);
  if (b.from < addDays(istDate(), -30)) fail(400, 'Leave can start at most 30 days ago');
  if (b.from > addDays(istDate(), 365)) fail(400, 'Leave can start at most a year from now');
  if (addDays(b.from, 59) < b.to) fail(400, 'Ask for at most 60 days at a time');
  const mine = { outletId: req.outletId, userId: req.user._id };
  if (await Leave.exists({ ...mine, status: { $in: ['pending', 'approved'] }, from: { $lte: b.to }, to: { $gte: b.from } })) fail(409, 'You already asked for leave on some of these days');
  const doc = await Leave.create({ ...b, ...mine, name: req.user.name });
  leaveChanged(req);
  res.status(201).json(doc);
});
r.post('/my/leave/:id/cancel', async (req, res) => {
  const doc = await Leave.findOneAndUpdate({ _id: idParam(req), outletId: req.outletId, userId: req.user._id, status: 'pending' }, { $set: { status: 'cancelled' } }, { returnDocument: 'after' });
  if (!doc) fail(409, 'Only a request that is still waiting can be cancelled');
  leaveChanged(req);
  res.json(doc);
});
r.get('/my/payslips', async (req, res) => {
  res.json(await Payslip.find({ outletId: req.outletId, userId: req.user._id }).sort({ month: -1 }).limit(60).lean());
});

/* ---- backup ---- */
const PRIVATE = /password|passwd|secret|token|hash|credential|signature|^(otp|pin|salt|endpoint)$|(api|auth|private|public|access|webhook|signing|encryption|merchant|session|request)_?key/i;
/** Drops anything that looks like a credential, at any depth, whichever module stored it. */
export function withoutSecrets(v) {
  if (Array.isArray(v)) return v.map(withoutSecrets);
  if (Buffer.isBuffer(v)) return v.toString('base64');
  if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !PRIVATE.test(k)).map(([k, x]) => [k, withoutSecrets(x)]));
  }
  return v;
}
async function* list(cursor) {
  let first = true;
  yield '[';
  for await (const doc of cursor) {
    yield `${first ? '' : ',\n'}${JSON.stringify(withoutSecrets(doc))}`;
    first = false;
  }
  yield ']';
}
async function* backup(outlet) {
  const id = outlet._id;
  yield `{"app":"Tablekart","version":1,"exportedAt":${JSON.stringify(new Date())},\n"outlet":${JSON.stringify(withoutSecrets(await Outlet.findById(id).lean()))},\n"staff":`;
  yield* list(User.find({ outletIds: id }, 'name loginId role phone salary active outletIds createdAt').lean().cursor());
  yield ',\n"counters":';
  yield* list(Counter.find({ _id: { $regex: String(id) } }).lean().cursor());
  yield ',\n"records":{';
  let first = true;
  // Every outlet-scoped model is included, so records added by other modules are never forgotten.
  for (const Model of Object.values(models).filter((m) => m.schema.path('outletId')).sort((a, b) => a.modelName.localeCompare(b.modelName))) {
    yield `${first ? '' : ','}\n${JSON.stringify(Model.modelName)}:`;
    first = false;
    yield* list(Model.find({ outletId: id }).lean().cursor({ batchSize: 500 }));
  }
  // A file without this last line was cut short.
  yield '},\n"complete":true}\n';
}
r.get('/backup', allow(), async (req, res) => {
  // Recorded first, so a download that is cut short is still on record.
  await audit(req, 'Backup downloaded');
  res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="backup-${req.outlet.slug}-${istDate()}.json"` });
  try {
    await pipeline(Readable.from(backup(req.outlet)), res);
  } catch (e) {
    // Headers are gone by now. The broken connection tells the browser the download failed.
    if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(e);
  }
});

export default r;
