import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { init } from '../src/db.js';
import { startTestDb } from './db.js';

const PASSWORD = 'test-password-123';
let db, server, base, M, S, P, lib, main, second, items, planNo = 0;
const jars = {};

async function call(role, method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(main?._id || '') }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const item = (code) => String(items.find((i) => i.code === code)._id);

const planBody = (more) => ({
  name: `Plan ${++planNo}`, period: 'weekly', price: 150000, taxRate: 5, weekdays: [1, 2, 3, 4, 5, 6], meals: ['lunch'], mealCount: 6, ...more,
});
const newPlan = (more) => ok('manager', 'POST', '/subscriptions/plans', planBody(more));
const buy = (plan, more) => ({ planId: plan._id, name: 'Asha', phone: '9822200001', portions: 2, type: 'pickup', startDate: lib.istDate(), mode: 'cash', ...more });
const sold = async (more, planMore) => {
  const plan = await newPlan(planMore);
  const sub = await ok('cashier', 'POST', '/subscriptions', buy(plan, more));
  return { plan, sub, order: await M.Order.findById(sub.orderId) };
};
/** A plan request waiting for staff, as the public page will save it. */
const asked = async (plan) => S.Subscription.create({
  outletId: main._id, ...S.copyPlan(plan), name: 'Ravi', phone: '9822200002', portions: 1, type: 'pickup', startDate: lib.istDate(), status: 'requested', token: lib.token(), requestKey: lib.token(),
});

before(async () => {
  db = await startTestDb();
  process.env.JWT_SECRET = 'x'.repeat(40);
  M = await import('../src/models.js');
  lib = await import('../src/lib.js');
  S = await import('../src/services/subscriptions.js');
  P = await import('../src/services/printing.js');
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  await init();
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  second = await M.Outlet.findOne({ code: 'JN' });
  items = await M.Item.find({ outletId: main._id });
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) {
    const r = await call(role, 'POST', '/login', { loginId: role, password: PASSWORD });
    jars[role] = r.cookie.split(';')[0];
  }
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await db?.stop();
});

test('selling a plan makes one paid bill', async () => {
  const { sub, order } = await sold();
  assert.equal(sub.status, 'active');
  assert.equal(sub.mealsLeft, 6);
  assert.ok(sub.endDate);
  assert.ok(!('token' in sub));
  assert.equal(order.status, 'paid');
  assert.equal(order.stage, 'delivered');
  assert.equal(order.type, 'pickup');
  assert.equal(order.channel, 'pos');
  assert.equal(order.totals.total, 315000);
  assert.ok(order.invoiceNo);
  assert.equal(order.lines.length, 1);
  assert.equal(order.lines[0].qty, 2);
  assert.ok(!order.lines[0].itemId);
  const cash = await M.CashMove.find({ ref: order.invoiceNo });
  assert.equal(cash.length, 1);
  assert.equal(cash[0].amount, 315000);
  assert.equal(await M.AuditLog.countDocuments({ outletId: main._id, action: 'Meal plan sold' }), 1);
  const list = await ok('cashier', 'GET', '/subscriptions');
  assert.equal(list[0].mealsLeft, 6);
  assert.ok(list.every((x) => !('token' in x) && !('requestKey' in x)));
});

test('accepting a request bills it once, and rejecting bills nothing', async () => {
  const plan = await newPlan();
  const first = await asked(plan);
  const other = await asked(plan);
  const both = await Promise.all([0, 1].map(() => call('cashier', 'POST', `/subscriptions/${first._id}/accept`, { mode: 'upi', ref: 'U1' })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const saved = await S.Subscription.findById(first._id);
  const order = await M.Order.findById(saved.orderId);
  assert.equal(order.channel, 'web');
  assert.equal(order.payments[0].mode, 'upi');
  assert.equal(await M.Order.countDocuments({ 'lines.name': plan.name }), 1);
  await ok('cashier', 'POST', `/subscriptions/${other._id}/reject`);
  assert.equal((await S.Subscription.findById(other._id)).status, 'rejected');
  assert.equal((await call('cashier', 'POST', `/subscriptions/${other._id}/accept`, { mode: 'cash' })).status, 409);
  assert.equal(await M.Order.countDocuments({ 'lines.name': plan.name }), 1);
});

test('the bill never reaches the kitchen', async () => {
  await M.Outlet.updateOne({ _id: main._id }, { printers: [{ name: 'Hot', host: '10.0.0.9', use: 'Kitchen' }] });
  const { order } = await sold();
  const tickets = await ok('kitchen', 'GET', '/kitchen');
  assert.ok(!tickets.some((t) => String(t.orderId) === String(order._id)));
  const outlet = await M.Outlet.findById(main._id);
  await P.printKot(outlet, order, order.lines[0].kotNo);
  assert.equal(await P.PrintJob.countDocuments({ outletId: main._id }), 0);
  await M.Outlet.updateOne({ _id: main._id }, { printers: [] });
});

test('reports keep plan lines apart from menu dishes', async () => {
  const a = await sold();
  const b = await sold();
  const today = lib.istDate();
  const performance = await ok('manager', 'GET', `/insights/menu?from=${today}&to=${today}`);
  assert.ok(!performance.rows.some((r) => [a.plan.name, b.plan.name].includes(r.name)));
  const categories = await ok('manager', 'GET', `/reports/categories?from=${today}&to=${today}`);
  assert.ok(categories.rows.some((r) => r._id === 'Meal plans'));
  assert.ok(!categories.rows.some((r) => r._id === 'Removed items'));
  assert.ok((await ok('cashier', 'GET', '/favourites')).every(Boolean));
});

test('changing a plan leaves sold subscriptions alone', async () => {
  const { plan, sub } = await sold();
  const changed = await ok('manager', 'PATCH', `/subscriptions/plans/${plan._id}`, { price: 200000, mealCount: 12 });
  assert.equal(changed.price, 200000);
  const kept = await S.Subscription.findById(sub._id);
  assert.equal(kept.price, 150000);
  assert.equal(kept.mealCount, 6);
});

test('a plan cannot hold more meals than its days allow', async () => {
  assert.equal((await call('manager', 'POST', '/subscriptions/plans', planBody({ mealCount: 301 }))).status, 400);
  assert.equal((await call('manager', 'POST', '/subscriptions/plans', planBody({ mealCount: 0 }))).status, 400);
  const plan = await newPlan({ mealCount: 300 });
  assert.equal((await call('manager', 'PATCH', `/subscriptions/plans/${plan._id}`, { weekdays: [1] })).status, 400);
  assert.equal((await call('manager', 'PATCH', `/subscriptions/plans/${plan._id}`, { mealCount: 301 })).status, 400);
  assert.equal((await call('manager', 'POST', '/subscriptions/plans', planBody({ name: plan.name }))).status, 409);
});

test('a dated menu wins over the weekday menu', async () => {
  const plan = await newPlan();
  const url = `/subscriptions/plans/${plan._id}/menu`;
  // 2030-01-07 is a Monday.
  const weekly = [{ itemId: item('RC01'), qty: 1 }];
  const dated = [{ itemId: item('TN02'), variant: 'Half', qty: 2 }];
  await ok('manager', 'PUT', url, { meal: 'lunch', weekday: 1, dishes: weekly });
  await ok('manager', 'PUT', url, { meal: 'lunch', date: '2030-01-07', dishes: dated });
  assert.deepEqual(await S.menuFor(plan._id, '2030-01-07', 'lunch'), [{ itemId: item('TN02'), variant: 'Half', qty: 2 }]);
  assert.deepEqual(await S.menuFor(plan._id, '2030-01-14', 'lunch'), [{ itemId: item('RC01'), variant: '', qty: 1 }]);
  assert.equal(await S.menuFor(plan._id, '2030-01-14', 'dinner'), null);
  assert.equal((await ok('manager', 'GET', url)).length, 2);
  await ok('manager', 'PUT', url, { meal: 'lunch', date: '2030-01-07', dishes: [] });
  assert.equal((await S.menuFor(plan._id, '2030-01-07', 'lunch'))[0].itemId, item('RC01'));
});

test("a menu can only use this outlet's dishes", async () => {
  const plan = await newPlan();
  const url = `/subscriptions/plans/${plan._id}/menu`;
  const other = await M.Item.create({ outletId: second._id, code: 'X1', name: 'Elsewhere', price: 100 });
  const put = async (dish) => (await call('manager', 'PUT', url, { meal: 'lunch', weekday: 1, dishes: [dish] })).status;
  assert.equal(await put({ itemId: String(other._id), qty: 1 }), 400);
  assert.equal(await put({ itemId: item('TN02'), variant: 'Huge', qty: 1 }), 400);
  assert.equal(await put({ itemId: item('TN02'), qty: 1 }), 400);
  assert.equal(await put({ itemId: item('RC01'), variant: 'Half', qty: 1 }), 400);
  // Butter chicken needs a spice level, which a plan meal cannot choose.
  assert.equal(await put({ itemId: item('MN02'), qty: 1 }), 400);
  assert.equal((await call('manager', 'PUT', url, { meal: 'lunch', dishes: [] })).status, 400);
});

test('settings must make sense', async () => {
  const s = await ok('manager', 'GET', '/subscriptions/settings');
  assert.deepEqual([s.notifyAt, s.cutoff, s.lunch, s.dinner], ['17:00', '20:00', { createAt: '09:00', createUntil: '15:00' }, { createAt: '16:00', createUntil: '22:00' }]);
  const patch = async (b) => (await call('manager', 'PATCH', '/subscriptions/settings', b)).status;
  assert.equal(await patch({ notifyAt: '19:30', cutoff: '20:00' }), 400);
  assert.equal(await patch({ cutoff: '23:30' }), 400);
  assert.equal(await patch({ lunch: { createAt: '12:00', createUntil: '11:00' } }), 400);
  assert.equal(await patch({ cutoff: '21:00' }), 200);
  const after = await ok('manager', 'GET', '/subscriptions/settings');
  assert.equal(after.cutoff, '21:00');
  assert.equal(after.lunch.createAt, '09:00');
});

test('ending early shows what is left and refunds nothing', async () => {
  const { sub, order } = await sold();
  await S.MealSlot.create([
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-07', meal: 'lunch', status: 'made', by: 'x' },
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-08', meal: 'lunch', status: 'made', by: 'x' },
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-09', meal: 'lunch', status: 'skipped', by: 'x' },
  ]);
  const out = await ok('manager', 'POST', `/subscriptions/${sub._id}/end`);
  assert.deepEqual(out, { mealsLeft: 4, share: Math.round((315000 * 4) / 6), orderId: String(order._id) });
  assert.equal((await S.Subscription.findById(sub._id)).status, 'ended');
  assert.equal((await M.Order.findById(order._id)).refunds.length, 0);
  assert.equal((await call('manager', 'POST', `/subscriptions/${sub._id}/end`)).status, 409);
});

test('a replaced link drops the old one and its devices', async () => {
  const { sub } = await sold();
  const before = await ok('cashier', 'GET', `/subscriptions/${sub._id}/link`);
  assert.equal(before.path, `/my-plan/${before.token}`);
  await S.PushDevice.create({ outletId: main._id, subscriptionId: sub._id, endpoint: 'https://fcm.googleapis.com/a', authKey: 'a', publicKey: 'p' });
  const next = await ok('manager', 'POST', `/subscriptions/${sub._id}/link`);
  assert.notEqual(next.token, before.token);
  assert.equal(await S.PushDevice.countDocuments({ subscriptionId: sub._id }), 0);
});

test('roles', async () => {
  const plan = await newPlan();
  const { sub } = await sold();
  const waiting = await asked(plan);
  const menu = `/subscriptions/plans/${plan._id}/menu`;
  // Who may use each route. The owner always may.
  const table = [
    ['GET', '/subscriptions/settings', ['manager']],
    ['PATCH', '/subscriptions/settings', ['manager']],
    ['GET', '/subscriptions/plans', ['manager', 'cashier']],
    ['POST', '/subscriptions/plans', ['manager']],
    ['PATCH', `/subscriptions/plans/${plan._id}`, ['manager']],
    ['GET', menu, ['manager']],
    ['PUT', menu, ['manager']],
    ['GET', '/subscriptions', ['manager', 'cashier']],
    ['POST', '/subscriptions', ['manager', 'cashier']],
    ['POST', `/subscriptions/${waiting._id}/accept`, ['manager', 'cashier']],
    ['POST', `/subscriptions/${waiting._id}/reject`, ['manager', 'cashier']],
    ['POST', `/subscriptions/${sub._id}/end`, ['manager']],
    ['GET', `/subscriptions/${sub._id}/link`, ['manager', 'cashier']],
    ['POST', `/subscriptions/${sub._id}/link`, ['manager']],
  ];
  for (const [method, path, roles] of table) {
    for (const role of ['cashier', 'captain', 'kitchen', 'manager']) {
      // An empty body changes nothing for the allowed roles on routes that need one.
      const { status } = await call(role, method, path, method === 'GET' ? undefined : {});
      if (roles.includes(role)) assert.ok(![401, 403].includes(status), `${role} ${method} ${path} gave ${status}`);
      else assert.equal(status, 403, `${role} ${method} ${path}`);
    }
  }
});
