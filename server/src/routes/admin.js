import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { TAX_RATES } from '../../../shared/billing.js';
import { config } from '../config.js';
import {
  allow, audit, canUseOutlet, checkPassword, endSession, fail, hashPassword, idParam, openStream, parse, requireOutlet, requireUser, startSession, token, zId, zMoney, zName, zText,
} from '../lib.js';
import { Outlet, User } from '../models.js';
import { zLoginId } from '../services/login-ids.js';
import { razorpayReady } from '../services/razorpay.js';
import { ordersReady } from '../services/whatsapp.js';

const r = Router();
const loginLimit = rateLimit({ windowMs: 15 * 60000, limit: 20, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again in 15 minutes.' } });
// Guesses at one account from many networks. High enough that a guesser cannot easily lock staff out.
const accountLimit = rateLimit({
  windowMs: 15 * 60000, limit: 50, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts for this login ID. Try again in 15 minutes.' },
  keyGenerator: (req) => String(req.body?.loginId ?? '').trim().toLowerCase().slice(0, 120),
});
const zPassword = z.string().min(10, 'Use at least 10 characters').max(200);
const dummyHash = await hashPassword(token());

const profile = async (user, mustChange = false) => ({
  mustChange, connections: { pay: razorpayReady(), whatsapp: ordersReady() },
  user: { _id: user._id, name: user.name, loginId: user.loginId, role: user.role },
  outlets: await Outlet.find(user.role === 'owner' ? {} : { _id: { $in: user.outletIds } }).sort({ name: 1 }).lean(),
});

r.post('/login', loginLimit, accountLimit, async (req, res) => {
  const b = parse(z.object({ loginId: z.string().trim().toLowerCase().max(120), password: z.string().max(200) }), req.body);
  const user = await User.findOne({ loginId: b.loginId, active: true }).select('+passwordHash');
  // Always do the hash work, so timing does not reveal which login IDs exist.
  const ok = await checkPassword(b.password, user?.passwordHash || dummyHash);
  if (!user || !ok) fail(401, 'Wrong login ID or password');
  const weak = config.production && !config.shortPasswords && b.password.length < 10;
  startSession(res, user, weak);
  res.json(await profile(user, weak));
});
r.post('/logout', async (req, res) => {
  await endSession(req, res);
  res.json({ ok: true });
});
r.get('/me', requireUser, async (req, res) => res.json(await profile(req.user, req.mustChange)));
r.post('/me/password', requireUser, loginLimit, async (req, res) => {
  const b = parse(z.object({ current: z.string().max(200), next: zPassword }), req.body);
  const user = await User.findById(req.user._id).select('+passwordHash');
  if (!(await checkPassword(b.current, user.passwordHash))) fail(400, 'Your current password is wrong');
  user.passwordHash = await hashPassword(b.next);
  user.tokenVersion += 1;
  await user.save();
  startSession(res, user);
  res.json({ ok: true });
});
r.get('/events', requireUser, requireOutlet, openStream);

/* ---- outlets ---- */
const pct = z.number().min(0).max(100);
const zOutlet = z.object({
  name: zName, code: z.string().trim().regex(/^[A-Z0-9]{1,4}$/, 'Use 1 to 4 capital letters or digits'),
  slug: z.string().trim().regex(/^[a-z0-9-]{3,40}$/, 'Use small letters, digits and dashes'),
  address: zText(300).optional(), phone: zText(20).optional(), gstin: z.union([z.literal(''), z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]{3}$/, 'Enter the 15-character GSTIN from your certificate')]).optional(), fssai: zText(14).optional(),
  upiId: z.union([z.literal(''), z.string().trim().regex(/^[\w.-]{2,}@[a-zA-Z]{2,}$/, 'Enter a valid UPI ID')]).optional(), footer: zText(200).optional(),
  taxInclusive: z.boolean().default(false), defaultTaxRate: z.number().refine((n) => TAX_RATES.includes(n), 'Unknown tax rate').default(5),
  servicePct: pct.default(0), packagingFee: zMoney.default(0), deliveryFee: zMoney.default(0),
  markup: z.object({ pickup: pct.default(0), delivery: pct.default(0), aggregator: pct.default(0) }).default({ pickup: 0, delivery: 0, aggregator: 0 }),
  maxCashierDiscount: pct.default(10), pointsPer100: z.number().min(0).max(100).default(1), pointValue: z.number().int().min(1).max(10000).default(100),
  // Only printers on the restaurant's own network.
  printers: z.array(z.object({
    _id: zId.optional(), name: zName, use: zName, width: z.union([z.literal(48), z.literal(32)]).default(48),
    host: z.string().trim().regex(/^(127\.\d{1,3}|10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(:91\d\d)?$/, 'Use the printer’s network address, such as 192.168.1.50'),
  })).max(20).default([]),
  webOrdering: z.boolean().default(true), stations: z.array(zName).min(1).max(12).default(['Kitchen']),
});
r.post('/outlets', requireUser, allow(), async (req, res) => {
  const o = await Outlet.create(parse(zOutlet, req.body));
  req.outletId = o._id;
  await audit(req, 'Outlet created', o.name);
  res.status(201).json(o);
});
r.patch('/outlets/:id', requireUser, allow('manager'), async (req, res) => {
  const id = idParam(req);
  if (!canUseOutlet(req.user, id)) fail(403, 'You do not have access to this outlet');
  const parsed = parse(zOutlet.partial(), req.body);
  const data = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in req.body));
  const before = await Outlet.findById(id).lean();
  if (!before) fail(404, 'Outlet not found');
  const changed = Object.keys(data).filter((k) => JSON.stringify(before[k] ?? '') !== JSON.stringify(data[k]));
  if (req.user.role !== 'owner' && changed.some((k) => ['upiId', 'gstin'].includes(k))) fail(403, 'Only the owner can change the UPI ID or GSTIN');
  const o = await Outlet.findByIdAndUpdate(id, { $set: data }, { returnDocument: 'after' });
  req.outletId = o._id;
  if (changed.length) await audit(req, 'Settings changed', changed.map((k) => `${k}: ${JSON.stringify(before[k] ?? '')} to ${JSON.stringify(data[k])}`).join(', ').slice(0, 1000));
  res.json(o);
});
r.post('/outlets/:id/secret', requireUser, allow(), async (req, res) => {
  const secret = token(32);
  const o = await Outlet.findByIdAndUpdate(idParam(req), { integrationSecret: secret });
  if (!o) fail(404, 'Outlet not found');
  req.outletId = o._id;
  await audit(req, 'Delivery platform secret replaced');
  res.json({ secret });
});

/* ---- staff accounts ---- */
const zUser = z.object({
  name: zName, loginId: zLoginId, role: z.enum(['owner', 'manager', 'cashier', 'captain', 'kitchen']), outletIds: z.array(zId).max(200).default([]),
  phone: zText(20).optional(), salary: zMoney.default(0), active: z.boolean().default(true), password: zPassword.optional(),
});
const guard = async (req, data, target) => {
  if (req.user.role === 'owner') return;
  // Managers handle floor staff at their own outlets only.
  const high = ['owner', 'manager'];
  if (high.includes(data.role) || (target && high.includes(target.role))) fail(403, 'Only the owner can manage managers and owners');
  if ((data.outletIds || []).some((o) => !canUseOutlet(req.user, o))) fail(403, 'You do not have access to that outlet');
  if (target && !target.outletIds.length) fail(403, 'This person has no outlet yet. Ask the owner.');
  if (target && !target.outletIds.every((o) => canUseOutlet(req.user, o))) fail(403, 'This person also works at another outlet. Ask the owner.');
};
r.get('/staff', requireUser, requireOutlet, allow('manager'), async (req, res) => {
  const owner = req.user.role === 'owner';
  const team = await User.find(owner ? {} : { outletIds: req.outletId }).sort({ name: 1 }).lean();
  // Managers see pay only for the staff they manage.
  res.json(team.map((u) => (owner || !['owner', 'manager'].includes(u.role) ? u : { ...u, salary: undefined })));
});
r.post('/staff', requireUser, requireOutlet, allow('manager'), async (req, res) => {
  const { password, ...data } = parse(zUser, req.body);
  if (!password) fail(400, 'Set a password');
  await guard(req, data);
  if (data.role !== 'owner' && !data.outletIds.length) fail(400, 'Choose at least one outlet');
  const u = await User.create({ ...data, passwordHash: await hashPassword(password) });
  await audit(req, 'Staff added', `${u.name} (${u.role})`);
  res.status(201).json({ ...u.toObject(), passwordHash: undefined });
});
r.patch('/staff/:id', requireUser, requireOutlet, allow('manager'), async (req, res) => {
  const { password, ...parsed } = parse(zUser.partial(), req.body);
  const data = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in req.body));
  const u = await User.findById(idParam(req));
  if (!u) fail(404, 'Staff member not found');
  await guard(req, data, u);
  if ((data.outletIds || data.role) && (data.role || u.role) !== 'owner' && !(data.outletIds || u.outletIds).length) fail(400, 'Choose at least one outlet');
  const losesOwner = u.role === 'owner' && u.active && ((data.role && data.role !== 'owner') || data.active === false);
  if (losesOwner && (await User.countDocuments({ role: 'owner', active: true })) < 2) fail(409, 'There must be at least one owner');
  if (password) u.passwordHash = await hashPassword(password);
  if (password || data.active === false || (data.role && data.role !== u.role)) u.tokenVersion += 1;
  Object.assign(u, data);
  await u.save();
  await audit(req, 'Staff changed', u.name);
  res.json({ ...u.toObject(), passwordHash: undefined });
});

export default r;
