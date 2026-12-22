import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
let rs, server, base, M, main, thali;
const jars = {};
const items = {};

async function call(role, method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(main?._id || '') }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const part = (code, qty = 1, variant) => ({ itemId: String(items[code]._id), qty, variant });
const combo = (more = {}) => ({ name: 'Veg thali', code: 'TH01', categoryId: String(items.MN03.categoryId), price: 30000, taxRate: 5, combo: [part('MN03'), part('BR02', 2), part('DR03')], ...more });
const line = (id, qty = 1) => ({ itemId: String(id), qty });
const sell = (id, qty, more = {}) => ok('cashier', 'POST', '/orders', { type: 'pickup', clientId: randomUUID(), lines: [line(id, qty)], ...more });
const stock = async (name) => (await M.Material.findOne({ outletId: main._id, name })).stock;
const tickets = async (o) => (await ok('kitchen', 'GET', '/kitchen')).filter((t) => t.orderId === o._id);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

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
  for (const i of await M.Item.find({ outletId: main._id })) items[i.code] = i;
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) jars[role] = (await call('nobody', 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD })).cookie.split(';')[0];
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('a combo is checked when it is saved', async () => {
  const bad = async (more, pattern) => {
    const r = await call('manager', 'POST', '/items', combo(more));
    assert.equal(r.status, 400);
    assert.match(r.body.error, pattern);
  };
  await bad({ combo: [part('TN02')] }, /use one of these sizes/);
  await bad({ combo: [part('BR02', 1, 'Half')] }, /has no sizes/);
  await bad({ taxRate: 0 }, /needs at least that rate/);
  await bad({ combo: [{ itemId: String(new mongoose.Types.ObjectId()), qty: 1 }] }, /no longer on the menu/);
  thali = await ok('manager', 'POST', '/items', combo());
  await bad({ code: 'TH02', combo: [line(thali._id)] }, /cannot contain another combo/);
  assert.equal((await call('manager', 'PATCH', `/items/${thali._id}`, { combo: [line(thali._id)] })).status, 400);
});

test('editing or deleting a dish cannot break a combo that contains it', async () => {
  const url = `/items/${items.BR02._id}`;
  assert.equal((await call('manager', 'PATCH', url, { taxRate: 18 })).status, 400);
  assert.equal((await call('manager', 'PATCH', url, { taxType: 'VAT' })).status, 400);
  assert.equal((await call('manager', 'PATCH', url, { variants: [{ name: 'Big', price: 9000 }] })).status, 400);
  assert.match((await call('manager', 'DELETE', url)).body.error, /Veg thali still includes this dish/);
  await ok('manager', 'PATCH', url, { price: 6500 });
  await ok('manager', 'PATCH', `/items/${thali._id}`, { price: 31000 });
  assert.equal((await ok('manager', 'PATCH', `/items/${thali._id}`, { price: 30000 })).combo.length, 3);
});

test('a combo is one line on the bill and uses the stock of every dish', async () => {
  const before = [await stock('Black lentils'), await stock('Wheat flour'), await stock('Water bottle'), await stock('Butter')];
  const o = await sell(thali._id, 2);
  assert.equal(o.lines.length, 1);
  assert.equal(o.totals.subtotal, 60000);
  assert.deepEqual(o.totals.taxes.map((t) => t.rate), [5]);
  near(await stock('Black lentils'), before[0] - 0.16);
  near(await stock('Wheat flour'), before[1] - 0.36);
  near(await stock('Water bottle'), before[2] - 2);
  near(await stock('Butter'), before[3] - 0.08);
  await ok('manager', 'POST', `/orders/${o._id}/lines/${o.lines[0]._id}/void`, { qty: 1, reason: 'Changed mind' });
  near(await stock('Wheat flour'), before[1] - 0.18);
  await ok('manager', 'POST', `/orders/${o._id}/cancel`, { reason: 'Left' });
  near(await stock('Black lentils'), before[0]);
  near(await stock('Water bottle'), before[2]);
});

test('each station cooks its own dish, and the combo is ready when all of them are', async () => {
  const o = await sell(thali._id, 2);
  let list = await tickets(o);
  assert.deepEqual(list.map((t) => [t.station, t.lines[0].name, t.lines[0].qty, t.lines[0].combo]).sort(), [['Kitchen', 'Slow-cooked black dal', 2, 'Veg thali'], ['Tandoor', 'Butter naan', 4, 'Veg thali']]);
  const at = (st) => list.find((t) => t.station === st).lines[0]._id;
  const [dal, naan] = [at('Kitchen'), at('Tandoor')];
  const state = async () => (await ok('cashier', 'GET', `/orders/${o._id}`));
  await ok('kitchen', 'POST', `/kitchen/${o._id}`, { lineIds: [naan], status: 'ready' });
  assert.equal((await state()).lines[0].status, 'preparing');
  assert.equal((await state()).stage, 'preparing');
  list = await tickets(o);
  assert.equal(list.find((t) => t.station === 'Kitchen').lines[0].status, 'queued');
  await ok('kitchen', 'POST', `/kitchen/${o._id}`, { lineIds: [dal], status: 'ready' });
  assert.equal((await state()).lines[0].status, 'ready');
  assert.equal((await state()).stage, 'ready');
  // Once a dish is started, removing the combo must not put its food back.
  const flour = await stock('Wheat flour');
  await ok('manager', 'POST', `/orders/${o._id}/cancel`, { reason: 'Left' });
  near(await stock('Wheat flour'), flour);
});

test('splitting a combo keeps the kitchen state of both halves apart', async () => {
  const o = await sell(thali._id, 2);
  const { created, order } = await ok('cashier', 'POST', `/orders/${(await sell(thali._id, 1, { lines: [line(thali._id, 2), line(items.BR01._id)] }))._id}/split`, { lines: [{ lineId: String((await M.Order.findOne({ 'lines.1': { $exists: true }, status: 'open' }).sort({ createdAt: -1 })).lines[0]._id), qty: 1 }] });
  assert.equal(order.lines[0].parts.length, 3);
  assert.equal(created.lines[0].parts.length, 3);
  const mine = (await tickets(created)).flatMap((t) => t.lines.map((l) => l._id));
  await ok('kitchen', 'POST', `/kitchen/${created._id}`, { lineIds: mine, status: 'served' });
  assert.equal((await ok('cashier', 'GET', `/orders/${order._id}`)).lines[0].status, 'queued');
  await ok('manager', 'POST', `/orders/${o._id}/cancel`, { reason: 'Test' });
});

test('a combo is sold out when one of its dishes is', async () => {
  const seen = async () => (await ok('guest', 'GET', '/public/store/neem-indiranagar')).items.find((i) => i._id === thali._id);
  const shown = await seen();
  assert.deepEqual(shown.contains, ['1 × Slow-cooked black dal', '2 × Butter naan', '1 × Water bottle']);
  assert.equal(shown.combo, undefined);
  await ok('kitchen', 'POST', `/items/${items.BR02._id}/availability`, { available: false });
  assert.equal((await seen()).available, false);
  const r = await call('cashier', 'POST', '/orders', { type: 'pickup', clientId: randomUUID(), lines: [line(thali._id)] });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /because Butter naan is/);
  await ok('kitchen', 'POST', `/items/${items.BR02._id}/availability`, { available: true });
});

test('food cost adds up the recipes of every dish', async () => {
  const rows = await ok('manager', 'GET', '/food-cost');
  const cost = (name) => rows.find((r) => r.name === name).cost;
  assert.ok(Math.abs(cost('Veg thali') - (cost('Slow-cooked black dal') + 2 * cost('Butter naan') + cost('Water bottle'))) <= 2);
  assert.equal(rows.find((r) => r.name === 'Veg thali').uncosted.length, 0);
});

test('a copied menu points combos at the copied dishes', async () => {
  const to = await M.Outlet.create({ name: 'New place', code: 'NP', slug: 'new-place' });
  await ok('owner', 'POST', '/menu/copy', { toOutletId: String(to._id) });
  const copy = await M.Item.findOne({ outletId: to._id, code: 'TH01' });
  assert.equal(await M.Item.countDocuments({ outletId: to._id, _id: { $in: copy.combo.map((p) => p.itemId) } }), 3);
});

test('an old photo of a table code does not show the bill of the guests there', async () => {
  const table = await M.Table.findOne({ outletId: main._id, name: 'R2' });
  const url = `/public/table/${table.token}/orders`;
  const track = (t) => ok('guest', 'GET', `/public/track/${t}`);
  const first = await ok('guest', 'POST', url, { lines: [line(items.MN03._id, 2)], key: randomUUID() });
  const o = (await track(first.track));
  assert.equal(o.lines.length, 1);
  const id = (await M.Order.findOne({ 'guestLinks.token': first.track }))._id;
  await ok('captain', 'POST', `/orders/${id}/accept`);

  const key = randomUUID();
  const stranger = await ok('guest', 'POST', url, { lines: [line(items.BR01._id)], key });
  assert.notEqual(stranger.track, first.track);
  assert.equal((await ok('guest', 'POST', url, { lines: [line(items.BR01._id)], key })).track, stranger.track);
  const seen = await track(stranger.track);
  assert.deepEqual(seen.lines.map((l) => l.name), ['Tandoori roti']);
  assert.equal(seen.totals.subtotal, 3000);
  assert.equal((await track(first.track)).lines.length, 2);

  await ok('captain', 'POST', `/orders/${id}/reject`, { reason: 'Not at the table' });
  await ok('cashier', 'POST', `/orders/${id}/bill`);
  const after = await track(stranger.track);
  assert.equal(after.pay, null);
  assert.equal(after.invoiceNo, undefined);
  assert.equal(after.totals.total, 0);
  const bill = await track(first.track);
  assert.ok(bill.pay.amount > 0);
  await ok('cashier', 'POST', `/orders/${id}/settle`, { payments: [{ mode: 'cash', amount: bill.totals.total }] });
  assert.equal((await call('guest', 'POST', `/public/track/${stranger.track}/feedback`, { rating: 1 })).status, 409);
  await ok('guest', 'POST', `/public/track/${first.track}/feedback`, { rating: 5 });
});

test('a guest who orders again keeps the link, and a second phone sees all once accepted', async () => {
  const table = await M.Table.findOne({ outletId: main._id, name: 'R3' });
  const url = `/public/table/${table.token}/orders`;
  const { track } = await ok('guest', 'POST', url, { lines: [line(items.MN03._id)] });
  const id = (await M.Order.findOne({ 'guestLinks.token': track }))._id;
  await ok('captain', 'POST', `/orders/${id}/accept`);
  assert.equal((await ok('guest', 'POST', url, { lines: [line(items.BR01._id)], link: track })).track, track);
  assert.equal((await ok('guest', 'GET', `/public/track/${track}`)).lines.length, 2);
  const friend = await ok('guest', 'POST', url, { lines: [line(items.BR03._id)] });
  await ok('captain', 'POST', `/orders/${id}/accept`);
  assert.equal((await ok('guest', 'GET', `/public/track/${friend.track}`)).lines.length, 3);
});
