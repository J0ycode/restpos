import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { init } from '../src/db.js';
import { startTestDb } from './db.js';

const PASSWORD = 'test-password-123';
let db, server, base, M, lib, main, naan;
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
const sale = (qty, more = {}) => ({ type: 'pickup', clientId: randomUUID(), lines: [{ itemId: String(naan._id), qty }], ...more });
const cash = (o) => ({ payments: [{ mode: 'cash', amount: o.totals.total }] });
const userId = async (role) => String((await M.User.findOne({ role }))._id);

before(async () => {
  db = await startTestDb();
  process.env.JWT_SECRET = 'x'.repeat(40);
  M = await import('../src/models.js');
  lib = await import('../src/lib.js');
  await (await import('../src/seed.js')).seed(PASSWORD);
  server = (await import('../src/app.js')).createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  // Every module has its own tables, and all of them are loaded now.
  await init();
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  naan = await M.Item.findOne({ outletId: main._id, code: 'BR02' });
  for (const role of ['owner', 'manager', 'cashier']) jars[role] = (await call(role, 'POST', '/login', { loginId: role, password: PASSWORD })).cookie.split(';')[0];
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await db?.stop();
});

test('a cashier cannot grow a discount by removing items afterwards', async () => {
  const o = await ok('cashier', 'POST', '/orders', sale(1, { fire: false }));
  const big = await ok('cashier', 'POST', `/orders/${o._id}/lines`, { fire: false, lines: [{ itemId: String(naan._id), qty: 9, note: 'extra' }] });
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'flat', value: 6000 } });
  const cut = await ok('cashier', 'POST', `/orders/${o._id}/lines/${big.lines[1]._id}/void`, { reason: 'Changed mind' });
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/bill`)).status, 403);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, cash(cut))).status, 403);
  const approved = await ok('manager', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'flat', value: 6000 } });
  assert.equal((await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(approved))).status, 'paid');
});

test('a public order cannot change a saved customer', async () => {
  await M.Customer.create({ outletId: main._id, phone: '9811111111', name: 'Real Name', address: 'Real address' });
  await ok('guest', 'POST', `/public/store/${main.slug}/orders`, { type: 'delivery', lines: [{ itemId: String(naan._id), qty: 1 }], customer: { phone: '9811111111', name: 'evil.example', address: 'Elsewhere' } });
  const c = await M.Customer.findOne({ phone: '9811111111' });
  assert.deepEqual([c.name, c.address], ['Real Name', 'Real address']);
  assert.equal((await M.Order.findOne({ customerId: c._id })).customer.address, 'Elsewhere');
});

test('managers cannot set pay or attendance for themselves or other managers', async () => {
  const me = await userId('manager');
  const boss = await userId('owner');
  await M.User.updateOne({ _id: boss }, { outletIds: [main._id] });
  for (const id of [me, boss]) {
    assert.equal((await call('manager', 'PUT', '/attendance', { userId: id, date: lib.istDate(), status: 'present' })).status, 403);
    assert.equal((await call('manager', 'POST', '/payroll', { userId: id, month: '2026-06', bonus: 100 })).status, 403);
  }
  await ok('owner', 'PUT', '/attendance', { userId: me, date: lib.istDate(), status: 'present' });
  const staff = await ok('manager', 'GET', '/staff');
  assert.equal(staff.find((u) => u._id === boss).salary, undefined);
  assert.ok(staff.find((u) => u.role === 'cashier').salary >= 0);
});

test('only the owner can change where UPI payments go, and the change is logged', async () => {
  assert.equal((await call('manager', 'PATCH', `/outlets/${main._id}`, { upiId: 'other@bank' })).status, 403);
  await ok('manager', 'PATCH', `/outlets/${main._id}`, { upiId: main.upiId, footer: 'Thanks' });
  await ok('owner', 'PATCH', `/outlets/${main._id}`, { upiId: 'new@bank' });
  assert.match((await M.AuditLog.findOne({ action: 'Settings changed' }).sort({ _id: -1 })).detail, /demo@example.*new@bank/);
});

test('refunds: repeats refused, points and spend taken back', async () => {
  let o = await ok('cashier', 'POST', '/orders', sale(10, { fire: true, customer: { phone: '9822222222', name: 'Refund Guest' } }));
  o = await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o));
  assert.ok(o.earnedPoints > 0);
  const half = { amount: Math.floor(o.totals.total / 2), mode: 'cash', reason: 'Cold' };
  await ok('manager', 'POST', `/orders/${o._id}/refund`, half);
  assert.equal((await call('manager', 'POST', `/orders/${o._id}/refund`, half)).status, 409);
  await ok('manager', 'POST', `/orders/${o._id}/refund`, { amount: o.totals.total - half.amount, mode: 'cash', reason: 'Rest' });
  const c = await M.Customer.findOne({ phone: '9822222222' });
  assert.deepEqual([c.points, c.spent], [0, 0]);
});

test('a customer with an open order cannot be deleted', async () => {
  const o = await ok('cashier', 'POST', '/orders', sale(1, { customer: { phone: '9833333333', name: 'Open' } }));
  assert.equal((await call('manager', 'DELETE', `/customers/${o.customerId}`)).status, 409);
  await M.Customer.deleteOne({ _id: o.customerId });
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o));
});

test('free meals show in day close and unusual activity', async () => {
  const o = await ok('manager', 'POST', '/orders', sale(2));
  await ok('manager', 'POST', `/orders/${o._id}/no-charge`, { kind: 'staff', reason: 'Dinner' });
  const day = lib.istDate();
  const close = await ok('manager', 'GET', `/insights/day-close?date=${day}`);
  assert.equal(close.day.noCharge.count, 1);
  assert.ok(close.day.noCharge.value > 0);
  const { events } = await ok('manager', 'GET', `/insights/activity?from=${day}&to=${day}`);
  assert.ok(events.some((e) => e.kind === 'free' && e.reason === 'Dinner'));
});

test('reports refuse very long date ranges', async () => {
  assert.equal((await call('manager', 'GET', '/reports/daily?from=2020-01-01&to=2026-01-01')).status, 400);
});

test('an approved discount does not cover dishes added later', async () => {
  const o = await ok('cashier', 'POST', '/orders', sale(1, { fire: false }));
  await ok('manager', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'percent', value: 100, reason: 'Complaint' } });
  const more = await ok('cashier', 'POST', `/orders/${o._id}/lines`, { lines: [{ itemId: String(naan._id), qty: 20 }] });
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/bill`)).status, 403);
  assert.equal((await call('cashier', 'POST', `/orders/${o._id}/settle`, cash(more))).status, 403);
  assert.equal((await ok('manager', 'POST', `/orders/${o._id}/bill`)).status, 'billed');
});

test('splitting keeps the discount, customer and service charge', async () => {
  const table = await M.Table.findOne({ outletId: main._id });
  const o = await ok('cashier', 'POST', '/orders', sale(10, { type: 'dinein', tableId: String(table._id), customer: { phone: '9844444444', name: 'Split' } }));
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { waiveService: true });
  const whole = await ok('cashier', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'percent', value: 10 } });
  const { order, created } = await ok('cashier', 'POST', `/orders/${o._id}/split`, { lines: [{ lineId: whole.lines[0]._id, qty: 3 }] });
  assert.equal(order.totals.discount + created.totals.discount, whole.totals.discount);
  assert.ok(Math.abs(order.totals.total + created.totals.total - whole.totals.total) <= 100);
  assert.deepEqual([created.servicePct, created.customer.phone], [0, '9844444444']);
  await ok('cashier', 'POST', `/orders/${created._id}/settle`, cash(created));
  await ok('cashier', 'POST', `/orders/${order._id}/settle`, cash(order));
});

test('an offline sale of a dish that has since sold out is still recorded', async () => {
  await M.Item.updateOne({ _id: naan._id }, { available: false });
  assert.equal((await call('cashier', 'POST', '/orders', sale(1))).status, 409);
  const { computeTotals } = await import('../../shared/billing.js');
  const { total } = computeTotals({ lines: [{ unitPrice: naan.price, qty: 2, taxRate: naan.taxRate, taxType: naan.taxType }], type: 'pickup', packaging: main.packagingFee, taxInclusive: main.taxInclusive, defaultTaxRate: main.defaultTaxRate });
  const paid = await call('cashier', 'POST', '/orders', sale(2, { placedAt: new Date().toISOString(), payments: [{ mode: 'cash', amount: total }] }));
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  await M.Item.updateOne({ _id: naan._id }, { available: true });
  const note = { clientId: randomUUID(), total: 5000, placedAt: new Date().toISOString(), error: 'x' };
  assert.equal((await call('cashier', 'POST', '/orders/discarded', note)).status, 403);
  await ok('manager', 'POST', '/orders/discarded', note);
  assert.ok(await M.AuditLog.exists({ action: 'Offline sale discarded' }));
});

test('cash expenses cannot exceed the drawer, and only managers delete customers', async () => {
  await ok('cashier', 'POST', '/register/open', { openingCash: 10000 });
  assert.equal((await call('cashier', 'POST', '/register/payout', { amount: 10001, category: 'Misc' })).status, 400);
  await ok('cashier', 'POST', '/register/payout', { amount: 10000, category: 'Misc' });
  const c = await M.Customer.create({ outletId: main._id, phone: '9855555555', name: 'Keep' });
  assert.equal((await call('cashier', 'DELETE', `/customers/${c._id}`)).status, 403);
  await ok('manager', 'DELETE', `/customers/${c._id}`);
});

test('refunds of older bills count today everywhere, and profit drops only by the untaxed part', async () => {
  const day = lib.istDate();
  const read = async () => {
    const [dash, daily, profit, close] = await Promise.all(['/dashboard', `/reports/daily?from=${day}&to=${day}`, `/reports/profit?from=${day}&to=${day}`, `/insights/day-close?date=${day}`].map((p) => ok('manager', 'GET', p)));
    return [dash.now.refunds, daily.rows.reduce((a, r) => a + r.refunds, 0), close.day.refunds.amount, -profit.rows.find((r) => /^Refunds/.test(r.head)).amount];
  };
  const before = await read();
  let o = await ok('cashier', 'POST', '/orders', sale(4));
  o = await ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o));
  await M.Order.updateOne({ _id: o._id }, { paidAt: new Date(Date.now() - 3 * 86400000) });
  await ok('manager', 'POST', `/orders/${o._id}/refund`, { amount: o.totals.total, mode: 'upi', reason: 'Late' });
  const gone = (await read()).map((v, i) => v - before[i]);
  assert.deepEqual(gone.slice(0, 3), Array(3).fill(o.totals.total));
  assert.ok(Math.abs(gone[3] - o.totals.taxable) <= 1);
});

test('stock and records that would break later are refused', async () => {
  const bottle = await M.Material.findOne({ outletId: main._id, name: 'Water bottle' });
  assert.equal((await call('manager', 'POST', `/materials/${bottle._id}/adjust`, { kind: 'wastage', qty: bottle.stock + 1, note: 'x' })).status, 400);
  await ok('manager', 'POST', `/materials/${bottle._id}/adjust`, { kind: 'wastage', qty: 1, note: 'Broken' });
  assert.equal((await call('manager', 'PATCH', `/materials/${bottle._id}`, { unit: 'l' })).status, 409);
  const item = await M.Item.findOne({ outletId: main._id, 'addonGroupIds.0': { $exists: true } });
  assert.equal((await call('manager', 'DELETE', `/addons/${item.addonGroupIds[0]}`)).status, 409);
  assert.equal((await call('manager', 'POST', '/addons', { name: 'Bad', min: 3, max: 1, options: [{ name: 'A', price: 0 }] })).status, 400);
  assert.equal((await call('manager', 'POST', '/coupons', { code: 'BACK', kind: 'flat', value: 100, validFrom: '2026-12-31', validTo: '2026-12-01' })).status, 400);
  assert.equal((await call('manager', 'POST', '/expenses', { date: '2099-01-01', category: 'Rent', amount: 100, mode: 'upi' })).status, 400);
  assert.equal((await call('owner', 'PATCH', `/outlets/${main._id}`, { gstin: 'ABC' })).status, 400);
  const pay = await ok('manager', 'GET', `/payroll?month=${lib.istDate().slice(0, 7)}`);
  const staff = await M.User.findOne({ role: 'captain' });
  assert.ok(pay.every((p) => p.userId !== String(item._id)) && !pay.some((p) => p.name === 'Dev Menon'));
  assert.equal((await call('manager', 'POST', '/payroll', { userId: String(staff._id), month: '2026-02' })).status, 400);
});

test('cash expenses: no edits, and deleting puts the cash back in the same drawer', async () => {
  const drawer = async () => (await ok('manager', 'GET', '/register')).current.expectedCash;
  await ok('cashier', 'POST', '/orders', sale(5)).then((o) => ok('cashier', 'POST', `/orders/${o._id}/settle`, cash(o)));
  const start = await drawer();
  await ok('cashier', 'POST', '/register/payout', { amount: 5000, category: 'Ice' });
  const e = await M.Expense.findOne({ category: 'Ice' });
  assert.equal((await call('manager', 'PATCH', `/expenses/${e._id}`, { mode: 'upi' })).status, 409);
  await ok('manager', 'DELETE', `/expenses/${e._id}`);
  assert.equal(await drawer(), start);
  const s = await M.Supplier.findOneAndUpdate({ outletId: main._id }, { due: 3000 }, { returnDocument: 'after' });
  await ok('manager', 'POST', `/suppliers/${s._id}/pay`, { amount: 3000, mode: 'cash' });
  assert.equal(await drawer(), start - 3000);
});

test('accepting a guest order leaves held dishes on hold, and an emptied order frees its table', async () => {
  const table = await M.Table.findOne({ outletId: main._id, name: 'T7' });
  let o = await ok('cashier', 'POST', '/orders', sale(1, { type: 'dinein', tableId: String(table._id), fire: false }));
  const water = await M.Item.findOne({ outletId: main._id, name: 'Water bottle' });
  await ok('guest', 'POST', `/public/table/${table.token}/orders`, { lines: [{ itemId: String(water._id), qty: 1 }] });
  o = await ok('cashier', 'POST', `/orders/${o._id}/accept`);
  assert.deepEqual(o.lines.map((l) => l.status), ['new', water.station ? 'queued' : 'ready']);
  const empty = await ok('cashier', 'POST', '/orders', sale(1, { type: 'dinein', tableId: String((await M.Table.findOne({ outletId: main._id, name: 'T8' }))._id), fire: false }));
  assert.equal((await ok('cashier', 'POST', `/orders/${empty._id}/lines/${empty.lines[0]._id}/void`, { reason: 'Left' })).status, 'cancelled');
});

test('guest orders: one key makes one order, a later phone waits for staff, and a refused round says why', async () => {
  const water = await M.Item.findOne({ outletId: main._id, name: 'Water bottle' });
  const lines = [{ itemId: String(water._id), qty: 1 }];
  const web = { type: 'pickup', lines, customer: { name: 'Ila', phone: '9811100011' }, key: randomUUID() };
  const slug = (await M.Outlet.findById(main._id)).slug;
  const tracks = await Promise.all([1, 2, 3].map(() => ok('guest', 'POST', `/public/store/${slug}/orders`, web)));
  assert.equal(new Set(tracks.map((x) => x.track)).size, 1);
  assert.equal(await M.Order.countDocuments({ guestKeys: web.key }), 1);

  // The same request arriving several times at once adds its dishes once, on a free table and on an open bill.
  const busy = await M.Table.findOne({ outletId: main._id, name: 'F2' });
  for (const total of [1, 2]) {
    const twin = { lines, key: randomUUID() };
    const links = await Promise.all([1, 2, 3, 4, 5].map(() => ok('guest', 'POST', `/public/table/${busy.token}/orders`, twin)));
    assert.equal(new Set(links.map((x) => x.track)).size, 1);
    const bills = await M.Order.find({ outletId: main._id, tableId: busy._id });
    assert.deepEqual(bills.map((b) => b.lines.length), [total]);
  }

  const table = await M.Table.findOne({ outletId: main._id, name: 'R4' });
  const url = `/public/table/${table.token}/orders`;
  const { track } = await ok('guest', 'POST', url, { lines, key: randomUUID() });
  const o = await M.Order.findOne({ $or: [{ trackToken: track }, { 'guestLinks.token': track }] });
  await ok('cashier', 'POST', `/orders/${o._id}/accept`);
  const again = { lines, customer: { name: 'Ila', phone: '9811100022' }, key: randomUUID() };
  await ok('guest', 'POST', url, again);
  await ok('guest', 'POST', url, again);
  const now = await M.Order.findById(o._id);
  assert.equal(now.lines.length, 2);
  assert.ok(now.guestLinks.some((g) => g.customer?.phone === '9811100022'));
  assert.equal(now.customerId, undefined);
  await ok('cashier', 'POST', `/orders/${o._id}/reject`, { reason: 'Finished for today' });
  assert.deepEqual((await ok('guest', 'GET', `/public/track/${track}`)).lines.map((l) => l.refused), [undefined, 'Finished for today']);
  assert.match((await call('guest', 'GET', '/public/track/abc')).body.error, /^This link is not valid/);
});

test('splitting a bill does not approve a bigger discount', async () => {
  const two = () => ok('cashier', 'POST', '/orders', sale(10, { fire: false, lines: [{ itemId: String(naan._id), qty: 10 }, { itemId: String(naan._id), qty: 10, note: 'Second' }] }));
  const half = (o) => ok('cashier', 'POST', `/orders/${o._id}/split`, { lines: [{ lineId: o.lines[1]._id, qty: 10 }] });
  const cut = (o) => ok('cashier', 'POST', `/orders/${o._id}/lines/${o.lines[0]._id}/void`, { qty: 9, reason: 'Changed mind' });

  let o = await two();
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { discount: { kind: 'percent', value: main.maxCashierDiscount } });
  for (const bill of Object.values(await half(o))) {
    await cut(bill);
    assert.equal((await call('cashier', 'POST', `/orders/${bill._id}/bill`)).status, 403);
  }

  await M.Coupon.create({ outletId: main._id, code: 'SPLIT20', kind: 'percent', value: 20 });
  o = await two();
  await ok('cashier', 'PATCH', `/orders/${o._id}`, { couponCode: 'SPLIT20' });
  for (const bill of Object.values(await half(o))) {
    const { totals } = await cut(bill);
    assert.equal(totals.discount, Math.round(totals.subtotal * 0.2));
  }
});

test('a manager cannot take over an account that has no outlet', async () => {
  const lost = await M.User.create({ name: 'Lost', loginId: 'lost', role: 'cashier', outletIds: [], passwordHash: 'x' });
  assert.equal((await call('manager', 'PATCH', `/staff/${lost._id}`, { outletIds: [String(main._id)], password: 'taken-over-123' })).status, 403);
  await ok('owner', 'PATCH', `/staff/${lost._id}`, { outletIds: [String(main._id)] });
  assert.equal((await call('owner', 'PATCH', `/staff/${lost._id}`, { outletIds: [] })).status, 400);
});

test('a guest at a table cannot put a customer on an open bill until staff accept', async () => {
  const taken = await M.Order.distinct('tableId', { status: { $in: ['open', 'billed'] } });
  const table = await M.Table.findOne({ outletId: main._id, _id: { $nin: taken } });
  const o = await ok('cashier', 'POST', '/orders', sale(1, { type: 'dinein', tableId: String(table._id) }));
  const ask = () => ok('nobody', 'POST', `/public/table/${table.token}/orders`, { lines: [{ itemId: String(naan._id), qty: 1 }], customer: { phone: '9855555555', name: 'Guest' }, key: randomUUID() });
  const now = () => M.Order.findById(o._id).lean();
  await ask();
  assert.equal((await now()).customerId, undefined);
  await ok('cashier', 'POST', `/orders/${o._id}/reject`, { reason: 'Not at the table' });
  assert.equal((await now()).customerId, undefined);
  assert.ok((await now()).guestLinks.every((g) => !g.customer?.phone));
  await ask();
  await ok('cashier', 'POST', `/orders/${o._id}/accept`);
  assert.equal((await now()).customer.phone, '9855555555');
  assert.ok((await now()).customerId);
});
