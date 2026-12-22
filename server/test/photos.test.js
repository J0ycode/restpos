import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
const JPEG = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(400, 7)]);
let rs, server, base, M, main, naan;
const jars = {};

async function call(role, method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(main?._id || '') }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const put = (role, data, id = naan._id) => call(role, 'PUT', `/items/${id}/photo`, { data: data.toString('base64') });
const menu = async () => (await call('guest', 'GET', '/public/store/neem-indiranagar')).body;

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
  for (const role of ['owner', 'manager', 'cashier']) jars[role] = (await call('nobody', 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD })).cookie.split(';')[0];
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('a manager adds a dish photo and guests can load it', async () => {
  assert.equal((await put('cashier', JPEG)).status, 403);
  assert.equal((await put('nobody', JPEG)).status, 401);
  const { status, body } = await put('manager', JPEG);
  assert.equal(status, 200);
  assert.equal((await menu()).items.find((i) => i._id === String(naan._id)).photo, body.photo);
  const res = await fetch(`${base}/public/photo/${body.photo}`);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.match(res.headers.get('cache-control'), /immutable/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), JPEG);
});

test('only a small JPEG is accepted', async () => {
  assert.equal((await put('manager', Buffer.from('<svg onload="alert(1)"></svg>'))).status, 400);
  assert.equal((await put('manager', Buffer.concat([JPEG, Buffer.alloc(212000)]))).status, 400);
  assert.equal((await call('manager', 'PUT', `/items/${naan._id}/photo`, { data: '../../etc' })).status, 400);
  assert.equal((await put('manager', JPEG, new mongoose.Types.ObjectId())).status, 404);
});

test('a manager cannot change the photo of a dish at another outlet', async () => {
  const other = await M.Item.create({ outletId: new mongoose.Types.ObjectId(), name: 'Other', code: 'X1', price: 100 });
  assert.equal((await put('manager', JPEG, other._id)).status, 404);
});

test('replacing, editing, removing and deleting leave no stray photos', async () => {
  const first = (await put('manager', JPEG)).body.photo;
  const second = (await put('manager', JPEG)).body.photo;
  assert.notEqual(first, second);
  assert.equal((await call('guest', 'GET', `/public/photo/${first}`)).status, 404);
  assert.equal((await call('manager', 'PATCH', `/items/${naan._id}`, { price: 6500 })).body.photo, second);
  assert.equal((await call('manager', 'DELETE', `/items/${naan._id}/photo`)).body.photo, undefined);
  assert.equal(await M.ItemPhoto.countDocuments(), 0);
  await put('manager', JPEG);
  assert.equal((await call('manager', 'DELETE', `/items/${naan._id}`)).status, 200);
  assert.equal(await M.ItemPhoto.countDocuments(), 0);
});

test('a copied menu has its own photos', async () => {
  const dish = await M.Item.findOne({ outletId: main._id, code: 'BR01' });
  const { photo } = (await put('manager', JPEG, dish._id)).body;
  const to = await M.Outlet.create({ name: 'New place', code: 'NP', slug: 'new-place' });
  assert.equal((await call('owner', 'POST', '/menu/copy', { toOutletId: String(to._id) })).status, 200);
  const copy = await M.Item.findOne({ outletId: to._id, code: 'BR01' });
  assert.notEqual(String(copy.photo), photo);
  await call('manager', 'DELETE', `/items/${dish._id}/photo`);
  assert.equal((await fetch(`${base}/public/photo/${copy.photo}`)).status, 200);
});

test('the popular list holds only dishes that are on the guest menu', async () => {
  const dish = await M.Item.findOne({ outletId: main._id, code: 'BR01' });
  await call('cashier', 'POST', '/orders', { type: 'pickup', clientId: randomUUID(), lines: [{ itemId: String(dish._id), qty: 900 }] });
  const { popular, items } = await menu();
  assert.ok(popular.length <= 6);
  assert.ok(popular.every((id) => items.some((i) => i._id === id)));
});
