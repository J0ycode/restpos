import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { computeTotals, equalParts, lastRound, lineOff, quickAdd } from '../../shared/billing.js';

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
    const r = await call(role, 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD });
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

const pay = (o, mode = 'cash') => ({ payments: [{ mode, amount: o.totals.total }] });
const audits = (action) => M.AuditLog.find({ outletId: main._id, action });

test('shared helpers: equal parts, quick add, last round', () => {
  for (const [total, n] of [[10000, 3], [100, 7], [99900, 20], [5, 2]]) {
    const parts = equalParts(total, n);
    assert.equal(parts.length, n);
    assert.equal(parts.reduce((a, b) => a + b), total);
    const whole = total >= n * 100;
    assert.ok(Math.max(...parts) - Math.min(...parts) <= (whole ? 100 : 1));
    if (whole) assert.ok(parts.every((p) => p % 100 === 0));
  }
  assert.deepEqual(quickAdd('3*BR02'), { qty: 3, text: 'BR02' });
  assert.deepEqual(quickAdd(' 12 * naan '), { qty: 12, text: 'naan' });
  assert.deepEqual(quickAdd('BR02'), { qty: 1, text: 'BR02' });
  assert.deepEqual(quickAdd('0*x'), { qty: 1, text: 'x' });
  const l = (name, sentAt, status = 'queued') => ({ itemId: name, name, sentAt, status, qty: 2, addons: [{ optionId: 'a' }] });
  const round = lastRound([l('Old', '2026-01-01T10:00:00Z'), l('New', '2026-01-01T11:00:00Z'), l('Gone', '2026-01-01T12:00:00Z', 'void'), l('Draft', undefined, 'new')]);
  assert.deepEqual(round.map((x) => [x.name, x.choice.qty, x.choice.addons]), [['New', 2, ['a']]]);
  assert.deepEqual(lastRound([]), []);
});

test('item discounts lower tax, and splitting a line never changes the sum', () => {
  const line = (unitPrice, qty, taxRate, off) => ({ unitPrice, qty, taxRate, status: 'new', off });
  const t = computeTotals({ type: 'pickup', lines: [line(10000, 2, 5, { kind: 'free' }), line(10000, 1, 18, { kind: 'percent', value: 10 }), line(5000, 2, 5, { kind: 'flat', value: 1000 })], discount: { kind: 'percent', value: 10 } });
  assert.equal(t.subtotal, 40000);
  assert.equal(t.itemOff, 23000);
  assert.equal(t.discount, 23000 + 1700);
  assert.deepEqual(t.taxes.map((x) => [x.rate, x.taxable]), [[5, 7200], [18, 8100]]);
  const off = { kind: 'percent', value: 33 };
  assert.equal(lineOff(line(999, 3, 5, off)), lineOff(line(999, 1, 5, off)) + lineOff(line(999, 2, 5, off)));
});

test('item discount: manager only, reason needed, audited, part of a line', async () => {
  let o = await ok('cashier', 'POST', '/orders', order({ lines: [{ itemId: item('BR02'), qty: 3 }] }));
  const url = `/orders/${o._id}/lines/${o.lines[0]._id}/discount`;
  const each = o.lines[0].unitPrice;
  assert.equal((await call('cashier', 'POST', url, { kind: 'free', reason: 'x' })).status, 403);
  assert.equal((await call('manager', 'POST', url, { kind: 'free' })).status, 400);
  assert.equal((await call('manager', 'POST', url, { kind: 'percent', value: 101, reason: 'x' })).status, 400);
  assert.equal((await call('manager', 'POST', url, { kind: 'flat', value: each + 1, reason: 'x' })).status, 400);
  assert.equal((await call('manager', 'POST', url, { kind: 'free', reason: 'x', qty: 4 })).status, 400);
  const flour = await stock('Wheat flour');
  o = await ok('manager', 'POST', url, { kind: 'free', reason: 'Burnt', qty: 1 });
  assert.equal(await stock('Wheat flour'), flour);
  assert.deepEqual(o.lines.map((l) => [l.qty, l.off?.kind]), [[2, undefined], [1, 'free']]);
  assert.equal(o.totals.itemOff, each);
  assert.equal(o.totals.subtotal, each * 3);
  assert.equal(o.lines[1].off.by, (await M.User.findOne({ role: 'manager' })).name);
  assert.equal((await audits('Complimentary item')).length, 1);
  // The manager's item discount does not use up the cashier's own limit.
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'percent', value: 10 } });
  assert.equal((await call('cashier', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'percent', value: 11 } })).status, 403);
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { discount: null });
  o = await ok('manager', 'POST', `/orders/${o._id}/lines/${o.lines[1]._id}/discount`, { kind: 'none' });
  assert.equal(o.totals.discount, 0);
  assert.equal(o.lines[1].off, undefined);
  o = await ok('cashier', 'POST', `/orders/${o._id}/bill`);
  assert.equal((await call('manager', 'POST', url, { kind: 'free', reason: 'x' })).status, 409);
});

test('an order of only complimentary items closes at zero', async () => {
  let o = await ok('cashier', 'POST', '/orders', order());
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { packaging: 0 });
  o = await ok('manager', 'POST', `/orders/${o._id}/lines/${o.lines[0]._id}/discount`, { kind: 'free', reason: 'Regular guest' });
  assert.equal(o.totals.total, 0);
  o = await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 0 }] });
  assert.equal(o.status, 'paid');
});

test('no charge: uses stock, still reaches the kitchen, never counts as a sale', async () => {
  const day = lib.istDate();
  const { REPORTS } = await import('../src/services/reports.js');
  const names = Object.keys(REPORTS).filter((n) => !['consumption', 'profit', 'voids'].includes(n));
  const read = async () => Object.fromEntries(await Promise.all(names.map(async (n) => [n, (await ok('manager', 'GET', `/reports/${n}?from=${day}&to=${day}`)).rows])));
  const reports = await read();
  const flour = await stock('Wheat flour');
  let o = await ok('cashier', 'POST', '/orders', order({ fire: false, customer: { phone: '98000 00077' } }));
  const url = `/orders/${o._id}/no-charge`;
  assert.equal((await call('cashier', 'POST', url, { kind: 'staff', reason: 'x' })).status, 403);
  assert.equal((await call('manager', 'POST', url, { kind: 'staff' })).status, 400);
  assert.equal((await call('manager', 'POST', url, { kind: 'friend', reason: 'x' })).status, 400);
  o = await ok('manager', 'POST', url, { kind: 'staff', reason: 'Night shift' });
  assert.equal(o.status, 'nocharge');
  assert.deepEqual([o.totals.total, o.totals.tax, o.totals.taxable, o.totals.waived, o.invoiceNo], [0, 0, 0, 12000, undefined]);
  assert.ok(Math.abs((await stock('Wheat flour')) - (flour - 0.18)) < 1e-6);
  assert.match((await audits('No charge'))[0].detail, /staff meal worth 120\.00 \(Night shift\)/);
  assert.equal((await M.Customer.findOne({ phone: '9800000077' })).spent, 0);

  const ticket = (await ok('kitchen', 'GET', '/kitchen')).find((t) => t.orderId === o._id);
  await ok('kitchen', 'POST', `/kitchen/${o._id}`, { lineIds: ticket.lines.map((l) => l._id), status: 'ready' });
  o = await ok('cashier', 'GET', `/orders/${o._id}`);
  assert.deepEqual([o.status, o.stage, o.totals.total], ['nocharge', 'ready', 0]);
  assert.ok((await ok('cashier', 'GET', '/orders')).some((x) => x._id === o._id));
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: 0 }] })).status, 409);
  assert.equal((await call('manager', 'POST', url, { kind: 'staff', reason: 'x' })).status, 409);
  assert.deepEqual(await read(), reports);
});

test('no charge frees the table', async () => {
  const t = { type: 'dinein', tableId: String(table('T1')._id) };
  const o = await ok('captain', 'POST', '/orders', order(t));
  await ok('manager', 'POST', `/orders/${o._id}/no-charge`, { kind: 'guest', reason: 'Food critic' });
  await ok('captain', 'POST', '/orders', order(t));
});

test('tips stay out of the bill and cash tips go in the drawer', async () => {
  await ok('cashier', 'POST', '/register/open', { openingCash: 50000 });
  let o = await ok('cashier', 'POST', '/orders', order());
  const { total, taxable } = o.totals;
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { ...pay(o), tip: { mode: 'due', amount: 100 } })).status, 400);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { ...pay(o), tip: { mode: 'cash', amount: -1 } })).status, 400);
  o = await ok('cashier', 'POST', `/orders/${o._id}/settle`, { ...pay(o), tip: { mode: 'cash', amount: 2000 } });
  assert.deepEqual([o.totals.total, o.totals.taxable], [total, taxable]);
  assert.deepEqual(o.tips.map((x) => [x.mode, x.amount]), [['cash', 2000]]);
  assert.equal((await ok('manager', 'GET', '/register')).current.expectedCash, 50000 + total + 2000);
  // A card tip at the counter in one go leaves the drawer alone.
  assert.equal((await call('cashier', 'POST', '/orders', order({ tip: { mode: 'card', amount: 500 } }))).status, 400);
  const c = await ok('cashier', 'POST', '/orders', order({ ...pay(o, 'card'), tip: { mode: 'card', amount: 500 } }));
  assert.equal(c.tips[0].amount, 500);
  const { current } = await ok('manager', 'GET', '/register');
  assert.equal(current.expectedCash, 50000 + total + 2000);
  assert.deepEqual(current.moves.map((m) => m.kind).sort(), ['sale', 'tip']);
});

test('a bill paid in equal parts adds up to the paisa', async () => {
  const o = await ok('cashier', 'POST', '/orders', order());
  const parts = equalParts(o.totals.total, 11);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, { payments: parts.slice(1).map((amount) => ({ mode: 'upi', amount })) })).status, 409);
  const paid = await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: parts.map((amount, i) => ({ mode: i % 2 ? 'upi' : 'cash', amount })) });
  assert.equal(paid.payments.length, 11);
  assert.equal(paid.payments.reduce((a, p) => a + p.amount, 0), o.totals.total);
});

test('favourites rank by quantity sold in this outlet and skip removed items', async () => {
  const big = await ok('cashier', 'POST', '/orders', order({ lines: [{ itemId: item('BR01'), qty: 500 }] }));
  assert.equal((await ok('captain', 'GET', '/favourites'))[0], item('BR01'));
  await ok('manager', 'POST', `/orders/${big._id}/cancel`, { reason: 'Test' });
  assert.ok(!(await ok('captain', 'GET', '/favourites')).includes(item('BR01')));
  assert.equal((await call('kitchen', 'GET', '/favourites')).status, 403);
  assert.deepEqual(await ok('owner', 'GET', '/favourites', null, { outlet: second._id }), []);
});

test('a second round can be added to a saved order', async () => {
  let o = await ok('captain', 'POST', '/orders', order());
  const more = lastRound(o.lines).map((x) => x.choice);
  o = await ok('captain', 'POST', `/orders/${o._id}/lines`, { lines: more, fire: false });
  assert.deepEqual(o.lines.map((l) => [l.qty, l.status]), [[2, 'queued'], [2, 'new']]);
  o = await ok('captain', 'POST', `/orders/${o._id}/fire`);
  assert.equal(o.lines[1].status, 'queued');
  assert.notEqual(o.lines[0].kotNo, o.lines[1].kotNo);
});

test('covers can change while the table is open; held orders are listed', async () => {
  let o = await ok('captain', 'POST', '/orders', order({ type: 'dinein', tableId: String(table('T3')._id), covers: 2, fire: false }));
  assert.ok((await ok('captain', 'GET', '/orders')).find((x) => x._id === o._id).lines.every((l) => l.status === 'new'));
  o = await ok('captain', 'PATCH', `/orders/${o._id}`, { covers: 5 });
  assert.equal(o.covers, 5);
  assert.equal((await call('captain', 'PATCH', `/orders/${o._id}`, { covers: 0 })).status, 400);
});

test('sending again after a lost reply never doubles or drops dishes', async () => {
  const first = order({ type: 'dinein', tableId: String(tables.find((t) => t.name === 'R2')._id) });
  await M.Order.updateMany({ tableId: first.tableId, status: { $in: ['open', 'billed'] } }, { status: 'cancelled' });
  const o = await ok('captain', 'POST', '/orders', first);
  assert.equal((await ok('captain', 'POST', '/orders', first))._id, o._id);
  const changed = await call('captain', 'POST', '/orders', { ...first, lines: [...first.lines, { itemId: item('DR01'), qty: 1 }] });
  assert.equal(changed.status, 412);

  assert.equal((await call('captain', 'POST', '/orders', order({ type: 'pickup', paperTicket: true }))).status, 400);

  const round = { key: randomUUID(), lines: [{ itemId: item('DR01'), qty: 1 }] };
  const send = (r = round) => call('captain', 'POST', `/orders/${o._id}/lines`, r);
  const replies = await Promise.all([send(), send()]);
  assert.deepEqual(replies.map((r) => r.status), [200, 200]);
  assert.equal((await send()).body.lines.length, 2);
  assert.equal((await send({ ...round, lines: [{ itemId: item('DR01'), qty: 3 }] })).status, 412);
  assert.equal((await send({ ...round, key: randomUUID() })).body.lines.length, 3);
});
