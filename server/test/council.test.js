import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
let rs, server, base, M, main, naan;
const jars = {};

async function call(role, method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(main?._id || '') }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const login = async (role) => (await call('nobody', 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD })).cookie.split(';')[0];
const sale = (qty) => ({ type: 'pickup', clientId: randomUUID(), lines: [{ itemId: String(naan._id), qty }] });
const cash = (o) => ({ payments: [{ mode: 'cash', amount: o.totals.total }] });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URL = rs.getUri('test');
  process.env.JWT_SECRET = 'x'.repeat(40);
  await mongoose.connect(process.env.MONGO_URL);
  M = await import('../src/models.js');
  await (await import('../src/seed.js')).seed(PASSWORD);
  server = (await import('../src/app.js')).createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  naan = await M.Item.findOne({ outletId: main._id, code: 'BR02' });
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) jars[role] = await login(role);
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('a cashier counts the drawer without seeing what it should hold', async () => {
  await ok('cashier', 'POST', '/register/open', { openingCash: 100000 });
  const o = await ok('cashier', 'POST', '/orders', sale(5));
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o));
  const { current } = await ok('cashier', 'GET', '/register');
  assert.equal(current.openingCash, 100000);
  assert.ok(!('expectedCash' in current) && !('moves' in current));
  assert.equal((await ok('manager', 'GET', '/register')).current.expectedCash, 100000 + o.totals.total);
  // Trying amounts to find the total leaves a record.
  assert.equal((await call('cashier', 'POST', '/register/payout', { amount: 9e8, category: 'Probe' })).status, 400);
  assert.equal(await M.AuditLog.countDocuments({ action: 'Cash payment refused' }), 1);
});

test('cash to the bank or added is not an expense', async () => {
  const held = async () => (await ok('manager', 'GET', '/register')).current.expectedCash;
  const start = await held();
  const spent = await M.Expense.countDocuments();
  assert.equal((await call('cashier', 'POST', '/register/move', { kind: 'bank', amount: 100 })).status, 403);
  assert.equal((await call('manager', 'POST', '/register/move', { kind: 'bank', amount: start + 1 })).status, 400);
  await ok('manager', 'POST', '/register/move', { kind: 'bank', amount: 50000, note: 'Evening deposit' });
  await ok('manager', 'POST', '/register/move', { kind: 'add', amount: 20000 });
  assert.equal(await held(), start - 30000);
  assert.equal(await M.Expense.countDocuments(), spent);
});

test('the note count must match, and the difference shows after closing', async () => {
  const expected = (await ok('manager', 'GET', '/register')).current.expectedCash;
  const notes = [{ value: 500, count: 1 }, { value: 100, count: 2 }];
  assert.equal((await call('cashier', 'POST', '/register/close', { countedCash: 70000, notes, coins: 700 })).status, 400);
  assert.equal((await call('cashier', 'POST', '/register/close', { countedCash: 200000, notes: [{ value: 2000, count: 1 }] })).status, 400);
  const closed = await ok('cashier', 'POST', '/register/close', { countedCash: 70700, notes, coins: 700 });
  assert.deepEqual([closed.expectedCash, closed.countedCash, closed.notes, closed.coins], [expected, 70700, notes, 700]);
  assert.equal((await call('manager', 'POST', '/register/move', { kind: 'add', amount: 100 })).status, 409);
});

test('split shifts: clocking in again keeps the time away as a break', async () => {
  const user = await M.User.findOne({ role: 'captain' });
  const ago = (h) => new Date(Date.now() - h * 3600000);
  const { istDate } = await import('../src/lib.js');
  const row = await M.Attendance.create({ outletId: main._id, userId: user._id, date: istDate(), status: 'present', inAt: ago(6), outAt: ago(3) });
  const both = await Promise.all([ok('captain', 'POST', '/clock'), ok('captain', 'POST', '/clock')].map((p) => p.catch(() => null)));
  assert.ok(both.some(Boolean));
  let now = await M.Attendance.findById(row._id);
  assert.equal(now.breaks.length, 1);
  assert.equal(+now.breaks[0].from, +row.outAt);
  if (!now.outAt) now = await ok('captain', 'POST', '/clock');
  assert.ok(now.outAt);
  assert.equal(+new Date(now.inAt), +row.inAt);
  assert.equal((await call('captain', 'POST', '/clock')).status, 409);
  // Morning start more than 16 hours ago, back this evening, leaving after midnight.
  await M.Attendance.deleteMany({ userId: user._id });
  const night = await M.Attendance.create({ outletId: main._id, userId: user._id, date: istDate(ago(24)), status: 'present', inAt: ago(17), breaks: [{ from: ago(12), to: ago(7) }] });
  assert.equal((await ok('captain', 'POST', '/clock'))._id, String(night._id));
  await M.Attendance.deleteMany({ userId: user._id });
});

test('signing out kills a copied cookie but not other devices', async () => {
  const [here, there] = [await login('cashier'), await login('cashier')];
  jars.here = here;
  jars.copy = here;
  jars.there = there;
  await ok('here', 'POST', '/logout');
  assert.equal((await call('copy', 'GET', '/me')).status, 401);
  assert.equal((await call('there', 'GET', '/me')).status, 200);
  assert.equal((await call('nobody', 'POST', '/logout')).status, 200);
});

test('bill reprints are recorded and repeated kitchen tickets are known', async () => {
  const o = await ok('captain', 'POST', '/orders', sale(1));
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/reprint`)).status, 409);
  const { kotNo } = o.lines[0];
  assert.equal((await ok('captain', 'POST', `/orders/${o._id}/kot-print`, { kotNo })).again, false);
  assert.equal((await ok('captain', 'POST', `/orders/${o._id}/kot-print`, { kotNo })).again, true);
  assert.equal((await call('captain', 'POST', `/orders/${o._id}/kot-print`, { kotNo: 9999 })).status, 404);
  const paid = await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o));
  assert.equal((await call('captain', 'POST', `/orders/${o._id}/reprint`)).status, 403);
  await ok('cashier', 'POST', `/orders/${o._id}/reprint`);
  const day = (await import('../src/lib.js')).istDate();
  const { staff, events } = await ok('manager', 'GET', `/insights/activity?from=${day}&to=${day}`);
  assert.equal(events.find((e) => e.kind === 'reprints').ref, paid.invoiceNo);
  assert.equal(staff.find((s) => s.name === 'Farah Khan').reprints, 1);
});

test('item codes ignore upper and lower case', async () => {
  const item = { name: 'Copy', code: 'br02', categoryId: String(naan.categoryId), price: 100, taxRate: 5 };
  assert.equal((await call('manager', 'POST', '/items', item)).status, 409);
  assert.equal((await ok('manager', 'POST', '/items', { ...item, code: 'new1' })).code, 'NEW1');
});
