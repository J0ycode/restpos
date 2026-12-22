import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
let rs, server, base, M, lib, main, second, items, tables;
const jars = {};

async function call(role, method, path, body, { outlet = main?._id, headers = {}, raw } = {}) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(outlet || ''), ...headers }, body: raw ?? (body && JSON.stringify(body)),
  });
  const cookie = res.headers.get('set-cookie');
  return { status: res.status, body: await res.json(), cookie };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const item = (code) => String(items.find((i) => i.code === code)._id);
const order = (more = {}) => ({ type: 'pickup', clientId: randomUUID(), lines: [{ itemId: item('BR02'), qty: 2 }], ...more });
const stock = async (name) => (await M.Material.findOne({ outletId: main._id, name })).stock;
const table = (n) => tables.find((t) => t.name === n);

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URL = rs.getUri('test');
  process.env.JWT_SECRET = 'x'.repeat(40);
  await mongoose.connect(process.env.MONGO_URL);
  M = await import('../src/models.js');
  lib = await import('../src/lib.js');
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  second = await M.Outlet.findOne({ code: 'JN' });
  items = await M.Item.find();
  tables = await M.Table.find();
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) {
    const r = await call(role, 'POST', '/login', { loginId: role, password: PASSWORD });
    assert.equal(r.status, 200);
    assert.match(r.cookie, /HttpOnly; SameSite=Strict/);
    jars[role] = r.cookie.split(';')[0];
  }
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('sign-in, roles and outlet walls', async () => {
  assert.equal((await call('x', 'POST', '/login', { loginId: 'owner', password: 'wrong' })).status, 401);
  assert.equal((await call('x', 'POST', '/login', { loginId: { $ne: '' }, password: 'wrong' })).status, 400);
  assert.equal((await call('x', 'GET', '/orders')).status, 401);
  assert.equal((await call('manager', 'GET', '/orders', null, { outlet: second._id })).status, 403);
  assert.equal((await call('captain', 'GET', '/reports/daily?from=2026-01-01&to=2026-01-02')).status, 403);
  assert.equal((await call('kitchen', 'POST', '/orders', order())).status, 403);
  assert.equal((await call('manager', 'POST', '/staff', { name: 'X', loginId: 'xavier', role: 'owner', password: PASSWORD, outletIds: [] })).status, 403);
  assert.ok(!JSON.stringify(await ok('owner', 'GET', '/staff')).includes('passwordHash'));
  assert.ok(!JSON.stringify(await ok('owner', 'GET', '/me')).includes('integrationSecret'));
});

test('table order: kitchen, stock, bill, settle', async () => {
  const flour = await stock('Wheat flour');
  let o = await ok('captain', 'POST', '/orders', order({ type: 'dinein', tableId: String(table('T1')._id) }));
  assert.equal(o.lines[0].status, 'queued');
  assert.equal(o.totals.subtotal, 12000);
  assert.equal(o.totals.service, 600);
  assert.ok(Math.abs((await stock('Wheat flour')) - (flour - 0.18)) < 1e-6);
  assert.equal((await call('captain', 'POST', '/orders', order({ type: 'dinein', tableId: String(table('T1')._id) }))).status, 409);

  const ticket = (await ok('kitchen', 'GET', '/kitchen')).find((t) => t.orderId === o._id);
  assert.equal(ticket.station, 'Tandoor');
  await ok('kitchen', 'POST', `/kitchen/${o._id}`, { lineIds: ticket.lines.map((l) => l._id), status: 'ready' });

  assert.equal((await call('captain', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 1 }] })).status, 403);
  o = await ok('cashier', 'POST', `/orders/${o._id}/bill`);
  assert.match(o.invoiceNo, /^IN\/\d{4}\/\d{5}$/);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 1 }] })).status, 409);
  const t = o.totals.total;
  o = await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 100 }, { mode: 'upi', amount: t - 100 }] });
  assert.equal(o.status, 'paid');
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: t }] })).status, 409);
});

test('two tills opening one table: only one wins', async () => {
  const make = () => call('cashier', 'POST', '/orders', order({ type: 'dinein', tableId: String(table('T2')._id) }));
  const codes = (await Promise.all([make(), make(), make()])).map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 409, 409]);
});

test('a retried order is billed once, and invoice numbers never repeat', async () => {
  const o = order();
  const bill = (await ok('cashier', 'POST', '/orders', { ...order(), fire: false })).totals.total;
  o.payments = [{ mode: 'cash', amount: bill }];
  const same = await Promise.all([1, 2, 3].map(() => ok('cashier', 'POST', '/orders', o)));
  assert.equal(new Set(same.map((x) => x._id)).size, 1);
  const many = await Promise.all(Array.from({ length: 12 }, () => ok('cashier', 'POST', '/orders', order({ payments: o.payments }))));
  assert.equal(new Set(many.map((x) => x.invoiceNo)).size, 12);
});

test('discount limits, coupons, voids and stock return', async () => {
  let o = await ok('cashier', 'POST', '/orders', order({ lines: [{ itemId: item('TN01'), qty: 3 }] }));
  const url = `/orders/${o._id}`;
  assert.equal((await call('cashier', 'PATCH', url, { discount: { kind: 'percent', value: 50 } })).status, 403);
  assert.equal((await call('captain', 'PATCH', url, { discount: { kind: 'percent', value: 5 } })).status, 403);
  o = await ok('cashier', 'PATCH', url, { couponCode: 'welcome10' });
  assert.equal(o.totals.discount, 8100);
  const paneer = await stock('Paneer');
  assert.equal((await call('cashier', 'POST', `${url}/lines/${o.lines[0]._id}/void`, { reason: 'Changed mind', qty: 1 })).status, 403);
  o = await ok('manager', 'POST', `${url}/lines/${o.lines[0]._id}/void`, { reason: 'Changed mind', qty: 1 });
  assert.equal(o.totals.subtotal, 54000);
  assert.ok(Math.abs((await stock('Paneer')) - paneer - 0.18) < 1e-6);
  o = await ok('manager', 'POST', `${url}/cancel`, { reason: 'Guest left' });
  assert.equal(o.status, 'cancelled');
  assert.equal(o.totals.total, 0);
});

test('credit, points, refund and the cash drawer', async () => {
  await ok('cashier', 'POST', '/register/open', { openingCash: 100000 });
  assert.equal((await call('cashier', 'POST', '/register/open', { openingCash: 1 })).status, 409);
  let o = await ok('cashier', 'POST', '/orders', order({ customer: { phone: '98000 00010' } }));
  assert.equal((await call('cashier', 'PATCH', `/orders/${o._id}`, { redeemPoints: 9999 })).status, 400);
  o = await ok('cashier', 'PATCH', `/orders/${o._id}`, { redeemPoints: 20 });
  assert.equal(o.totals.redeemed, 2000);
  const t = o.totals.total;
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 5000 }, { mode: 'due', amount: t - 5000 }] });
  let c = await M.Customer.findOne({ phone: '9800000010' });
  assert.equal(c.due, t - 5000);
  assert.equal(c.points, 120 - 20 + Math.floor(t / 10000));
  assert.equal((await call('cashier', 'POST', `/customers/${c._id}/collect`, { amount: t, mode: 'cash' })).status, 400);
  await ok('cashier', 'POST', `/customers/${c._id}/collect`, { amount: 1000, mode: 'cash' });
  await ok('cashier', 'POST', '/register/payout', { amount: 700, category: 'Ice' });
  assert.equal((await call('manager', 'POST', `/orders/${o._id}/refund`, { amount: 5001, mode: 'cash', reason: 'x' })).status, 400);
  await ok('manager', 'POST', `/orders/${o._id}/refund`, { amount: 300, mode: 'cash', reason: 'Cold food' });
  const reg = await ok('manager', 'GET', '/register');
  assert.equal(reg.current.expectedCash, 100000 + 5000 + 1000 - 700 - 300);
  const closed = await ok('cashier', 'POST', '/register/close', { countedCash: 105000 });
  assert.equal(closed.expectedCash, 105000);
});

test('move, split and merge', async () => {
  let o = await ok('captain', 'POST', '/orders', order({ type: 'dinein', tableId: String(table('T3')._id), lines: [{ itemId: item('BR01'), qty: 4 }, { itemId: item('MN03'), qty: 1 }] }));
  o = await ok('captain', 'POST', `/orders/${o._id}/move`, { tableId: String(table('T4')._id) });
  assert.equal(o.tableName, 'T4');
  const s = await ok('cashier', 'POST', `/orders/${o._id}/split`, { lines: [{ lineId: o.lines[0]._id, qty: 1 }] });
  assert.equal(s.order.totals.subtotal + s.created.totals.subtotal, o.totals.subtotal);
  const m = await ok('captain', 'POST', `/orders/${o._id}/merge`, { fromId: s.created._id });
  assert.equal(m.totals.subtotal, o.totals.subtotal);
});

test('guest QR and web orders wait for staff; prices come from the menu', async () => {
  const tk = table('T5').token;
  const menu = await ok('x', 'GET', `/public/table/${tk}`);
  assert.equal(menu.table, 'T5');
  assert.ok(!('recipe' in menu.items[0]));
  const { track } = await ok('x', 'POST', `/public/table/${tk}/orders`, { lines: [{ itemId: item('RC03'), qty: 1, unitPrice: 1 }] });
  let o = await M.Order.findOne({ $or: [{ trackToken: track }, { 'guestLinks.token': track }] });
  assert.equal(o.totals.subtotal, 16000);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/bill`)).status, 409);
  await ok('captain', 'POST', `/orders/${o._id}/accept`);
  await ok('x', 'POST', `/public/table/${tk}/orders`, { lines: [{ itemId: item('DR03'), qty: 1 }] });
  o = await M.Order.findOne({ $or: [{ trackToken: track }, { 'guestLinks.token': track }] });
  assert.deepEqual(o.lines.map((l) => l.status), ['queued', 'requested']);
  await ok('captain', 'POST', `/orders/${o._id}/reject`, { reason: 'Out of stock' });
  assert.equal((await ok('x', 'GET', `/public/track/${track}`)).totals.subtotal, 16000);
  assert.equal((await call('x', 'POST', `/public/track/${track}/feedback`, { rating: 5 })).status, 409);
  assert.equal((await call('x', 'POST', '/public/store/neem-indiranagar/orders', { type: 'delivery', customer: { name: 'A', phone: '9800000099' }, lines: [{ itemId: item('BR01'), qty: 1 }] })).status, 400);
});

test('delivery platform orders need a valid signature and are idempotent', async () => {
  const { secret } = await ok('owner', 'POST', `/outlets/${main._id}/secret`);
  const raw = JSON.stringify({ externalId: 'Z1', items: [{ code: 'BR02', qty: 1 }], customer: { name: 'A', phone: 'hidden' } });
  const url = '/partners/zomato/neem-indiranagar/orders';
  assert.equal((await call('x', 'POST', url, null, { raw, headers: { 'x-signature': 'bad' } })).status, 401);
  const headers = { 'x-signature': lib.sign(secret, `zomato.${raw}`) };
  const a = await ok('x', 'POST', url, null, { raw, headers });
  const b = await ok('x', 'POST', url, null, { raw, headers });
  assert.equal(a.id, b.id);
  assert.equal((await call('x', 'POST', url.replace('zomato', 'swiggy'), null, { raw, headers })).status, 401);
  const o = await ok('cashier', 'POST', `/orders/${a.id}/accept`);
  assert.equal(o.status, 'paid');
  assert.equal(o.totals.subtotal, 7200);
});

test('inventory: purchases, waste, counts and transfer', async () => {
  const p = await M.Material.findOne({ outletId: main._id, name: 'Milk' });
  const sup = await M.Supplier.findOne();
  await ok('manager', 'POST', '/purchases', { supplierId: String(sup._id), date: '2026-01-05', lines: [{ materialId: String(p._id), qty: p.stock, rate: 7600 }], paid: 1000 });
  let m = await M.Material.findById(p._id);
  assert.equal(m.avgCost, 6600);
  assert.equal((await M.Supplier.findById(sup._id)).due, Math.round(p.stock * 7600) - 1000);
  await ok('kitchen', 'POST', `/materials/${p._id}/adjust`, { kind: 'wastage', qty: 1, note: 'Spoiled' });
  await ok('manager', 'POST', `/materials/${p._id}/adjust`, { kind: 'count', qty: 10 });
  await ok('owner', 'POST', `/materials/${p._id}/transfer`, { toOutletId: String(second._id), qty: 4 });
  m = await M.Material.findById(p._id);
  assert.equal(m.stock, 6);
  assert.equal((await M.Material.findOne({ outletId: second._id, name: 'Milk' })).stock, 4);
});

test('records: edit keeps other fields, links stay inside the outlet', async () => {
  const before = await M.Item.findOne({ code: 'TN02' });
  await ok('manager', 'PATCH', `/items/${before._id}`, { price: 27000 });
  const now = await M.Item.findById(before._id);
  assert.equal(now.variants.length, 2);
  assert.equal(now.price, 27000);
  const foreign = await M.Category.create({ outletId: second._id, name: 'Other' });
  assert.equal((await call('manager', 'PATCH', `/items/${before._id}`, { categoryId: String(foreign._id) })).status, 400);
  assert.equal((await call('manager', 'POST', '/coupons', { code: 'BIG', kind: 'percent', value: 101 })).status, 400);
  assert.equal((await call('manager', 'POST', '/items', { ...order(), name: 'x', code: 'BR02', categoryId: String(before.categoryId), price: 1, taxRate: 5 })).status, 409);
  await ok('owner', 'POST', '/menu/copy', { toOutletId: String(second._id) });
  assert.equal(await M.Item.countDocuments({ outletId: second._id }), items.length);
});

test('attendance and payroll', async () => {
  const u = await M.User.findOne({ role: 'cashier' });
  await ok('cashier', 'POST', '/clock');
  await ok('cashier', 'POST', '/clock');
  assert.equal((await call('cashier', 'POST', '/clock')).status, 409);
  await ok('manager', 'PUT', '/attendance', { userId: String(u._id), date: '2026-06-01', status: 'present' });
  await ok('manager', 'PUT', '/attendance', { userId: String(u._id), date: '2026-06-02', status: 'half' });
  const slip = await ok('manager', 'POST', '/payroll', { userId: String(u._id), month: '2026-06', bonus: 500 });
  assert.equal(slip.net, 2400000 * 1.5 / 30 + 500);
  assert.equal((await call('manager', 'POST', '/payroll', { userId: String(u._id), month: '2026-06' })).status, 409);
});

test('every report runs and agrees with the invoices', async () => {
  const today = lib.istDate();
  const { REPORTS } = await import('../src/services/reports.js');
  const out = Object.fromEntries(await Promise.all(Object.keys(REPORTS).map(async (n) => [n, await ok('manager', 'GET', `/reports/${n}?from=${today}&to=${today}`)])));
  const total = (n, k = 'total') => out[n].rows.reduce((a, r) => a + r[k], 0);
  assert.ok(total('invoices') > 0);
  for (const n of ['daily', 'hourly', 'payments', 'channels', 'staff']) assert.equal(total(n), total('invoices'), n);
  assert.equal(total('gst', 'tax'), total('invoices', 'tax'));
  assert.equal(total('items'), total('categories'));
  assert.equal((await ok('manager', 'GET', '/dashboard')).now.sales, total('invoices'));
  assert.equal((await call('manager', 'GET', `/reports/constructor?from=${today}&to=${today}`)).status, 404);
});

test('login IDs replace emails, and old accounts keep working', async () => {
  const { moveEmails } = await import('../src/services/login-ids.js');
  const users = M.User.collection;
  const { passwordHash } = await M.User.findOne({ loginId: 'cashier' }).select('+passwordHash');
  const old = (email) => ({ name: email, email, role: 'cashier', active: true, outletIds: [], tokenVersion: 0, passwordHash });
  await users.updateMany({}, [{ $set: { email: { $concat: ['$loginId', '@old.in'] } } }]);
  await users.createIndex({ email: 1 }, { unique: true });
  await users.insertMany([old('Asha.K+till@shop.in'), old('cashier@shop.in'), old('jo@shop.in')]);
  await moveEmails();
  await moveEmails();
  assert.deepEqual((await users.find({ name: /shop\.in$/ }).sort({ name: 1 }).toArray()).map((u) => [u.loginId, u.email]), [['asha.ktill', undefined], ['cashier2', undefined], ['staffjo', undefined]]);
  assert.ok(!(await users.indexes()).some((i) => i.name === 'email_1'));
  assert.equal((await call('x', 'POST', '/login', { loginId: ' CASHIER2 ', password: PASSWORD })).status, 200);

  const add = (loginId) => call('owner', 'POST', '/staff', { name: 'New person', loginId, role: 'owner', password: 'long-enough-1', outletIds: [] });
  assert.equal((await add('a b')).status, 400);
  assert.equal((await add('Cashier')).status, 409);
  assert.equal((await add('Ravi1')).body.loginId, 'ravi1');
});
