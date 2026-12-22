import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
let rs, server, base, M, P, lib, main, second, dairy, veg;
const jars = {};
const today = () => lib.istDate();
const inDays = (n) => lib.istDate(new Date(Date.now() + n * 86400000));

async function call(role, method, path, body, outlet = main?._id) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(outlet || '') }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const mat = (name) => M.Material.findOne({ outletId: main._id, name }).lean();
const add = (name, more = {}) => M.Material.create({ outletId: main._id, name, unit: 'kg', ...more });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);
const lotsOf = (m) => P.StockLot.find({ materialId: m._id }).sort({ expiry: 1 }).lean();
const buy = (m, qty, rate, expiry) => ok('manager', 'POST', '/stock-receipts', { supplierId: String(dairy._id), date: today(), lines: [{ materialId: String(m._id), qty, rate, expiry }] });
const dish = async (m, qty, more = {}) => M.Item.create({ outletId: main._id, name: `Dish of ${m.name}`, code: randomUUID(), categoryId: (await M.Category.findOne())._id, price: 10000, taxRate: 5, station: 'Kitchen', recipe: [{ materialId: m._id, qty, variant: '' }], ...more });
const sell = (item, qty) => ok('cashier', 'POST', '/orders', { type: 'pickup', clientId: randomUUID(), lines: [{ itemId: String(item._id), qty }] });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URL = rs.getUri('test');
  process.env.JWT_SECRET = 'x'.repeat(40);
  await mongoose.connect(process.env.MONGO_URL);
  M = await import('../src/models.js');
  lib = await import('../src/lib.js');
  const { createApp } = await import('../src/app.js');
  P = await import('../src/modules/stock-plus.js');
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  second = await M.Outlet.findOne({ code: 'JN' });
  dairy = await M.Supplier.findOne({ name: 'City Dairy Supplies' });
  veg = await M.Supplier.findOne({ name: 'Morning Market Vegetables' });
  for (const role of ['owner', 'manager', 'cashier', 'kitchen']) {
    const r = await call(role, 'POST', '/login', { loginId: role, password: PASSWORD });
    jars[role] = r.cookie.split(';')[0];
  }
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('order what is low: last supplier and price, no repeats', async () => {
  const potato = await mat('Potato');
  const made = await add('Low gravy', { minStock: 2 });
  const oil = await add('Low oil', { unit: 'l', minStock: 3 });
  await P.Prep.create({ outletId: main._id, materialId: made._id, yieldQty: 1, inputs: [{ materialId: potato._id, qty: 1 }] });
  await M.Purchase.create([
    { outletId: main._id, supplierId: dairy._id, date: '2026-01-01', lines: [{ materialId: potato._id, name: 'Potato', qty: 5, rate: 9999 }], total: 1 },
    { outletId: main._id, supplierId: veg._id, date: '2026-02-01', lines: [{ materialId: potato._id, name: 'Potato', qty: 5, rate: 2500 }], total: 1 },
  ]);
  const both = await Promise.all([1, 2].map(() => ok('manager', 'POST', '/purchase-orders/from-low')));
  const orders = both.flatMap((b) => b.orders);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].supplierId, String(veg._id));
  assert.equal(orders[0].lines[0].rate, 2500);
  near(orders[0].lines[0].qty, 7);
  assert.ok(both.some((b) => b.onOrder.includes('Potato')));
  assert.deepEqual(both[0].toMake, ['Low gravy']);
  assert.deepEqual(both[0].noSupplier, ['Low oil']);
  await P.Prep.deleteMany({});
  await M.Material.deleteMany({ _id: { $in: [made._id, oil._id] } });
});

test('purchase order: draft, sent, part, received, never twice', async () => {
  const m = await add('Cream');
  const line = { materialId: String(m._id), qty: 10, rate: 1000 };
  const body = { supplierId: String(dairy._id), lines: [line] };
  assert.equal((await call('manager', 'POST', '/purchase-orders', { ...body, lines: [line, line] })).status, 400);
  let po = await ok('manager', 'POST', '/purchase-orders', body);
  const url = `/purchase-orders/${po._id}`;
  const got = (qty, seen, rate = 1200) => ({ date: today(), seen, tax: 100, paid: 500, lines: [{ lineId: po.lines[0]._id, qty, rate }] });
  assert.equal((await call('manager', 'POST', `${url}/receive`, got(1, 0))).status, 409);
  po = await ok('manager', 'PATCH', url, { ...body, note: 'Chilled' });
  await ok('manager', 'POST', `${url}/send`);
  assert.equal((await call('manager', 'PATCH', url, body)).status, 409);
  const due = (await M.Supplier.findById(dairy._id)).due;

  const codes = (await Promise.all([1, 2, 3].map(() => call('manager', 'POST', `${url}/receive`, got(4, 0))))).map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 409, 409]);
  let now = await mat('Cream');
  assert.equal(now.stock, 4);
  assert.equal(now.avgCost, 1200);
  assert.equal((await M.Supplier.findById(dairy._id)).due, due + 4 * 1200 + 100 - 500);
  assert.equal((await P.PurchaseOrder.findById(po._id)).status, 'part');
  assert.equal((await call('manager', 'POST', `${url}/cancel`)).status, 409);
  assert.equal((await call('manager', 'POST', `${url}/receive`, got(8, 1))).status, 400);
  po = await ok('manager', 'POST', `${url}/receive`, got(6, 1, 1000));
  assert.equal(po.status, 'received');
  now = await mat('Cream');
  assert.equal(now.stock, 10);
  assert.equal(now.avgCost, 1080);
  assert.equal((await call('manager', 'POST', `${url}/receive`, got(1, 2))).status, 409);
  assert.equal(await M.Purchase.countDocuments({ 'lines.materialId': m._id }), 2);
});

test('a refused receipt changes nothing, and orders can be cancelled or closed short', async () => {
  const m = await add('Curd');
  const make = async () => {
    const po = await ok('manager', 'POST', '/purchase-orders', { supplierId: String(dairy._id), lines: [{ materialId: String(m._id), qty: 5, rate: 100 }] });
    return ok('manager', 'POST', `/purchase-orders/${po._id}/send`);
  };
  const a = await make();
  const lines = [{ lineId: a.lines[0]._id, qty: 2, rate: 100 }];
  assert.equal((await call('manager', 'POST', `/purchase-orders/${a._id}/receive`, { date: today(), seen: 0, paid: 99999, lines })).status, 400);
  assert.equal((await mat('Curd')).stock, 0);
  assert.equal((await P.PurchaseOrder.findById(a._id)).status, 'sent');
  await ok('manager', 'POST', `/purchase-orders/${a._id}/receive`, { date: today(), seen: 0, lines });
  assert.equal((await ok('manager', 'POST', `/purchase-orders/${a._id}/close`)).status, 'received');
  const b = await make();
  assert.equal((await ok('manager', 'POST', `/purchase-orders/${b._id}/cancel`)).status, 'cancelled');
  assert.equal((await call('manager', 'POST', `/purchase-orders/${b._id}/receive`, { date: today(), seen: 0, lines: [{ lineId: b.lines[0]._id, qty: 1, rate: 1 }] })).status, 409);
});

test('dated stock: first to expire goes first, and removed items go back to their lot', async () => {
  const m = await add('Mint');
  await buy(m, 5, 100);
  await buy(m, 2, 100, inDays(9));
  await buy(m, 3, 100, inDays(2));
  assert.equal((await call('manager', 'POST', '/stock-receipts', { supplierId: String(dairy._id), date: today(), lines: [{ materialId: String(m._id), qty: 1, rate: 1, expiry: inDays(-1) }] })).status, 400);
  const o = await sell(await dish(m, 1), 4);
  assert.deepEqual((await lotsOf(m)).map((l) => l.left), [0, 1]);
  await ok('manager', 'POST', `/orders/${o._id}/lines/${o.lines[0]._id}/void`, { reason: 'Changed mind', qty: 2 });
  assert.deepEqual((await lotsOf(m)).map((l) => l.left), [1, 2]);
  assert.equal((await mat('Mint')).stock, 8);
  const soon = (await ok('kitchen', 'GET', '/stock-lots?days=3')).filter((l) => l.name === 'Mint');
  assert.equal(soon.length, 1);
  assert.equal(soon[0].daysLeft, 2);
  const later = (await lotsOf(m))[1];
  assert.equal((await call('kitchen', 'POST', `/stock-lots/${later._id}/waste`, { qty: 3 })).status, 409);
  await ok('kitchen', 'POST', `/stock-lots/${later._id}/waste`, { qty: 2 });
  assert.deepEqual((await lotsOf(m)).map((l) => l.left), [1, 0]);
  assert.equal((await mat('Mint')).stock, 6);
});

test('a dated receipt that covers negative stock only lists what is left', async () => {
  const m = await add('Basil', { stock: -3 });
  await buy(m, 5, 100, inDays(4));
  assert.equal((await lotsOf(m))[0].left, 2);
});

test('prepared items carry cost and yield', async () => {
  const tomato = await add('Prep tomato', { stock: 10, avgCost: 4000 });
  const cream = await add('Prep cream', { stock: 1, avgCost: 20000 });
  const gravy = await add('House gravy');
  const id = (m) => String(m._id);
  const body = { materialId: id(gravy), yieldQty: 2, inputs: [{ materialId: id(tomato), qty: 2 }, { materialId: id(cream), qty: 0.5 }] };
  assert.equal((await call('manager', 'POST', '/preps', { ...body, inputs: [{ materialId: id(gravy), qty: 1 }] })).status, 400);
  assert.equal((await call('kitchen', 'POST', '/preps', body)).status, 403);
  const prep = await ok('manager', 'POST', '/preps', body);
  assert.equal((await call('manager', 'POST', '/preps', body)).status, 409);
  assert.equal((await ok('kitchen', 'GET', '/preps'))[0].cost, 18000);
  const out = await ok('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 1, made: 1.8, expiry: inDays(2) });
  assert.equal(out.unitCost, 10000);
  near((await mat('Prep tomato')).stock, 8);
  assert.deepEqual([(await mat('House gravy')).stock, (await mat('House gravy')).avgCost], [1.8, 10000]);
  assert.equal((await lotsOf(gravy))[0].left, 1.8);
  assert.equal((await call('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 1, made: 200 })).status, 403);
  assert.equal((await call('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 2 })).status, 409);
  near((await mat('Prep tomato')).stock, 8);
  assert.equal((await call('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 1000, allowShort: true })).status, 403);
  await ok('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 2, allowShort: true });
  near((await mat('Prep cream')).stock, -0.5);
  let more = 0;
  while (more < 10 && (await call('kitchen', 'POST', `/preps/${prep._id}/make`, { times: 0.5, allowShort: true })).status === 201) more += 1;
  assert.ok(more < 10, 'small batches must reach the limit');
  const used = (await ok('manager', 'GET', `/reports/consumption?from=${today()}&to=${today()}`)).rows.find((x) => x.name === 'Prep tomato');
  assert.equal(used.cost, 0);
});

test('count sheet posts together, refuses stale numbers, and feeds the variance report', async () => {
  const a = await add('Count A', { stock: 10, avgCost: 1000 });
  const b = await add('Count B', { stock: 5, avgCost: 200 });
  const line = (m, expected, counted) => ({ materialId: String(m._id), expected, counted });
  assert.equal((await call('manager', 'POST', '/stock-counts', { lines: [line(a, 10, 8), line(b, 4, 5)] })).status, 409);
  assert.equal((await mat('Count A')).stock, 10);
  await sell(await dish(a, 1), 4);
  const out = await ok('manager', 'POST', '/stock-counts', { lines: [line(a, 6, 5), line(b, 5, 5)] });
  assert.equal(out.value, -1000);
  await buy(a, 7, 1000);
  const { rows } = await ok('manager', 'GET', `/stock-variance?from=${today()}&to=${today()}`);
  const row = rows.find((x) => x.name === 'Count A');
  assert.deepEqual([row.expected, row.counted, row.diff, row.value, row.used, row.pct], [6, 5, -1, -1000, 4, -25]);
  assert.equal(rows.find((x) => x.name === 'Count B').diff, 0);
});

test('food cost, margin and flags, with and without tax in the price', async () => {
  const m = await add('Cost base', { avgCost: 4000 });
  const free = await add('Cost unknown');
  await dish(m, 1, { name: 'Cost dish', price: 10500, variants: [{ name: 'Half', price: 8400 }, { name: 'Full', price: 21000 }] });
  await dish(free, 1, { name: 'Unknown dish' });
  const find = async (name, variant = '') => (await ok('manager', 'GET', '/food-cost?min=60')).find((x) => x.name === name && x.variant === variant);
  assert.deepEqual([(await find('Cost dish', 'Half')).flag, (await find('Cost dish', 'Half')).margin], ['thin', 52.4]);
  assert.equal((await find('Cost dish', 'Full')).flag, 'ok');
  assert.equal((await find('Unknown dish')).flag, 'uncosted');
  assert.equal((await find('Crisp corn kernels')).flag, 'no-recipe');
  await M.Outlet.updateOne({ _id: main._id }, { taxInclusive: true });
  assert.deepEqual([(await find('Cost dish', 'Half')).price, (await find('Cost dish', 'Half')).margin], [8000, 50]);
  await M.Outlet.updateOne({ _id: main._id }, { taxInclusive: false });
});

test('roles and outlet walls', async () => {
  for (const path of ['/purchase-orders', '/food-cost', `/stock-variance?from=${today()}&to=${today()}`]) assert.equal((await call('kitchen', 'GET', path)).status, 403);
  assert.equal((await call('cashier', 'GET', '/stock-lots')).status, 403);
  assert.equal((await call('kitchen', 'POST', '/stock-counts', { lines: [] })).status, 403);
  const [po, lot, prep] = await Promise.all([P.PurchaseOrder.findOne(), P.StockLot.findOne(), P.Prep.findOne()]);
  const there = second._id;
  assert.deepEqual(await ok('owner', 'GET', '/purchase-orders', null, there), []);
  assert.deepEqual(await ok('owner', 'GET', '/stock-lots?days=3650', null, there), []);
  assert.equal((await call('owner', 'POST', `/purchase-orders/${po._id}/cancel`, {}, there)).status, 404);
  assert.equal((await call('owner', 'POST', `/stock-lots/${lot._id}/waste`, { qty: 1 }, there)).status, 404);
  assert.equal((await call('owner', 'POST', `/preps/${prep._id}/make`, { times: 1 }, there)).status, 404);
  const mine = await mat('Paneer');
  assert.equal((await call('owner', 'POST', '/stock-counts', { lines: [{ materialId: String(mine._id), expected: mine.stock, counted: 0 }] }, there)).status, 400);
});
