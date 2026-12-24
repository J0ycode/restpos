import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import { isDuplicate, sql, transaction } from './db.js';
import { AuditLog, EndedSession, Outlet, User } from './models.js';

const scryptAsync = promisify(scrypt);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const fail = (status, message) => {
  throw new HttpError(status, message);
};

/* ---- time: every business date is Indian Standard Time ---- */
export const istDate = (d = new Date()) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
export const dayStart = (s) => new Date(`${s}T00:00:00+05:30`);
export const dayEnd = (s) => new Date(dayStart(s).getTime() + 86400000);

/* ---- validation ---- */
// Stored ids are small letters, and the database compares them exactly.
export const zId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id').toLowerCase();
export const zOptId = z.preprocess((v) => (v === '' ? null : v), zId.nullish());
export const zMoney = z.number().int().min(0).max(1e10);
export const zText = (max = 120) => z.string().trim().max(max);
export const zName = z.string().trim().min(1, 'Required').max(120);
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');
export const zPast = zDate.refine((s) => s <= istDate(), 'Choose today or an earlier date');
export const zPhone = z.string().trim().regex(/^[+\d][\d ]{6,15}$/, 'Enter a valid phone number');
export function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const i = r.error.issues[0];
  const field = String(i.path.findLast((k) => typeof k === 'string') || 'value').replace(/([A-Z])/g, ' $1').toLowerCase();
  if (i.code === 'too_small' && i.origin === 'array' && /^Too small/.test(i.message)) return fail(400, `Add at least one of these: ${field}`);
  if (i.code === 'too_small' && i.origin === 'number') return fail(400, `The ${field} is too small`);
  if (i.code === 'too_big') return fail(400, `The ${field} is too ${i.origin === 'string' ? 'long' : 'large'}`);
  if (/^Invalid (input|option)/.test(i.message)) return fail(400, `Check the ${field}`);
  return fail(400, i.path.length ? `${field[0].toUpperCase()}${field.slice(1)}: ${i.message}` : i.message);
}
export const idParam = (req, key = 'id') => parse(zId, req.params[key]);

/** For addresses that programs use with a secret key. Only refused requests count, so real traffic is never slowed. */
export const badKeyLimit = () => rateLimit({ windowMs: 60000, limit: 120, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many failed requests. Try again in a minute.' } });

/* ---- passwords and sessions ---- */
export async function hashPassword(pw) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(pw, salt, 64)).toString('hex')}`;
}
export async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scryptAsync(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}
export const token = (bytes = 18) => randomBytes(bytes).toString('base64url');
export const sign = (secret, raw) => createHmac('sha256', secret).update(raw).digest('hex');
export function validSignature(secret, raw, given) {
  const a = Buffer.from(sign(secret, raw));
  const b = Buffer.from(String(given || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

const COOKIE = 'tablekart';
const cookieOpts = { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/' };
export function startSession(res, user, weak = false) {
  const t = jwt.sign({ sub: String(user._id), v: user.tokenVersion, sid: token(), ...(weak && { weak }) }, config.jwtSecret, { expiresIn: '16h', algorithm: 'HS256' });
  res.cookie(COOKIE, t, { ...cookieOpts, maxAge: 16 * 3600 * 1000 });
}
function readSession(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  try {
    return jwt.verify(raw || '', config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
}
/** Ends this sign-in only, so the same person stays signed in on other devices. A copied cookie stops working too. */
export async function endSession(req, res) {
  res.clearCookie(COOKIE, cookieOpts);
  const claims = readSession(req);
  if (claims?.sid) await EndedSession.updateOne({ _id: claims.sid }, { expiresAt: new Date(claims.exp * 1000) }, { upsert: true });
}

export async function requireUser(req, _res, next) {
  const claims = readSession(req);
  if (!claims) fail(401, 'Please sign in');
  const [user, ended] = await Promise.all([User.findById(claims.sub), claims.sid && EndedSession.exists({ _id: claims.sid })]);
  if (!user?.active || user.tokenVersion !== claims.v || ended) fail(401, 'Please sign in');
  // On a live site, a short password opens nothing except the screen that replaces it.
  if (claims.weak && !['/me', '/me/password'].includes(req.path)) fail(403, 'Choose a longer password first');
  req.mustChange = !!claims.weak;
  req.user = user;
  req.sessionId = claims.sid;
  next();
}
/** Owners reach every outlet. Everyone else only the outlets they are assigned to. */
export const canUseOutlet = (user, id) => user.role === 'owner' || user.outletIds.some((o) => String(o) === String(id));
export async function requireOutlet(req, _res, next) {
  const id = parse(zId, req.get('x-outlet') || req.query.outlet);
  if (!canUseOutlet(req.user, id)) fail(403, 'You do not have access to this outlet');
  req.outlet = await Outlet.findById(id);
  if (!req.outlet) fail(404, 'Outlet not found');
  req.outletId = req.outlet._id;
  next();
}
export const allow = (...roles) => (req, _res, next) => {
  if (req.user.role !== 'owner' && !roles.includes(req.user.role)) fail(403, 'Your role does not allow this');
  next();
};
export const isManager = (user) => ['owner', 'manager'].includes(user.role);

/* ---- database helpers ---- */
/** Runs fn in one transaction. All of fn runs again if another request changed the same rows first. */
export async function tx(fn) {
  try {
    return await transaction(fn);
  } catch (e) {
    // Another request may have added the same record after this one began. A second run sees that record.
    if (!isDuplicate(e)) throw e;
    return transaction(fn);
  }
}
export async function nextSeq(key, session) {
  const [c] = await sql(
    'INSERT INTO counters ("_id", "seq") VALUES ($1, 1) ON CONFLICT ("_id") DO UPDATE SET "seq" = counters."seq" + 1 RETURNING "seq"',
    [key], session,
  );
  return c.seq;
}
export const audit = (req, action, detail = '', session = undefined) =>
  AuditLog.create([{ outletId: req.outletId, by: req.user.name, action, detail }], { session });

/* ---- live updates (server-sent events) ---- */
const streams = new Map();
export function openStream(req, res) {
  const key = String(req.outletId);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  if (!streams.has(key)) streams.set(key, new Set());
  streams.get(key).add(res);
  // Someone signed out of their account or removed from the outlet must stop receiving updates.
  const beat = setInterval(async () => {
    const user = await User.findById(req.user._id).catch(() => req.user);
    const ended = req.sessionId && (await EndedSession.exists({ _id: req.sessionId }).catch(() => null));
    if (ended || !user?.active || user.tokenVersion !== req.user.tokenVersion || !canUseOutlet(user, key)) return res.end();
    return res.write(': ping\n\n');
  }, 25000);
  req.on('close', () => {
    clearInterval(beat);
    streams.get(key)?.delete(res);
  });
}
export function publish(outletId, kind, data = {}) {
  for (const res of streams.get(String(outletId)) || []) res.write(`data: ${JSON.stringify({ kind, ...data })}\n\n`);
}
export function closeStreams() {
  for (const set of streams.values()) for (const res of set) res.end();
}
