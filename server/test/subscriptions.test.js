import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { init, models, sql } from '../src/db.js';
import { billSlip } from '../src/services/escpos.js';
import { addDays } from '../src/services/meal-dates.js';
import { startTestDb } from './db.js';

const PASSWORD = 'test-password-123';
let db, server, base, M, S, P, lib, main, second, items, planNo = 0;
const jars = {};

async function call(role, method, path, body, outlet = main) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(outlet?._id || '') }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const item = (code) => String(items.find((i) => i.code === code)._id);
/** A date some days from now. From two days ahead the cutoff has never passed. */
const later = (days = 2) => new Date(Date.parse(lib.istDate()) + days * 86400000).toISOString().slice(0, 10);
/** What a dish on a menu shows besides its size and quantity. */
const lookOf = async (code) => {
  const { name, diet, categoryId } = items.find((i) => i.code === code);
  return { name, diet, photo: null, category: (await M.Category.findById(categoryId)).name };
};
const startsOn = (sub, startDate) => S.Subscription.updateOne({ _id: sub._id }, { startDate });

const planBody = (more) => ({
  name: `Plan ${++planNo}`, period: 'weekly', price: 150000, taxRate: 5, weekdays: [1, 2, 3, 4, 5, 6], meals: ['lunch'], mealCount: 6, ...more,
});
const newPlan = (more) => ok('manager', 'POST', '/subscriptions/plans', planBody(more));
const buy = (plan, more) => ({ planId: plan._id, name: 'Asha', phone: '9822200001', portions: 2, type: 'pickup', startDate: later(), mode: 'cash', ...more });
const sold = async (more, planMore) => {
  const plan = await newPlan(planMore);
  const sub = await ok('cashier', 'POST', '/subscriptions', buy(plan, more));
  return { plan, sub, order: await M.Order.findById(sub.orderId) };
};
/** A plan request waiting for staff, as the public page will save it. */
const asked = async (plan) => S.Subscription.create({
  outletId: main._id, ...S.copyPlan(plan), name: 'Ravi', phone: '9822200002', portions: 1, type: 'pickup', startDate: later(), status: 'requested', token: lib.token(), requestKey: lib.token(),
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
  const { sub, order } = await sold(undefined, { mealCount: 11 });
  await S.MealSlot.create([
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-07', meal: 'lunch', status: 'made', by: 'x' },
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-08', meal: 'lunch', status: 'made', by: 'x' },
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-09', meal: 'lunch', status: 'skipped', by: 'x' },
    { outletId: main._id, subscriptionId: sub._id, date: '2030-01-10', meal: 'lunch', status: 'made', by: 'x' },
  ]);
  const out = await ok('manager', 'POST', `/subscriptions/${sub._id}/end`);
  // 315000 × 8 / 11 is 229090.9 paise.
  assert.deepEqual(out, { mealsLeft: 8, share: 229091, orderId: String(order._id) });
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

test('a sale sent again after its link was replaced is still one bill', async () => {
  const plan = await newPlan();
  const body = buy(plan, { key: crypto.randomUUID(), phone: '9822200077' });
  const sub = await ok('cashier', 'POST', '/subscriptions', body);
  const { token } = await ok('manager', 'POST', `/subscriptions/${sub._id}/link`);
  const again = await ok('cashier', 'POST', '/subscriptions', body);
  assert.equal(again._id, sub._id);
  assert.ok(!JSON.stringify(again).includes(token) && !('requestKey' in again));
  assert.equal(await M.Order.countDocuments({ 'lines.name': plan.name }), 1);
  assert.equal(await S.Subscription.countDocuments({ planId: plan._id }), 1);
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
    ['PATCH', `/subscriptions/${sub._id}`, ['manager', 'cashier']],
    ['POST', `/subscriptions/${sub._id}/end`, ['manager']],
    ['GET', `/subscriptions/${sub._id}/link`, ['manager', 'cashier']],
    ['POST', `/subscriptions/${sub._id}/link`, ['manager']],
    ['GET', `/subscriptions/day?date=${lib.istDate()}`, ['manager', 'cashier']],
    ['POST', `/subscriptions/slots/${sub._id}/cancel`, ['manager', 'cashier']],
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

test("another outlet's staff find nothing", async () => {
  const PATHS = {
    '/subscriptions/plans/:id': (x) => `/subscriptions/plans/${x.plan._id}`,
    '/subscriptions/plans/:id/menu': (x) => `/subscriptions/plans/${x.plan._id}/menu`,
    '/subscriptions/slots/:id/cancel': (x) => `/subscriptions/slots/${x.slot._id}/cancel`,
    '/subscriptions/extras/:id/accept': (x) => `/subscriptions/extras/${x.extra._id}/accept`,
    '/subscriptions/extras/:id/reject': (x) => `/subscriptions/extras/${x.extra._id}/reject`,
    '/subscriptions/:id/accept': (x) => `/subscriptions/${x.waiting._id}/accept`,
    '/subscriptions/:id/reject': (x) => `/subscriptions/${x.waiting._id}/reject`,
  };
  // Correct bodies, so only the outlet can be the reason for a refusal.
  const BODIES = {
    'PATCH /subscriptions/plans/:id': { price: 100 },
    'PUT /subscriptions/plans/:id/menu': { meal: 'lunch', weekday: 1, dishes: [] },
    'PATCH /subscriptions/:id': { name: 'Changed' },
    'POST /subscriptions/:id/accept': { mode: 'cash', startDate: later() },
    'POST /subscriptions/:id/skip': { date: later(), meal: 'lunch' },
    'POST /subscriptions/:id/unskip': { date: later(), meal: 'lunch' },
  };
  const { plan, sub } = await sold(undefined, { weekdays: [0, 1, 2, 3, 4, 5, 6] });
  const waiting = await asked(plan);
  await ok('manager', 'PUT', `/subscriptions/plans/${plan._id}/menu`, { meal: 'lunch', weekday: 1, dishes: [{ itemId: item('RC01'), qty: 1 }] });
  const slot = await S.MealSlot.create({ outletId: main._id, subscriptionId: sub._id, date: later(3), meal: 'lunch', status: 'made', by: 'x', orderId: sub.orderId });
  const extra = await S.MealExtra.create({ outletId: main._id, subscriptionId: sub._id, date: later(4), meal: 'lunch', itemId: item('RC01'), variant: '', qty: 1, name: 'Rice', unitPrice: 100 });
  const ours = { plan, sub, waiting, slot, extra };
  const passwordHash = await lib.hashPassword(PASSWORD);
  for (const role of ['manager', 'cashier']) {
    await M.User.create({ name: `Other ${role}`, loginId: `other-${role}`, role, outletIds: [second._id], passwordHash });
    jars[`other-${role}`] = (await call(`other-${role}`, 'POST', '/login', { loginId: `other-${role}`, password: PASSWORD })).cookie.split(';')[0];
  }
  const state = async () => JSON.stringify(await Promise.all([S.Plan, S.PlanMenu, S.Subscription, S.MealSlot, S.MealExtra, M.Order].map((X) => X.find({ outletId: main._id }).sort({ _id: 1 }).lean())));
  const before = await state();
  // Read from the router, so a route added later is checked too.
  const { default: router } = await import('../src/modules/subscriptions.js');
  const routes = router.stack.map((l) => l.route).filter((x) => x?.path.includes(':id')).flatMap((x) => Object.keys(x.methods).map((m) => [m.toUpperCase(), x.path]));
  assert.ok(routes.length >= 14, `${routes.length} routes`);
  for (const [method, path] of routes) {
    const url = PATHS[path]?.(ours) ?? path.replace(':id', sub._id);
    const body = method === 'GET' ? undefined : BODIES[`${method} ${path}`] ?? {};
    assert.equal((await call('other-manager', method, url, body, second)).status, 404, `manager ${method} ${path}`);
    // A cashier is stopped by the role on some routes, and by the outlet on the others.
    assert.ok([403, 404].includes((await call('other-cashier', method, url, body, second)).status), `cashier ${method} ${path}`);
    // Naming this outlet instead does not help.
    assert.equal((await call('other-manager', method, url, body)).status, 403, `manager in this outlet, ${method} ${path}`);
  }
  assert.equal(await state(), before);
  await extra.deleteOne();
  await stop(sub);
});

/* ---- the day's meals ---- */
const when = (date, time = '09:00') => new Date(`${date}T${time}:00+05:30`);
const rice = (qty = 1) => [{ itemId: item('RC01'), qty }];
const setMenu = (plan, date, dishes = rice(), meal = 'lunch') => ok('manager', 'PUT', `/subscriptions/plans/${plan._id}/menu`, { meal, date, dishes });
const slotsOf = (sub, more) => S.MealSlot.find({ subscriptionId: sub._id, ...more });
const statusOf = async (sub) => (await S.Subscription.findById(sub._id)).status;
const view = (date, time) => S.dayView(main._id, date, when(date, time));
const warned = (day, plan) => day.warnings.filter((w) => w.planName === plan.name).map((w) => w.kind);
const stop = (sub) => S.Subscription.updateOne({ _id: sub._id }, { status: 'ended' });

test('each due meal is made once', async () => {
  const date = '2030-02-04';
  const { plan, sub } = await sold();
  await setMenu(plan, date, rice(3));
  const dishes = [{ name: items.find((i) => i.code === 'RC01').name, variant: '', qty: 6 }];
  assert.deepEqual((await view(date, '08:00')).dishes, dishes);
  await S.createDueMeals(when(date));
  await S.createDueMeals(when(date));
  await Promise.all([S.createDueMeals(when(date)), S.createDueMeals(when(date))]);
  const slots = await slotsOf(sub);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].status, 'made');
  const orders = await M.Order.find({ 'noCharge.reason': plan.name });
  assert.equal(orders.length, 1);
  const [order] = orders;
  assert.equal(String(slots[0].orderId), String(order._id));
  assert.equal(order.status, 'nocharge');
  assert.equal(order.noCharge.kind, 'plan');
  assert.equal(order.noCharge.by, 'Meal plan');
  assert.equal(order.totals.total, 0);
  assert.equal(order.packaging, 0);
  assert.equal(order.delivery, 0);
  assert.equal(order.lines[0].qty, 6);
  const tickets = await ok('kitchen', 'GET', '/kitchen');
  assert.ok(tickets.some((t) => String(t.orderId) === String(order._id)));
  const day = await view(date, '10:00');
  assert.deepEqual(day.dishes, dishes);
  assert.deepEqual(day.made.map((m) => String(m._id)), [String(slots[0]._id)]);
  assert.deepEqual(warned(day, plan), []);
  assert.ok(!day.ending.some((e) => e.planName === plan.name));
});

test('nothing before 9 AM, catch-up at 2 PM, nothing from 3 PM', async () => {
  const dates = ['2030-02-11', '2030-02-12', '2030-02-13'];
  const { plan, sub } = await sold();
  for (const d of dates) await setMenu(plan, d);
  await S.createDueMeals(when(dates[0], '08:59'));
  assert.equal((await slotsOf(sub)).length, 0);
  await S.createDueMeals(when(dates[1], '14:00'));
  assert.equal((await slotsOf(sub)).length, 1);
  await S.createDueMeals(when(dates[2], '15:00'));
  assert.equal((await slotsOf(sub)).length, 1);
  const day = await view(dates[2], '15:00');
  assert.deepEqual(warned(day, plan), ['missed']);
  assert.deepEqual(day.dishes, []);
  // Today's missed meals also show while staff look at tomorrow.
  assert.deepEqual(warned(await S.dayView(main._id, '2030-02-14', when(dates[2], '15:00')), plan).filter((k) => k === 'missed'), ['missed']);
  const list = await ok('cashier', 'GET', '/subscriptions');
  assert.equal(list.find((s) => s._id === sub._id).mealsLeft, 5);
  await stop(sub);
});

test('a plan sold after a meal time has not missed it', async () => {
  const past = lib.istDate(new Date(Date.now() - 2 * 86400000));
  const { plan, sub, order } = await sold(undefined, { weekdays: [0, 1, 2, 3, 4, 5, 6] });
  await startsOn(sub, past);
  assert.deepEqual(warned(await S.dayView(main._id, past, when(lib.istDate(), '10:00')), plan), []);
  await M.Order.updateOne({ _id: order._id }, { paidAt: when(past, '08:00') });
  assert.deepEqual(warned(await S.dayView(main._id, past, when(lib.istDate(), '10:00')), plan), ['missed']);
});

test('a sale is refused when its total is not what staff saw', async () => {
  const plan = await newPlan();
  const request = await asked(plan);
  const bills = () => M.Order.countDocuments({ 'lines.name': plan.name });
  const key = crypto.randomUUID();
  // 2 portions of 150000 with 5% tax, and 1 portion for the request.
  for (const [path, body, right] of [
    ['/subscriptions', { ...buy(plan), key }, 315000], [`/subscriptions/${request._id}/accept`, { mode: 'cash' }, 157500],
  ]) {
    const before = await bills();
    const seqs = await M.CashMove.countDocuments();
    const wrong = await call('cashier', 'POST', path, { ...body, total: right - 100 });
    assert.equal(wrong.status, 409);
    assert.match(wrong.body.error, /Reload the page and check the price/);
    assert.equal(await bills(), before);
    assert.equal(await M.CashMove.countDocuments(), seqs);
    assert.equal((await call('cashier', 'POST', path, { ...body, total: 1.5 })).status, 400);
    const { orderId } = await ok('cashier', 'POST', path, { ...body, total: right });
    assert.equal((await M.Order.findById(orderId)).totals.total, right);
  }
  // A sale already saved is answered with itself, whatever the price is by now.
  await ok('cashier', 'POST', '/subscriptions', { ...buy(plan), key, total: 1 });
  assert.equal(await bills(), 2);
});

test('a warning names the plan as it is called now', async () => {
  const { plan, sub } = await sold();
  const date = '2030-04-08';
  const name = `${plan.name} renamed`;
  await ok('manager', 'PATCH', `/subscriptions/plans/${plan._id}`, { name });
  const mine = async () => (await view(date, '08:00')).warnings.filter((w) => String(w.planId) === String(plan._id));
  assert.deepEqual((await mine()).map((w) => [w.kind, w.planName, w.meal]), [['noMenu', name, 'lunch']]);
  await setMenu(plan, date);
  await M.Item.updateOne({ _id: item('RC01') }, { available: false });
  assert.deepEqual((await mine()).map((w) => [w.kind, w.planName]), [['soldOut', name]]);
  await M.Item.updateOne({ _id: item('RC01') }, { available: true });
  await stop(sub);
});

test('the last meal is made only once', async () => {
  const date = '2030-02-18';
  await ok('manager', 'PATCH', '/subscriptions/settings', { dinner: { createAt: '14:00' } });
  const { plan, sub } = await sold(undefined, { meals: ['lunch', 'dinner'], mealCount: 1 });
  await setMenu(plan, date);
  await setMenu(plan, date, rice(), 'dinner');
  // One meal left is counted once, although lunch and dinner are both due.
  assert.equal((await view(date, '08:00')).dishes[0].qty, 2);
  await Promise.all([S.createDueMeals(when(date, '14:30')), S.createDueMeals(when(date, '14:30'))]);
  assert.equal((await slotsOf(sub)).length, 1);
  assert.equal(await M.Order.countDocuments({ 'noCharge.reason': plan.name }), 1);
  assert.equal(await statusOf(sub), 'finished');
  await ok('manager', 'PATCH', '/subscriptions/settings', { dinner: { createAt: '16:00' } });
});

test('no menu keeps the meal', async () => {
  const date = '2030-02-25';
  const { plan, sub } = await sold();
  await S.createDueMeals(when(date));
  assert.equal((await slotsOf(sub)).length, 0);
  assert.deepEqual(warned(await view(date, '09:00'), plan), ['noMenu']);
  await setMenu(plan, date);
  await S.createDueMeals(when(date, '09:01'));
  assert.equal((await slotsOf(sub)).length, 1);
});

test('a renamed size stops only its own plan', async (t) => {
  const date = '2030-03-04';
  const bad = await sold();
  const good = await sold();
  await setMenu(bad.plan, date, [{ itemId: item('TN02'), variant: 'Half', qty: 1 }]);
  await setMenu(good.plan, date);
  const { variants } = (await M.Item.findById(item('TN02'))).toObject();
  await M.Item.updateOne({ _id: item('TN02') }, { variants: variants.map((v) => (v.name === 'Half' ? { ...v, name: 'Small' } : v)) });
  const errors = t.mock.method(console, 'error', () => {});
  await S.createDueMeals(when(date));
  assert.equal((await slotsOf(bad.sub)).length, 0);
  assert.equal((await slotsOf(good.sub)).length, 1);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(warned(await view(date, '09:00'), bad.plan), ['badDish']);
  // Without sizes the dish would be cooked as something else, so that stops too.
  await M.Item.updateOne({ _id: item('TN02') }, { variants: [] });
  assert.deepEqual(warned(await view(date, '09:00'), bad.plan), ['badDish']);
  await M.Item.updateOne({ _id: item('TN02') }, { variants });
  await stop(bad.sub);
});

test('a sold-out dish is still cooked', async () => {
  const date = '2030-03-11';
  const { plan, sub } = await sold();
  await setMenu(plan, date);
  await M.Item.updateOne({ _id: item('RC01') }, { available: false });
  assert.deepEqual(warned(await view(date, '08:00'), plan), ['soldOut']);
  await S.createDueMeals(when(date));
  assert.equal((await slotsOf(sub)).length, 1);
  assert.deepEqual(warned(await view(date, '09:00'), plan), ['soldOut']);
  await M.Item.updateOne({ _id: item('RC01') }, { available: true });
});

test('plan meals are not giveaways', async () => {
  const date = lib.istDate();
  const { plan, sub } = await sold(undefined, { weekdays: [0, 1, 2, 3, 4, 5, 6] });
  await startsOn(sub, date);
  await setMenu(plan, date);
  const read = async () => {
    const { day } = await ok('manager', 'GET', `/insights/day-close?date=${date}`);
    const activity = await ok('manager', 'GET', `/insights/activity?from=${date}&to=${date}`);
    return { noCharge: day.noCharge, sales: day.sales, taxes: day.taxes, activity };
  };
  const before = await read();
  await S.createDueMeals(when(date));
  assert.equal((await slotsOf(sub)).length, 1);
  assert.ok((await M.Order.findById((await slotsOf(sub))[0].orderId)).totals.waived > 0);
  assert.deepEqual(await read(), before);
});

test('the receipt says Meal plan', async () => {
  const date = '2030-03-11';
  const { plan, sub } = await sold();
  await setMenu(plan, date);
  await S.createDueMeals(when(date));
  const [slot] = await slotsOf(sub);
  const order = await M.Order.findById(slot.orderId);
  const printed = (o) => billSlip(o, main, { width: 48 }).toString('latin1');
  assert.ok(printed(order).includes('Meal plan'));
  assert.ok(!printed(order).includes('With our compliments'));
  // The choices staff make by hand keep their own words.
  order.noCharge.kind = 'guest';
  assert.ok(printed(order).includes('With our compliments'));
  order.noCharge.kind = 'staff';
  assert.ok(printed(order).includes('Staff meal'));
});

test('cancelling a made meal gives it back', async () => {
  const date = '2030-03-18';
  const { plan, sub } = await sold(undefined, { mealCount: 1 });
  await setMenu(plan, date);
  await ok('cashier', 'GET', `/subscriptions/day?date=${date}`);
  await S.createDueMeals(when(date));
  assert.equal(await statusOf(sub), 'finished');
  const [slot] = await slotsOf(sub);
  const url = `/subscriptions/slots/${slot._id}/cancel`;
  assert.equal((await call('cashier', 'POST', url)).status, 403);
  assert.equal((await slotsOf(sub))[0].status, 'made');
  const stopped = new AbortController();
  const events = await fetch(`${base}/events?outlet=${main._id}`, { headers: { cookie: jars.kitchen }, signal: stopped.signal });
  const reader = events.body.getReader();
  await ok('manager', 'POST', url);
  // The page's own refresh notice is sent last.
  let seen = '';
  while (!seen.includes('"kind":"data"')) seen += new TextDecoder().decode((await reader.read()).value);
  stopped.abort();
  const { number } = await M.Order.findById(slot.orderId);
  assert.ok(seen.includes(`{"kind":"stopped","label":"#${number}"}`), seen);
  assert.equal((await slotsOf(sub))[0].status, 'skipped');
  assert.equal(await statusOf(sub), 'active');
  assert.equal((await M.Order.findById(slot.orderId)).status, 'cancelled');
  assert.equal((await call('manager', 'POST', url)).status, 409);
  const day = await view(date, '10:00');
  assert.deepEqual(day.skipped.map((x) => String(x._id)), [String(slot._id)]);
  assert.ok(day.ending.some((e) => e.planName === plan.name && e.mealsLeft === 1));
  await S.createDueMeals(when(date, '10:00'));
  assert.equal((await slotsOf(sub)).length, 1);
});

/* ---- what the customer can do ---- */
const EVERY_DAY = { weekdays: [0, 1, 2, 3, 4, 5, 6] };
const STAFF = { name: 'Meera' };
const store = () => `/public/store/${main.slug}/plans`;
const pub = (method, path, body) => call('guest', method, path, body);
const ask = (plan, more) => pub('POST', `${store()}/${plan._id}/request`, {
  name: 'Kiran', phone: '9822200009', portions: 1, type: 'pickup', startDate: later(), key: crypto.randomUUID(), ...more,
});
const tokenOf = async (sub) => (await S.Subscription.findById(sub._id)).token;
const mineOf = async (sub) => `/public/plan/${await tokenOf(sub)}`;
const live = async (sub) => S.Subscription.findById(sub._id);
const outletNow = () => M.Outlet.findById(main._id);
const extraOf = (sub, date, more) => S.askExtra(sub, { date, meal: 'lunch', itemId: item('RC01'), variant: '', qty: 1, ...more }, when(addDays(date, -2)));
const answer = async (extra, accepted, date) => S.answerExtra(await outletNow(), extra._id, accepted, STAFF, when(addDays(date, -2)));
const extraNow = (extra) => S.MealExtra.findById(extra._id);
const openOrders = (name) => M.Order.find({ outletId: main._id, status: 'open', 'customer.name': name });
/** A subscriber with a name of their own, so their orders can be found. */
const named = async (name, more, planMore) => {
  const out = await sold({ name, phone: `98333${String(++planNo).padStart(5, '0')}`, ...more }, { ...EVERY_DAY, ...planMore });
  return { ...out, sub: await live(out.sub) };
};

test('a request cooks and bills nothing until accepted', async () => {
  await ok('manager', 'PATCH', '/subscriptions/settings', { cutoff: '20:00' });
  await M.Outlet.updateOne({ _id: main._id }, { webOrdering: true });
  const date = later(3);
  const plan = await newPlan(EVERY_DAY);
  await setMenu(plan, date);
  const heard = new AbortController();
  const events = await fetch(`${base}/events?outlet=${main._id}`, { headers: { cookie: jars.cashier }, signal: heard.signal });
  const reader = events.body.getReader();
  const original = { key: crypto.randomUUID() };
  const r = await ask(plan, original);
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.body), ['token']);
  let seen = '';
  while (!seen.includes('"kind":"call"')) seen += new TextDecoder().decode((await reader.read()).value);
  heard.abort();
  assert.ok(seen.includes('Kiran'), seen);
  const sub = await S.Subscription.findOne({ token: r.body.token });
  assert.equal(sub.status, 'requested');
  await S.createDueMeals(when(date));
  assert.equal(await M.Order.countDocuments({ 'customer.name': 'Kiran' }), 0);
  assert.equal((await ok('guest', 'GET', `/public/plan/${r.body.token}`)).status, 'requested');
  assert.equal((await pub('POST', `/public/plan/${r.body.token}/skip`, { date, meal: 'lunch' })).status, 409);
  await ok('cashier', 'POST', `/subscriptions/${sub._id}/accept`, { mode: 'cash' });
  assert.equal((await call('cashier', 'POST', `/subscriptions/${sub._id}/accept`, { mode: 'cash' })).status, 409);
  const bills = await M.Order.find({ 'lines.name': plan.name });
  assert.equal(bills.length, 1);
  assert.equal(bills[0].status, 'paid');
  // A replaced link cannot be had again by sending the original request once more, from a lost phone for one.
  const { token: next } = await ok('manager', 'POST', `/subscriptions/${sub._id}/link`);
  const replay = await ask(plan, original);
  assert.equal(replay.status, 409);
  assert.ok(!('token' in replay.body) && !JSON.stringify(replay.body).includes(next), 'the replay gave out the new link');
  assert.equal(await S.Subscription.countDocuments({ planId: plan._id }), 1);
  assert.equal(String((await S.Subscription.findOne({ token: next }))._id), String(sub._id));
  assert.equal((await ok('guest', 'GET', `/public/plan/${next}`)).status, 'active');
});

test('the same request twice is one subscription', async () => {
  const plan = await newPlan(EVERY_DAY);
  const body = { key: crypto.randomUUID(), phone: '9844400001' };
  const both = await Promise.all([ask(plan, body), ask(plan, body)]);
  assert.deepEqual(both.map((r) => r.status), [201, 201]);
  assert.equal(both[0].body.token, both[1].body.token);
  assert.equal(await S.Subscription.countDocuments({ planId: plan._id }), 1);
  // A key that comes back with other details is not the same request.
  assert.equal((await ask(plan, { ...body, phone: '9844400002' })).status, 409);

  const counter = buy(plan, { key: crypto.randomUUID(), phone: '9844400003' });
  const sales = await Promise.all([0, 1].map(() => call('cashier', 'POST', '/subscriptions', counter)));
  assert.deepEqual(sales.map((r) => r.status), [201, 201]);
  assert.equal(sales[0].body._id, sales[1].body._id);
  assert.ok(sales.every((r) => !('requestKey' in r.body)));
  assert.equal((await ok('cashier', 'POST', '/subscriptions', counter))._id, sales[0].body._id);
  assert.equal(await M.Order.countDocuments({ 'lines.name': plan.name }), 1);
  assert.equal((await call('cashier', 'POST', '/subscriptions', { ...counter, phone: '9844400004' })).status, 409);
  assert.equal((await call('cashier', 'POST', '/subscriptions', { ...counter, planId: (await newPlan())._id })).status, 409);

  const download = await (await fetch(`${base}/backup`, { headers: { cookie: jars.owner, 'x-outlet': String(main._id) } })).text();
  assert.ok(download.includes(counter.phone));
  assert.ok(!download.includes('requestKey') && !download.includes(counter.key) && !download.includes(body.key));
});

test("a request with a known phone number shows none of that customer's plans", async () => {
  const theirs = await named('Old Customer', { phone: '9855500001', type: 'delivery', address: '4 Secret Road' });
  const plan = await newPlan(EVERY_DAY);
  assert.equal((await ask(plan, { type: 'delivery', phone: '9855500001' })).status, 400);
  const r = await ask(plan, { type: 'delivery', phone: '9855500001', address: '9 Hidden Lane' });
  assert.deepEqual(Object.keys(r.body), ['token']);
  const view = await ok('guest', 'GET', `/public/plan/${r.body.token}`);
  const text = JSON.stringify(view);
  for (const secret of ['9855500001', '9 Hidden Lane', '4 Secret Road', 'Old Customer', theirs.plan.name, r.body.token]) assert.ok(!text.includes(secret), secret);
  assert.equal(view.name, 'Kiran');
});

test("accepting after the start date's cutoff needs a later date", async () => {
  const plan = await newPlan(EVERY_DAY);
  const waiting = await asked(plan);
  await startsOn(waiting, lib.istDate());
  const url = `/subscriptions/${waiting._id}/accept`;
  assert.equal((await call('cashier', 'POST', url, { mode: 'cash' })).status, 409);
  assert.equal((await live(waiting)).status, 'requested');
  assert.equal((await ok('cashier', 'POST', url, { mode: 'cash', startDate: later() })).startDate, later());
  assert.equal((await call('cashier', 'POST', '/subscriptions', buy(plan, { startDate: lib.istDate() }))).status, 409);
  assert.equal((await ask(plan, { startDate: lib.istDate() })).status, 409);
  assert.equal(await M.Order.countDocuments({ 'lines.name': plan.name }), 1);
});

test('skip and undo stop at the cutoff', async () => {
  const { sub } = await named('Cutoff');
  const slot = { date: '2030-04-08', meal: 'lunch' };
  const early = when('2030-04-07', '19:59');
  const late = when('2030-04-07', '20:00');
  await S.skip(sub, slot, 'customer', early);
  assert.deepEqual((await slotsOf(sub)).map((s) => [s.date, s.status, s.by]), [['2030-04-08', 'skipped', 'customer']]);
  await assert.rejects(S.unskip(sub, slot, 'customer', late), { status: 409 });
  await S.unskip(sub, slot, 'customer', early);
  assert.equal((await slotsOf(sub)).length, 0);
  await assert.rejects(S.skip(sub, slot, 'customer', late), { status: 409 });
  assert.equal((await slotsOf(sub)).length, 0);
  // Staff have until the orders are created.
  await assert.rejects(S.skip(sub, slot, STAFF.name, when(slot.date, '09:00')), { status: 409 });
  await S.skip(sub, slot, STAFF.name, when(slot.date, '08:59'));
  await assert.rejects(S.unskip(sub, slot, 'customer', late), { status: 409 });
  // What the restaurant cancelled, only the restaurant brings back.
  await assert.rejects(S.unskip(sub, slot, 'customer', early), { status: 409, message: /restaurant cancelled this meal/ });
  assert.equal((await slotsOf(sub)).length, 1);
  await S.unskip(sub, slot, STAFF.name, early);
  assert.equal((await slotsOf(sub)).length, 0);
});

test('the dashboard says who cancelled a meal, without a name', async () => {
  const { sub } = await named('Two Cancels');
  const mine = await mineOf(sub);
  await ok('cashier', 'POST', `/subscriptions/${sub._id}/skip`, { date: later(3), meal: 'lunch' });
  await ok('guest', 'POST', `${mine}/skip`, { date: later(4), meal: 'lunch' });
  assert.equal((await pub('POST', `${mine}/unskip`, { date: later(3), meal: 'lunch' })).status, 409);
  const view = await ok('guest', 'GET', mine);
  const day = (n) => { const { state, open, byRestaurant } = view.days.find((d) => d.date === later(n)); return [state, open, byRestaurant]; };
  assert.deepEqual([day(3), day(4), day(5)], [['skipped', false, true], ['skipped', true, false], ['due', true, false]]);
  const [{ by }] = await slotsOf(sub, { date: later(3) });
  assert.ok(!JSON.stringify(view).includes(by));
  await ok('guest', 'POST', `${mine}/unskip`, { date: later(4), meal: 'lunch' });
});

test('a skipped meal is not made and the end date moves', async () => {
  const date = later(3);
  const { plan, sub } = await named('Skipper', undefined, { mealCount: 3 });
  await setMenu(plan, date);
  const mine = await mineOf(sub);
  const read = () => ok('guest', 'GET', mine);
  assert.equal((await read()).endDate, later(4));
  await ok('guest', 'POST', `${mine}/skip`, { date, meal: 'lunch' });
  const view = await read();
  assert.equal(view.endDate, later(5));
  const day = view.days.find((d) => d.date === date);
  assert.deepEqual([day.state, day.open], ['skipped', true]);
  const photo = new M.Item()._id;
  await M.Item.updateOne({ code: 'RC01', outletId: main._id }, { photo });
  assert.deepEqual((await read()).days.find((d) => d.date === date).dishes, [{ ...await lookOf('RC01'), photo: String(photo), variant: '', qty: 2 }]);
  await M.Item.updateOne({ code: 'RC01', outletId: main._id }, { photo: null });
  assert.deepEqual([view.today, view.outlet.taxInclusive], [lib.istDate(), main.taxInclusive]);
  assert.equal(view.items.find((i) => i._id === item('RC01')).category, (await lookOf('RC01')).category);
  assert.ok(view.days.some((d) => d.date === later(5) && d.state === 'due'));
  await S.createDueMeals(when(date));
  assert.equal(await M.Order.countDocuments({ 'noCharge.reason': plan.name }), 0);
  assert.equal((await read()).mealsLeft, 3);
  await ok('guest', 'POST', `${mine}/unskip`, { date, meal: 'lunch' });
  assert.equal((await read()).endDate, later(4));
  // Staff use their own routes.
  assert.equal((await ok('cashier', 'POST', `/subscriptions/${sub._id}/skip`, { date, meal: 'lunch' })).endDate, later(5));
  assert.equal((await ok('cashier', 'POST', `/subscriptions/${sub._id}/unskip`, { date, meal: 'lunch' })).endDate, later(4));
  // A meal that had an order stays cancelled.
  await S.createDueMeals(when(date));
  const [slot] = await slotsOf(sub);
  await ok('manager', 'POST', `/subscriptions/slots/${slot._id}/cancel`);
  assert.equal((await pub('POST', `${mine}/unskip`, { date, meal: 'lunch' })).status, 409);
  assert.equal((await call('cashier', 'POST', `/subscriptions/${sub._id}/unskip`, { date, meal: 'lunch' })).status, 409);
  assert.equal((await read()).days.find((d) => d.date === date).open, false);
});

test('a pause skips what it still can', async () => {
  const { sub } = await named('Pauser');
  const now = when('2030-05-01', '20:30');
  const out = await S.pause(sub, { from: '2030-05-02', to: '2030-05-04' }, now);
  assert.deepEqual(out, { skipped: [{ date: '2030-05-03', meal: 'lunch' }, { date: '2030-05-04', meal: 'lunch' }], late: [{ date: '2030-05-02', meal: 'lunch' }] });
  assert.deepEqual((await slotsOf(sub)).map((s) => s.date).sort(), ['2030-05-03', '2030-05-04']);
  await assert.rejects(S.pause(sub, { from: '2030-05-02', to: addDays('2030-05-01', 61) }, now), { status: 400 });
  await assert.rejects(S.pause(sub, { from: '2030-05-04', to: '2030-05-02' }, now), { status: 400 });
  const mine = await mineOf(sub);
  assert.equal((await pub('POST', `${mine}/pause`, { from: later(), to: later(61) })).status, 400);
  assert.equal((await ok('guest', 'POST', `${mine}/pause`, { from: later(), to: later(3) })).skipped.length, 2);
});

test('a pause counts only the meals the plan still has', async () => {
  const { sub } = await named('Short Plan', undefined, { mealCount: 3 });
  const now = when('2030-05-05', '20:30');
  // The first day is too late, so two of the three meals can be cancelled. Every day is still skipped, or the meals would move into the pause.
  const out = await S.pause(sub, { from: '2030-05-06', to: '2030-05-15' }, now);
  assert.deepEqual(out, { skipped: ['2030-05-07', '2030-05-08'].map((date) => ({ date, meal: 'lunch' })), late: [{ date: '2030-05-06', meal: 'lunch' }] });
  assert.equal((await slotsOf(sub)).length, 9);
  const { sub: over } = await named('Nearly Over', undefined, { mealCount: 1 });
  assert.deepEqual(await S.pause(over, { from: '2030-05-20', to: '2030-05-21' }, now), { skipped: [], late: [] });
});

test('a missed meal shows on the dashboard until the day is over, and stays in the plan', async () => {
  const date = '2030-05-27';
  const { plan, sub, order } = await named('Unlucky', undefined, { meals: ['lunch', 'dinner'], mealCount: 5 });
  await setMenu(plan, date);
  await startsOn(sub, date);
  const mine = await live(sub);
  const shown = async (time) => { const v = await S.planView(mine, when(date, time)); return [v.mealsLeft, ...v.days.filter((d) => d.date === date).map((d) => `${d.meal} ${d.state} ${d.open} ${d.dishes.length}`)]; };
  assert.deepEqual(await shown('14:59'), [5, 'lunch due false 1', 'dinner due false 0']);
  assert.deepEqual(await shown('15:00'), [5, 'lunch missed false 1', 'dinner due false 0']);
  assert.deepEqual(await shown('22:00'), [5, 'lunch missed false 1', 'dinner missed false 0']);
  // Nobody missed a meal from before they paid.
  await M.Order.updateOne({ _id: order._id }, { paidAt: when(date, '16:00') });
  assert.deepEqual(await shown('17:00'), [5, 'dinner due false 0']);
  await stop(sub);
});

test('staff correct the details of a subscriber', async () => {
  const [date, next] = ['2030-05-28', '2030-05-29'];
  const { plan, sub, order } = await named('Old Name', { type: 'delivery', address: '1 Old Road' });
  const other = await named('Other Person', { type: 'delivery', address: '7 Their Road' });
  for (const d of [date, next]) await setMenu(plan, d);
  await S.createDueMeals(when(date));
  const url = `/subscriptions/${sub._id}`;
  const people = async () => (await M.Customer.find({ _id: { $in: [sub.customerId, other.sub.customerId] } }).sort({ _id: 1 }).lean()).map(({ updatedAt, ...c }) => c);
  const bill = async () => JSON.stringify(await M.Order.findById(order._id).lean());
  const before = { people: await people(), bill: await bill() };
  assert.equal(before.people.length, 2);
  const edit = (body, role = 'cashier') => call(role, 'PATCH', url, body);
  const logs = () => M.AuditLog.find({ outletId: main._id, action: 'Meal plan details changed' }).lean();

  for (const bad of [{ phone: '12' }, { name: ' ' }, { type: 'dinein' }, { type: 'delivery', address: '' }, { address: '' }]) assert.equal((await edit(bad)).status, 400, JSON.stringify(bad));
  const saved = await ok('cashier', 'PATCH', url, { name: 'New Name', phone: other.sub.phone, address: '2 New Road', type: 'delivery', portions: 9, price: 1 });
  assert.deepEqual([saved.name, saved.phone, saved.address, saved.portions, saved.price, saved.status], ['New Name', other.sub.phone, '2 New Road', sub.portions, sub.price, 'active']);
  assert.ok(!('token' in saved) && !('requestKey' in saved));
  const [log, ...more] = await logs();
  assert.equal(more.length, 0);
  assert.equal(log.detail, `${plan.name}, ${order.invoiceNo}: name, phone, address`);
  // Saving the same again changes and records nothing.
  await ok('manager', 'PATCH', url, { name: 'New Name' });
  assert.equal((await logs()).length, 1);

  assert.equal(String((await live(sub)).customerId), String(sub.customerId));
  assert.equal(await bill(), before.bill);
  await S.createDueMeals(when(next));
  assert.deepEqual(await people(), before.people);
  const addresses = [];
  for (const d of [date, next]) addresses.push((await M.Order.findById((await slotsOf(sub, { date: d }))[0].orderId)).customer.address);
  assert.deepEqual(addresses, ['1 Old Road', '2 New Road']);

  // A request can be corrected too. A delivery needs an address, also when only the type changes.
  const waiting = await asked(plan);
  const ofWaiting = `/subscriptions/${waiting._id}`;
  assert.equal((await call('cashier', 'PATCH', ofWaiting, { type: 'delivery' })).status, 400);
  assert.equal((await ok('cashier', 'PATCH', ofWaiting, { type: 'delivery', address: '3 Lake View' })).type, 'delivery');
  assert.equal((await logs()).find((l) => l.detail.includes('request')).detail, `${plan.name}, request: address, type`);
  await ok('cashier', 'POST', `${ofWaiting}/reject`);
  for (const status of ['rejected', 'finished', 'ended']) {
    await S.Subscription.updateOne({ _id: waiting._id }, { status });
    assert.equal((await call('manager', 'PATCH', ofWaiting, { name: 'Nobody' })).status, 409, status);
  }
  await stop(sub);
});

test('a plan whose bill was refunded in full is pointed out, and goes on', async () => {
  const { plan, sub, order } = await named('Refunded');
  const kinds = async () => warned(await S.dayView(main._id, later()), plan).filter((k) => k !== 'noMenu');
  const listed = async () => (await ok('cashier', 'GET', '/subscriptions')).find((s) => s._id === String(sub._id)).refunded;
  const refund = (amount) => ok('manager', 'POST', `/orders/${order._id}/refund`, { amount, mode: 'cash', reason: `Back ${amount}` });
  await refund(100);
  assert.deepEqual([await kinds(), await listed()], [[], false]);
  await refund(order.totals.total - 100);
  assert.deepEqual([await kinds(), await listed(), await statusOf(sub)], [['refunded'], true, 'active']);
  assert.equal((await S.dayView(main._id, later())).warnings.find((w) => w.kind === 'refunded').detail, 'Refunded');
  await ok('manager', 'POST', `/subscriptions/${sub._id}/end`);
  assert.deepEqual([await kinds(), await listed()], [[], false]);
});

test('an accepted extra is charged at the price shown', async () => {
  const date = '2030-06-03';
  await M.Outlet.updateOne({ _id: main._id }, { packagingFee: 2000, deliveryFee: 4000 });
  const { plan, sub } = await named('Extra Buyer', { type: 'delivery', address: '1 Lake View' });
  await setMenu(plan, date);
  const rc = (await ok('guest', 'GET', await mineOf(sub))).items.find((i) => i._id === item('RC01'));
  const asking = await extraOf(sub, date, { qty: 2 });
  assert.equal(asking.unitPrice, rc.price);
  const { price } = await M.Item.findById(item('RC01'));
  await M.Item.updateOne({ _id: item('RC01') }, { price: price + 5000 });
  await answer(asking, true, date);
  await assert.rejects(answer(asking, false, date), { status: 409 });
  await Promise.all([S.createDueMeals(when(date)), S.createDueMeals(when(date))]);
  await S.createDueMeals(when(date, '10:00'));
  await M.Item.updateOne({ _id: item('RC01') }, { price });
  const orders = await openOrders('Extra Buyer');
  assert.equal(orders.length, 1);
  const [order] = orders;
  assert.equal(order.channel, 'web');
  assert.equal(order.type, 'delivery');
  assert.deepEqual([order.packaging, order.delivery, order.payments.length], [0, 0, 0]);
  assert.deepEqual([order.lines[0].qty, order.lines[0].unitPrice], [2, rc.price]);
  assert.ok(order.lines[0].kotNo);
  assert.equal(String((await extraNow(asking)).orderId), String(order._id));
  // Cancelling the plan's meal leaves the extra order alone.
  const [slot] = await slotsOf(sub);
  await ok('manager', 'POST', `/subscriptions/slots/${slot._id}/cancel`);
  assert.equal((await M.Order.findById(order._id)).status, 'open');
  assert.equal((await extraNow(asking)).status, 'accepted');
});

test('an unanswered extra expires', async () => {
  const date = '2030-06-10';
  const { plan, sub } = await named('Silent');
  await setMenu(plan, date);
  const asking = await extraOf(sub, date);
  await assert.rejects(S.answerExtra(await outletNow(), asking._id, true, STAFF, when(date, '09:00')), { status: 409 });
  await S.createDueMeals(when(date));
  assert.equal((await extraNow(asking)).status, 'expired');
  assert.equal((await slotsOf(sub)).length, 1);
  assert.equal((await openOrders('Silent')).length, 0);
});

test('skipping cancels its extras', async () => {
  const date = '2030-06-17';
  const { sub } = await named('Changer');
  const waiting = await extraOf(sub, date);
  const agreed = await extraOf(sub, date);
  await answer(agreed, true, date);
  await S.skip(sub, { date, meal: 'lunch' }, 'customer', when(addDays(date, -2)));
  assert.deepEqual([(await extraNow(waiting)).status, (await extraNow(agreed)).status], ['cancelled', 'cancelled']);
  await assert.rejects(extraOf(sub, date), { status: 409 });
  // Ending the plan does the same.
  const other = await extraOf(sub, '2030-06-18');
  await ok('manager', 'POST', `/subscriptions/${sub._id}/end`);
  assert.equal((await extraNow(other)).status, 'cancelled');
});

test('extras left over, deleted dishes and finished plans', async () => {
  const date = '2030-06-24';
  // The meal was made, and the run stopped before the extra order.
  const halted = await named('Halted');
  const left = await extraOf(halted.sub, date);
  await answer(left, true, date);
  await S.MealSlot.create({ outletId: main._id, subscriptionId: halted.sub._id, date, meal: 'lunch', status: 'made', by: 'Meal plan' });
  await stop(halted.sub);
  // The plan finishes with this meal.
  const last = await named('Last Meal', undefined, { mealCount: 1 });
  await startsOn(last.sub, date);
  await setMenu(last.plan, date);
  await answer(await extraOf(await live(last.sub), date), true, date);
  const gone = await named('Gone Dish');
  await setMenu(gone.plan, date);
  const temp = await M.Item.create({ outletId: main._id, categoryId: items.find((i) => i.code === 'RC01').categoryId, code: 'TMP1', name: 'Short lived', price: 9900, online: true });
  const lost = await extraOf(gone.sub, date, { itemId: String(temp._id) });
  await answer(lost, true, date);
  await M.Item.deleteOne({ _id: temp._id });
  await Promise.all([S.createDueMeals(when(date)), S.createDueMeals(when(date))]);
  assert.equal((await openOrders('Halted')).length, 1);
  assert.equal((await openOrders('Last Meal')).length, 1);
  assert.equal(await statusOf(last.sub), 'finished');
  assert.equal((await extraNow(lost)).status, 'expired');
  assert.equal((await openOrders('Gone Dish')).length, 0);
  assert.equal((await slotsOf(gone.sub))[0].status, 'made');
});

test('an item with add-ons, or one not online, cannot be asked for', async () => {
  const { sub } = await named('Picky');
  const mine = await mineOf(sub);
  const date = later(3);
  const post = async (b) => (await pub('POST', `${mine}/extras`, { date, meal: 'lunch', itemId: item('RC01'), qty: 1, ...b })).status;
  assert.equal(await post({ itemId: item('MN02') }), 400);
  await M.Item.updateOne({ _id: item('RC01') }, { online: false });
  assert.equal(await post(), 400);
  assert.ok(!(await ok('guest', 'GET', mine)).items.some((i) => [item('RC01'), item('MN02')].includes(i._id)));
  await M.Item.updateOne({ _id: item('RC01') }, { online: true });
  assert.equal(await post({ variant: 'Half' }), 400);
  assert.equal(await post({ qty: 0 }), 400);
  assert.equal(await post({ qty: 21 }), 400);
  for (let i = 0; i < 10; i++) assert.equal(await post({ qty: 20 }), 201);
  assert.equal(await post(), 409);
});

test('links open only their own subscription', async () => {
  const a = await named('First Link');
  const b = await named('Second Link');
  const date = later(3);
  const mineA = await mineOf(a.sub);
  const mineB = await mineOf(b.sub);
  const made = await pub('POST', `${mineA}/extras`, { date, meal: 'lunch', itemId: item('RC01'), qty: 1 });
  assert.equal(made.status, 201);
  assert.equal((await pub('POST', `${mineB}/extras/${made.body._id}/cancel`)).status, 404);
  assert.equal((await ok('guest', 'GET', mineB)).extras.length, 0);
  assert.equal((await ok('guest', 'GET', mineA)).extras.length, 1);
  await ok('guest', 'POST', `${mineA}/extras/${made.body._id}/cancel`);
  assert.equal((await ok('guest', 'GET', mineA)).extras[0].status, 'cancelled');
  // Staff answer extras on their own routes.
  const next = await ok('guest', 'POST', `${mineA}/extras`, { date, meal: 'lunch', itemId: item('RC01'), qty: 1 });
  assert.equal((await ok('cashier', 'POST', `/subscriptions/extras/${next._id}/accept`)).status, 'accepted');
  const third = await ok('guest', 'POST', `${mineA}/extras`, { date, meal: 'lunch', itemId: item('RC01'), qty: 1 });
  assert.equal((await ok('cashier', 'POST', `/subscriptions/extras/${third._id}/reject`)).status, 'rejected');
  for (const role of ['captain', 'kitchen']) {
    for (const path of [`/subscriptions/${a.sub._id}/skip`, `/subscriptions/${a.sub._id}/unskip`, `/subscriptions/extras/${third._id}/accept`, `/subscriptions/extras/${third._id}/reject`]) {
      assert.equal((await call(role, 'POST', path, {})).status, 403, `${role} ${path}`);
    }
  }
  const fake = `/public/plan/${lib.token()}`;
  assert.equal((await pub('GET', fake)).status, 404);
  assert.equal((await pub('POST', `${fake}/skip`, { date, meal: 'lunch' })).status, 404);
  await ok('manager', 'POST', `/subscriptions/${a.sub._id}/link`);
  assert.equal((await pub('GET', mineA)).status, 404);
  assert.equal((await pub('POST', `${mineA}/skip`, { date, meal: 'lunch' })).status, 404);
  assert.equal((await pub('GET', await mineOf(a.sub))).status, 200);
  // A plan that is over still opens, and cannot be changed.
  await stop(b.sub);
  const over = await ok('guest', 'GET', mineB);
  assert.equal(over.status, 'ended');
  assert.ok(!over.days.some((d) => d.open || d.state === 'due'));
  assert.equal((await pub('POST', `${mineB}/skip`, { date, meal: 'lunch' })).status, 409);
});

test('the demo has seafood plans with a full week of food', async () => {
  const lunch = ['SF07', 'RC04', 'SF04 RC03', 'RC02', 'SF07', 'RC05'];
  const dinner = ['SF04 BR01*3', 'SF01 RC03', 'SF05 BR01*3', 'RC04', 'SF03 RC03', 'SF01 BR01*3'];
  const demo = {
    'Weekly seafood lunch': { period: 'weekly', mealCount: 6, price: 120000, meals: { lunch } },
    'Monthly seafood lunch and dinner': { period: 'monthly', mealCount: 48, price: 880000, meals: { lunch, dinner } },
  };
  const page = await ok('guest', 'GET', '/public/store/neem-indiranagar/plans');
  const codeOf = (id) => items.find((i) => String(i._id) === String(id)).code;
  for (const [name, { meals, ...terms }] of Object.entries(demo)) {
    const plan = page.plans.find((p) => p.name === name);
    assert.ok(plan, `${name} is on sale`);
    assert.deepEqual({ period: plan.period, mealCount: plan.mealCount, price: plan.price }, terms);
    assert.deepEqual(plan.weekdays, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(plan.meals, Object.keys(meals));
    for (let ahead = 1; ahead <= 7; ahead++) {
      const date = later(ahead);
      const day = new Date(date).getUTCDay();
      if (!day) continue;
      for (const [meal, week] of Object.entries(meals)) {
        const dishes = await S.menuFor(plan._id, date, meal);
        assert.equal(dishes?.map((d) => codeOf(d.itemId) + (d.qty > 1 ? `*${d.qty}` : '')).join(' '), week[day - 1], `${name}, ${meal}, weekday ${day}`);
      }
    }
  }
});

test('the plan page lists plans on sale with their weekly menu', async () => {
  const plan = await newPlan();
  const off = await newPlan({ active: false });
  await ok('manager', 'PUT', `/subscriptions/plans/${plan._id}/menu`, { meal: 'lunch', weekday: 1, dishes: rice(2) });
  await setMenu(plan, '2030-07-01');
  const page = await ok('guest', 'GET', store());
  const shown = page.plans.find((p) => p._id === plan._id);
  assert.deepEqual(shown.menu, [{ weekday: 1, meal: 'lunch', dishes: [{ ...await lookOf('RC01'), variant: '', qty: 2 }] }]);
  // The first date a plan can start. The server decides it, so a wrong clock on the phone does no harm.
  const { cutoff } = await S.settingsOf(main._id);
  assert.equal(page.startFrom, S.firstStart({ cutoff }));
  assert.equal(S.firstStart({ cutoff: '20:00' }, when('2030-06-01', '19:59')), '2030-06-02');
  assert.equal(S.firstStart({ cutoff: '20:00' }, when('2030-06-01', '20:00')), '2030-06-03');
  // Staff get the same date with the day's meals.
  assert.equal((await ok('cashier', 'GET', `/subscriptions/day?date=${later()}`)).startFrom, S.firstStart({ cutoff }));
  assert.equal((await ok('guest', 'GET', `/public/store/${main.slug}`)).plans, true);
  assert.ok(!page.plans.some((p) => p._id === off._id));
  assert.equal((await ask(off)).status, 404);
  await M.Outlet.updateOne({ _id: main._id }, { webOrdering: false });
  assert.equal((await pub('GET', store())).status, 404);
  assert.equal((await ask(plan)).status, 404);
  await M.Outlet.updateOne({ _id: main._id }, { webOrdering: true });
});

/* ---- day-before notices ---- */
const FCM = 'https://fcm.googleapis.com/fcm/send/';
/** Keys in the form a browser gives them: a point of 65 bytes and a secret of 16. */
const KEYS = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url'), auth: Buffer.alloc(16, 9).toString('base64url') };
const curry = () => [{ itemId: item('RC01'), qty: 1 }];
/** Records every push instead of sending it. reply may throw, as the push service does. */
async function pushes(t, reply = () => {}) {
  const Push = await import('../src/services/push.js');
  Object.assign(process.env, { PUSH_PUBLIC_KEY: 'public-key', PUSH_PRIVATE_KEY: 'private-key', PUBLIC_URL: 'https://pos.example.com' });
  await ok('manager', 'PATCH', '/subscriptions/settings', { notifyAt: '17:00', cutoff: '20:00' });
  const sent = [];
  Push.setTransport(async (device, payload, ttl) => {
    sent.push({ endpoint: device.endpoint, payload, ttl });
    await reply(device);
  });
  t.after(() => {
    delete process.env.PUSH_PUBLIC_KEY;
    delete process.env.PUSH_PRIVATE_KEY;
    delete process.env.PUBLIC_URL;
  });
  return sent;
}
const addDevice = async (sub, name) => ok('guest', 'POST', `${await mineOf(sub)}/device`, { endpoint: FCM + name, expirationTime: null, keys: KEYS });
const noticesOf = (sub) => S.MealNotice.find({ subscriptionId: sub._id });
const sentTo = (sent, name) => sent.filter((x) => x.endpoint === FCM + name);

test('one notice for tomorrow', async (t) => {
  const sent = await pushes(t);
  const date = '2031-03-03';
  const eve = addDays(date, -1);
  const { plan, sub } = await named('Notified', undefined, { meals: ['lunch', 'dinner'] });
  await setMenu(plan, date);
  await setMenu(plan, date, curry(), 'dinner');
  await S.skip(sub, { date, meal: 'dinner' }, 'customer', when(eve, '10:00'));
  await addDevice(sub, 'phone');
  await addDevice(sub, 'tablet');
  await Promise.all([S.sendNotices(when(eve, '17:00')), S.sendNotices(when(eve, '17:00'))]);
  await S.sendNotices(when(eve, '17:01'));
  const notices = await noticesOf(sub);
  assert.equal(notices.length, 1);
  const dish = items.find((i) => i.code === 'RC01').name;
  assert.equal(notices[0].text, `Tomorrow: Lunch: ${dish}. Cancel before 8 PM.`);
  for (const name of ['phone', 'tablet']) {
    assert.equal(sentTo(sent, name).length, 1);
    assert.deepEqual(sentTo(sent, name)[0].payload, { title: main.name, body: notices[0].text, url: `/my-plan/${await tokenOf(sub)}` });
    // A phone that was off does not get the notice after the cutoff.
    assert.equal(sentTo(sent, name)[0].ttl, 3 * 3600);
  }
  const page = await S.planView(await live(sub), when(eve, '18:00'));
  assert.deepEqual(page.notice, { date, text: notices[0].text, seen: false });
  assert.equal(page.pushKey, 'public-key');
  await ok('guest', 'POST', `${await mineOf(sub)}/seen`);
  assert.equal((await S.planView(await live(sub), when(eve, '18:00'))).notice.seen, true);
  // By the next day the notice is no longer about tomorrow.
  assert.equal((await S.planView(await live(sub), when(date, '08:00'))).notice, null);
});

test('no notice before 5 PM, from 8 PM, or with nothing due', async (t) => {
  const sent = await pushes(t);
  const date = '2031-03-10';
  const eve = addDays(date, -1);
  const { plan, sub } = await named('Early Late');
  await setMenu(plan, date);
  const idle = await named('Nothing Due');
  await setMenu(idle.plan, date);
  await S.skip(idle.sub, { date, meal: 'lunch' }, 'customer', when(eve, '10:00'));
  const noMenu = await named('No Menu');
  await addDevice(sub, 'early');
  await addDevice(idle.sub, 'idle');
  await addDevice(noMenu.sub, 'nomenu');
  await S.sendNotices(when(eve, '16:59'));
  await S.sendNotices(when(eve, '20:00'));
  assert.equal((await noticesOf(sub)).length, 0);
  await S.sendNotices(when(eve, '19:59'));
  assert.equal((await noticesOf(sub)).length, 1);
  assert.equal(sentTo(sent, 'early').length, 1);
  for (const [who, name] of [[idle, 'idle'], [noMenu, 'nomenu']]) {
    assert.equal((await noticesOf(who.sub)).length, 0);
    assert.equal(sentTo(sent, name).length, 0);
  }
});

test('a failed push changes nothing else', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const sent = await pushes(t, (device) => {
    if (device.endpoint.endsWith('down')) throw new Error('Socket timeout');
    if (device.endpoint.endsWith('old')) throw Object.assign(new Error('Received unexpected response code'), { statusCode: 410 });
  });
  const date = '2031-03-17';
  const eve = addDays(date, -1);
  const a = await named('Unlucky');
  const b = await named('After Unlucky');
  await setMenu(a.plan, date);
  await setMenu(b.plan, date);
  await addDevice(a.sub, 'down');
  await addDevice(a.sub, 'old');
  await addDevice(a.sub, 'fine');
  await addDevice(b.sub, 'next');
  await S.sendNotices(when(eve, '17:00'));
  assert.equal((await slotsOf(a.sub)).length, 0);
  assert.equal(await statusOf(a.sub), 'active');
  assert.equal((await noticesOf(a.sub)).length, 1);
  assert.equal((await noticesOf(b.sub)).length, 1);
  assert.equal(sentTo(sent, 'fine').length, 1);
  assert.equal(sentTo(sent, 'next').length, 1);
  const left = await S.PushDevice.find({ subscriptionId: a.sub._id });
  assert.deepEqual(left.map((d) => d.endpoint).sort(), [`${FCM}down`, `${FCM}fine`]);
  assert.ok(errors.mock.calls.length);
  assert.ok(!JSON.stringify(errors.mock.calls.map((c) => c.arguments)).includes(FCM), 'a push address reached the log');
});

/** Six subscribers with a device each: one more than are told at the same time. */
async function six(who, date) {
  const out = [];
  for (let i = 1; i <= 6; i++) {
    const one = await named(`${who} ${i}`);
    await setMenu(one.plan, date);
    await addDevice(one.sub, `${who}${i}`);
    out.push(one.sub);
  }
  return out;
}
const pause500 = () => new Promise((r) => setTimeout(r, 500));

test('a meal skipped while notices are going out is not announced', async (t) => {
  const date = '2031-03-31';
  const eve = addDays(date, -1);
  let subs = [];
  let skipping;
  await pushes(t, async () => {
    skipping ??= (async () => {
      await new Promise((r) => setTimeout(r, 200));
      for (const sub of subs) {
        if (!(await noticesOf(sub)).length) await S.skip(sub, { date, meal: 'lunch' }, 'customer', when(eve, '17:00'));
      }
    })();
    await Promise.all([skipping, pause500()]);
  });
  subs = await six('Midrun', date);
  await S.sendNotices(when(eve, '17:00'));
  let quiet = 0;
  for (const sub of subs) {
    const [slot] = await slotsOf(sub);
    const [notice] = await noticesOf(sub);
    if (slot && !notice) quiet++;
    if (slot && notice) assert.ok(notice.createdAt <= slot.createdAt, `${sub.name} was told about a skipped lunch`);
  }
  assert.ok(quiet, 'nobody skipped before their notice');
});

test('a run that passes the cutoff stops', async (t) => {
  const date = '2031-04-14';
  const eve = addDays(date, -1);
  const real = Date.now.bind(Date);
  let passed = 0;
  t.mock.method(Date, 'now', () => real() + passed);
  await pushes(t, async () => {
    passed = 120000;
    await pause500();
  });
  const subs = await six('Cutoff', date);
  await S.sendNotices(when(eve, '19:59'));
  const told = (await Promise.all(subs.map(noticesOf))).filter((n) => n.length).length;
  assert.ok(told >= 1 && told < 6, `${told} were told`);
});

test('a push that never settles is given up', { timeout: 5000 }, async (t) => {
  t.mock.method(console, 'error', () => {});
  const Push = await import('../src/services/push.js');
  Push.setTransport(() => new Promise(() => {}), 50);
  assert.equal(await Push.sendPush({ endpoint: `${FCM}stuck` }, {}), 'failed');
});

test("push addresses must belong to a browser's push service", async () => {
  const Push = await import('../src/services/push.js');
  const { sub } = await named('Addresses');
  const mine = await mineOf(sub);
  const save = (endpoint, keys = KEYS) => pub('POST', `${mine}/device`, { endpoint, keys });
  for (const endpoint of [
    'https://127.0.0.1/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.test/x', 'https://evil.test/fcm.googleapis.com',
    'https://user@fcm.googleapis.com/x', 'https://:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com@127.0.0.1/x',
    'https://push.apple.com.evil.test/x', 'not an address',
  ]) {
    assert.equal(Push.knownPushHost(endpoint), false, endpoint);
    assert.equal((await save(endpoint)).status, 400, endpoint);
  }
  for (const endpoint of [
    `${FCM}a`, 'https://fcm.googleapis.com:443/x', 'https://web.push.apple.com/x', 'https://api.push.apple.com/x',
    'https://updates.push.services.mozilla.com/x', 'https://db5p.notify.windows.com/w/?token=x',
  ]) assert.equal(Push.knownPushHost(endpoint), true, endpoint);
  for (const keys of [{ ...KEYS, auth: 'short' }, { ...KEYS, p256dh: KEYS.auth }, { ...KEYS, auth: `${KEYS.auth.slice(1)}=` }, { auth: KEYS.auth }]) {
    assert.equal((await save(`${FCM}a`, keys)).status, 400);
  }
  assert.equal(await S.PushDevice.countDocuments({ subscriptionId: sub._id }), 0);
  // An address already stored is checked again before anything is sent to it.
  let called = false;
  Push.setTransport(async () => { called = true; });
  assert.equal(await Push.sendPush({ endpoint: 'https://127.0.0.1/x' }, {}), 'failed');
  assert.equal(called, false);
});

test('a subscription keeps at most five devices, and never shows their addresses', async () => {
  const { sub } = await named('Many Phones');
  for (let i = 1; i <= 6; i++) {
    await addDevice(sub, `many${i}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  await addDevice(sub, 'many6');
  const left = async () => (await S.PushDevice.find({ subscriptionId: sub._id })).map((d) => d.endpoint.slice(FCM.length)).sort();
  assert.deepEqual(await left(), ['many2', 'many3', 'many4', 'many5', 'many6']);
  const mine = await mineOf(sub);
  await ok('guest', 'DELETE', `${mine}/device`, { endpoint: `${FCM}many2` });
  assert.deepEqual(await left(), ['many3', 'many4', 'many5', 'many6']);
  const page = await ok('guest', 'GET', mine);
  assert.equal(page.pushKey, null);
  assert.ok(!JSON.stringify(page).includes(FCM));
  const backup = JSON.stringify(await ok('owner', 'GET', '/backup'));
  for (const secret of [FCM, KEYS.auth, KEYS.p256dh]) assert.ok(!backup.includes(secret), `backup contains ${secret}`);
  await ok('manager', 'POST', `/subscriptions/${sub._id}/link`);
  assert.equal((await pub('POST', `${mine}/device`, { endpoint: `${FCM}late`, keys: KEYS })).status, 404);
  assert.deepEqual(await left(), []);
});

test('staff see who has notifications off, and who asked for extras', async (t) => {
  await pushes(t);
  const date = '2031-03-24';
  const on = await named('Has Push');
  await named('Lacks Push');
  await addDevice(on.sub, 'has');
  await extraOf(on.sub, date);
  const day = await S.dayView(main._id, date, when(addDays(date, -2)));
  assert.ok(day.withoutPush.includes('Lacks Push'));
  assert.ok(!day.withoutPush.includes('Has Push'));
  assert.deepEqual(day.extras.map((e) => [e.subscriberName, e.name]), [['Has Push', items.find((i) => i.code === 'RC01').name]]);
});

test('the home-screen icon opens the dashboard', async () => {
  const { sub } = await named('Homer');
  const path = `/my-plan/${await tokenOf(sub)}`;
  const res = await fetch(`${base}/public/plan/${await tokenOf(sub)}/manifest.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/manifest\+json/);
  const manifest = await res.json();
  assert.equal(manifest.start_url, path);
  assert.equal(manifest.id, path);
  assert.equal(manifest.scope, '/');
  assert.ok(manifest.icons.every((i) => i.src.startsWith('/')));
  assert.equal((await pub('GET', `/public/plan/${lib.token()}/manifest.webmanifest`)).status, 404);
});

test('an extra whose meal was never made expires when its time is over', async () => {
  const date = '2031-04-07';
  const { sub } = await named('Never Cooked');
  const waiting = await extraOf(sub, date);
  const agreed = await extraOf(sub, date);
  await answer(agreed, true, date);
  const states = async () => [(await extraNow(waiting)).status, (await extraNow(agreed)).status];
  await S.createDueMeals(when(date, '14:59'));
  assert.deepEqual(await states(), ['requested', 'accepted']);
  await S.createDueMeals(when(date, '15:00'));
  assert.deepEqual(await states(), ['expired', 'expired']);
  assert.equal((await slotsOf(sub)).length, 0);
});

test('start dates must be real and at most 60 days ahead', async () => {
  const plan = await newPlan(EVERY_DAY);
  const counter = async (startDate) => (await call('cashier', 'POST', '/subscriptions', buy(plan, { startDate }))).status;
  assert.equal(await counter(later(61)), 400);
  assert.equal(await counter('2027-02-30'), 400);
  assert.equal(await counter('2027-13-45'), 400);
  assert.equal(await counter('soon'), 400);
  assert.equal(await counter(later(60)), 201);
  // A public request goes through the same check. This network's requests are nearly used up, so it is called directly.
  const settings = await S.settingsOf(main._id);
  assert.throws(() => S.checkStart(settings, later(61)), { status: 400 });
  const waiting = await asked(plan);
  assert.equal((await call('cashier', 'POST', `/subscriptions/${waiting._id}/accept`, { mode: 'cash', startDate: later(61) })).status, 400);
  // Every other date these routes take.
  const { sub } = await named('Dated');
  const mine = await mineOf(sub);
  const bad = '2027-02-30';
  for (const [role, method, path, body] of [
    ['guest', 'POST', `${mine}/skip`, { date: bad, meal: 'lunch' }],
    ['guest', 'POST', `${mine}/unskip`, { date: bad, meal: 'lunch' }],
    ['guest', 'POST', `${mine}/pause`, { from: bad, to: later(3) }],
    ['guest', 'POST', `${mine}/pause`, { from: later(3), to: '2027-04-31' }],
    ['guest', 'POST', `${mine}/extras`, { date: bad, meal: 'lunch', itemId: item('RC01'), qty: 1 }],
    ['cashier', 'POST', `/subscriptions/${sub._id}/skip`, { date: bad, meal: 'lunch' }],
    ['manager', 'PUT', `/subscriptions/plans/${plan._id}/menu`, { meal: 'lunch', date: bad, dishes: [] }],
    ['cashier', 'GET', `/subscriptions/day?date=${bad}`],
  ]) assert.equal((await call(role, method, path, body)).status, 400, path);
});

/* ---- the scheduled command ---- */
/** Runs run-due.js as the schedule does. It gets everything through its environment, and is killed if it does not end by itself. */
const runDue = (env) => new Promise((resolve) => {
  execFile(process.execPath, [fileURLToPath(new URL('../src/run-due.js', import.meta.url))], {
    env: { ...process.env, PUSH_PUBLIC_KEY: '', PUSH_PRIVATE_KEY: '', ...env }, timeout: 60000,
  }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }));
});

/** The command uses the real time, so this outlet's times cover the whole day. Settings like these can only be written here. */
const wholeDay = async (t) => {
  const settings = await S.settingsOf(main._id);
  const before = { notifyAt: settings.notifyAt, cutoff: settings.cutoff, lunch: { createAt: settings.lunch.createAt, createUntil: settings.lunch.createUntil } };
  await S.SubscriptionSetting.updateOne({ outletId: main._id }, { notifyAt: '00:00', cutoff: '24:00', lunch: { createAt: '00:00', createUntil: '24:00' } });
  // A printer prints nothing sent before it was added, and its id says when that was. This one was added long ago.
  await M.Outlet.updateOne({ _id: main._id }, { printers: [{ _id: '1'.padStart(24, '0'), name: 'Hot', host: '10.0.0.9', use: 'Kitchen' }] });
  t.after(async () => {
    await S.SubscriptionSetting.updateOne({ outletId: main._id }, before);
    await M.Outlet.updateOne({ _id: main._id }, { printers: [] });
  });
};

test('one run from the command line makes the meals', async (t) => {
  await wholeDay(t);
  const today = lib.istDate();
  const dueToday = async (name) => {
    const { plan, sub } = await named(name);
    // The days after today too, in case midnight passes during the test.
    for (const days of [0, 1, 2]) await setMenu(plan, addDays(today, days));
    await startsOn(sub, today);
    return sub;
  };
  /** One meal, one order, one kitchen ticket and one notice. */
  const madeOnce = async (sub, name) => {
    assert.deepEqual((await slotsOf(sub)).map((s) => s.status), ['made']);
    const orders = await M.Order.find({ outletId: main._id, 'customer.name': name, status: 'nocharge' });
    assert.equal(orders.length, 1);
    const [order] = orders;
    assert.equal((await P.PrintJob.find({ outletId: main._id, label: `Kitchen ticket ${order.lines[0].kotNo} for #${order.number}` })).length, 1);
    assert.equal((await noticesOf(sub)).length, 1);
  };
  const passes = (run) => assert.equal(run.code, 0, run.output);

  // Alone first, so whatever it leaves behind is its own work.
  const alone = await dueToday('Scheduled');
  passes(await runDue());
  await madeOnce(alone, 'Scheduled');

  // Two runs and this process at the same moment, as when the server is awake.
  const shared = await dueToday('Scheduled Twice');
  const [first, second] = await Promise.all([runDue(), runDue(), S.createDueMeals(), S.sendNotices()]);
  passes(first);
  passes(second);
  await madeOnce(shared, 'Scheduled Twice');
  await madeOnce(alone, 'Scheduled');
});

test('the command ends with 1 and keeps the database address to itself when it cannot run', async () => {
  for (const url of ['postgres://postgres:s3cret-word@127.0.0.1:1/postgres', 'postgres://postgres:s3cret-word@[bad/postgres']) {
    const run = await runDue({ DATABASE_URL: url });
    assert.equal(run.code, 1, run.output);
    assert.match(run.output, /Meal plan run failed/);
    assert.doesNotMatch(run.output, /s3cret-word/);
  }
});

test('a step of the command that fails does not stop the others, and every ticket is queued before it ends', async (t) => {
  await wholeDay(t);
  const { plan, sub } = await named('Half Broken');
  const today = lib.istDate();
  for (const days of [0, 1, 2]) await setMenu(plan, addDays(today, days));
  await startsOn(sub, today);
  // Breaks the end of the first step and all of the second, and makes the printer queue slow.
  const breakIt = `
    const url = (f) => new URL(f, ${JSON.stringify(new URL('../src/', import.meta.url).href)}).href;
    const { MealExtra } = await import(url('services/subscriptions.js'));
    const { PrintJob } = await import(url('services/printing.js'));
    const { Outlet } = await import(url('models.js'));
    MealExtra.find = () => { throw new Error('extras are broken'); };
    const find = Outlet.find.bind(Outlet);
    Outlet.find = (filter, ...rest) => { if (filter?.['printers.0']) throw new Error('printers are broken'); return find(filter, ...rest); };
    const create = PrintJob.create.bind(PrintJob);
    PrintJob.create = async (...a) => { await new Promise((r) => setTimeout(r, 1500)); return create(...a); };`;
  const run = await runDue({ NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(breakIt)}` });
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /extras are broken/);
  assert.match(run.output, /printers are broken/);
  assert.doesNotMatch(run.output, /\n\s+at /);
  assert.deepEqual((await slotsOf(sub)).map((s) => s.status), ['made']);
  assert.equal((await noticesOf(sub)).length, 1);
  const [order] = await M.Order.find({ outletId: main._id, 'customer.name': 'Half Broken', status: 'nocharge' });
  assert.equal(await P.PrintJob.countDocuments({ outletId: main._id, label: `Kitchen ticket ${order.lines[0].kotNo} for #${order.number}` }), 1);
});

test('kitchen tickets are looked for over the last 30 minutes, once, in every outlet', async (t) => {
  await wholeDay(t);
  t.after(() => M.Outlet.updateOne({ _id: second._id }, { printers: [] }));
  const HOT = 'Kitchen (hot) + grill';
  const old = (n) => [{ _id: String(n).padStart(24, '0'), name: `Hot ${n}`, host: '10.0.0.9', use: HOT }];
  await M.Outlet.updateMany({ _id: { $in: [main._id, second._id] } }, { printers: old(2) });
  /** An ordinary order whose ticket was sent some minutes ago and never queued. */
  let kotNo = 900;
  const lost = (outlet, minutes) => M.Order.create({
    outletId: outlet._id, trackToken: lib.token(), number: ++kotNo, type: 'pickup', channel: 'pos', status: 'paid',
    lines: [{ name: 'Rice', qty: 1, unitPrice: 100, station: HOT, status: 'queued', kotNo, sentAt: new Date(Date.now() - minutes * 60000) }],
  });
  const jobs = (o) => P.PrintJob.find({ outletId: o.outletId, label: `Kitchen ticket ${o.lines[0].kotNo} for #${o.number}` });
  const [first, other] = (await M.Outlet.find({ 'printers.0': { $exists: true } })).filter((o) => [main, second].some((x) => String(x._id) === String(o._id)));
  const [inFirst, inOther, tooOld] = [await lost(first, 25), await lost(other, 25), await lost(other, 31)];

  // One outlet that fails is logged, and the next one is still looked at.
  const said = t.mock.method(console, 'error', () => {});
  const find = M.Order.find;
  const broken = t.mock.method(M.Order, 'find', function (filter, ...rest) {
    if (String(filter.outletId) === String(first._id)) throw new Error('orders are broken');
    return find.call(this, filter, ...rest);
  });
  await P.findMissed();
  broken.mock.restore();
  assert.ok(said.mock.calls.some((c) => c.arguments.join(' ').includes('orders are broken')));
  said.mock.restore();
  assert.equal((await jobs(inFirst)).length, 0);
  assert.equal((await jobs(inOther)).length, 1);
  assert.equal((await jobs(tooOld)).length, 0);

  await Promise.all([P.findMissed(), P.findMissed()]);
  await P.findMissed();
  assert.equal((await jobs(inFirst)).length, 1);
  const [job] = await jobs(inOther);
  // Its waiting time counts from when the food was sent, so it is not printed an hour late.
  assert.equal(job.createdAt.getTime(), inOther.lines[0].sentAt.getTime());

  // Once printed or cleared it stays printed, also when another printer takes over the station.
  await P.PrintJob.updateOne({ _id: job._id }, { status: 'done' });
  await M.Outlet.updateOne({ _id: other._id }, { printers: old(3) });
  await P.findMissed();
  assert.equal((await jobs(inOther)).length, 1);
  // One that never came out does move to the new printer.
  await P.PrintJob.updateOne({ _id: job._id }, { status: 'failed' });
  await P.findMissed();
  assert.equal((await jobs(inOther)).length, 2);
});

/* ---- sample data for an outlet that is already in use ---- */
const WEEKLY = 'Weekly seafood lunch';
const MONTHLY = 'Monthly seafood lunch and dinner';
let outletNo = 0;
/** An outlet with some of the dishes from before the seafood, and a dish of its own that uses one of the seafood codes. */
const olderOutlet = async (more) => {
  const n = ++outletNo;
  const outlet = await M.Outlet.create({ name: `Older ${n}`, code: `O${n}`, slug: `older-${n}`, stations: ['Kitchen', 'Tandoor'], ...more });
  const outletId = outlet._id;
  const [rices, breads] = await M.Category.create(['Rice', 'Breads'].map((name, sort) => ({ outletId, name, sort })));
  const basmati = await M.Material.create({ outletId, name: 'Basmati rice', unit: 'kg', stock: 7, avgCost: 9000 });
  await M.Item.create([
    { outletId, code: 'RC02', name: 'Chicken biryani', categoryId: rices._id, price: 31000, diet: 'nonveg', station: 'Kitchen', taxRate: 5, recipe: [{ materialId: basmati._id, qty: 0.2, variant: '' }] },
    { outletId, code: 'RC03', name: 'jeera rice ', categoryId: rices._id, price: 15000, station: 'Kitchen', taxRate: 5 },
    { outletId, code: 'BR01', name: 'Tandoori roti', categoryId: breads._id, price: 2500, station: 'Tandoor', taxRate: 5, available: false },
    { outletId, code: 'SF01', name: 'Soup of the day', categoryId: breads._id, price: 9900, station: 'Kitchen', taxRate: 5 },
  ]);
  return outlet;
};
const addSample = async (outlet, now) => (await import('../src/seed-plans.js')).addSamplePlans(outlet.slug, () => {}, now);
/** How many rows every table has. */
const rowCounts = async () => Object.fromEntries(await Promise.all(Object.values(models).map(async (X) => [X.modelName, await X.countDocuments({})])));
/** Every stored column of an outlet's rows, as text. */
const rawRows = async (table, outlet, ids) => (await sql(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE "outletId" = $1 AND "_id" = ANY($2::text[]) ORDER BY "_id"`, [outlet._id, ids])).map((r) => r.row);
const subsOf = async (outlet) => Object.fromEntries((await S.Subscription.find({ outletId: outlet._id })).map((s) => [s.name, s]));
const billsOf = (outlet) => M.Order.find({ outletId: outlet._id }).sort({ _id: 1 }).lean();

test('the demo dishes, categories and materials are the same as ever', async () => {
  const [categories, materials, groups] = await Promise.all([M.Category, M.Material, M.AddonGroup].map((X) => X.find({ outletId: main._id }).lean()));
  const nameOf = (list, id) => list.find((x) => String(x._id) === String(id)).name;
  const menu = {
    categories: categories.sort((a, b) => a.sort - b.sort).map((c) => c.name),
    materials: materials.map((m) => [m.name, m.unit, m.minStock, m.avgCost, m.group]).sort(),
    // Read before any test changed a dish.
    dishes: items.map((i) => [
      i.code, i.name, nameOf(categories, i.categoryId), i.price, i.diet, i.station, i.taxRate, i.hsn, i.description ?? '',
      i.recipe.map((r) => [nameOf(materials, r.materialId), r.qty, r.variant]), i.variants.map((v) => [v.name, v.price]), i.addonGroupIds.map((g) => nameOf(groups, g)),
    ]).sort(),
  };
  assert.deepEqual([menu.categories.length, menu.materials.length, menu.dishes.length], [8, 16, 31]);
  // Taken before the lists were shared with seed-plans.js. A change to the demo menu needs a new one.
  assert.equal(createHash('sha256').update(JSON.stringify(menu)).digest('hex'), '5c2eb168b3d3efca1246737d60f37468d4bd5a3e4669238e11a844e911c77342');
});

test('sample plans are added to an outlet with an older menu', async () => {
  // Closed for web orders, with prices that include tax, and no open cash register.
  const outlet = await olderOutlet({ webOrdering: false, taxInclusive: true });
  const outletId = outlet._id;
  const ids = (await M.Item.find({ outletId })).map((i) => i._id);
  const old = { items: await rawRows('items', outlet, ids), materials: await M.Material.find({ outletId }).lean(), categories: await M.Category.find({ outletId }).lean() };
  const { added, notes } = await addSample(outlet);
  assert.deepEqual(added, {
    materials: 6, categories: 1, dishes: 7, plans: 2, 'menu slots': 18, 'paid subscriptions': 4, 'waiting requests': 1, 'cancelled meals': 7, 'extras waiting': 1,
  });
  assert.deepEqual(notes, []);

  assert.deepEqual(await rawRows('items', outlet, ids), old.items);
  for (const [X, list] of [[M.Material, old.materials], [M.Category, old.categories]]) assert.deepEqual(await X.find({ _id: { $in: list.map((x) => x._id) } }).lean(), list);
  const menu = await M.Item.find({ outletId }).lean();
  assert.equal(new Set(menu.map((i) => i.code)).size, 11);
  // SF01 to SF07 are the codes of the demo's own dishes, so the first free one is SF08.
  const fish = menu.find((i) => i.name === 'Fish fry');
  assert.deepEqual([fish.code, fish.price, fish.diet, fish.station, fish.taxRate], ['SF08', 22000, 'nonveg', 'Kitchen', 5]);
  assert.equal(menu.find((i) => i.name === 'Fish curry').code, 'SF04');
  const seer = await M.Material.findOne({ outletId, name: 'Seer fish' });
  assert.deepEqual(fish.recipe.map((r) => [String(r.materialId), r.qty]), [[String(seer._id), 0.2]]);
  assert.equal((await M.Category.findById(fish.categoryId)).name, 'Seafood');

  const plans = await S.Plan.find({ outletId }).sort({ price: 1 }).lean();
  assert.deepEqual(plans.map((p) => [p.name, p.period, p.mealCount, p.price, p.taxRate]), [[WEEKLY, 'weekly', 6, 120000, 5], [MONTHLY, 'monthly', 48, 880000, 5]]);
  const nameOf = (id) => menu.find((i) => String(i._id) === String(id)).name;
  // 2030-01-09 is a Wednesday.
  assert.deepEqual((await S.menuFor(plans[1]._id, '2030-01-09', 'dinner')).map((d) => [nameOf(d.itemId), d.qty]), [['Prawn masala', 1], ['Tandoori roti', 3]]);
  assert.deepEqual((await S.menuFor(plans[0]._id, '2030-01-09', 'lunch')).map((d) => [nameOf(d.itemId), d.qty]), [['Fish curry', 1], ['jeera rice ', 1]]);

  const subs = await subsOf(outlet);
  assert.deepEqual(Object.values(subs).map((s) => [s.name, s.phone, s.planName, s.portions, s.type, s.status]).sort(), [
    ['Anita Nair', '9800000011', WEEKLY, 1, 'pickup', 'active'],
    ['Fathima Sheikh', '9800000013', WEEKLY, 1, 'delivery', 'active'],
    ['Joseph Mathew', '9800000014', MONTHLY, 1, 'pickup', 'active'],
    ['Meera Iyer', '9800000015', WEEKLY, 1, 'pickup', 'requested'],
    ['Rahul Menon', '9800000012', MONTHLY, 2, 'delivery', 'active'],
  ]);
  for (const s of Object.values(subs)) {
    assert.ok(s.token);
    if (s.type === 'delivery') assert.match(s.address, /Bengaluru/);
  }
  const extras = await S.MealExtra.find({ outletId });
  assert.deepEqual(extras.map((e) => [String(e.subscriptionId), e.name, e.qty, e.status]), [[String(subs['Fathima Sheikh']._id), 'Fish fry', 1, 'requested']]);
});

test('the sample bills are the plan price with tax, for each portion', async () => {
  for (const [taxInclusive, withTax] of [[true, (p) => p], [false, (p) => (p * 105) / 100]]) {
    const outlet = await olderOutlet({ taxInclusive });
    await addSample(outlet);
    const bills = await billsOf(outlet);
    const subs = await subsOf(outlet);
    const owner = await M.User.findOne({ role: 'owner' });
    assert.equal(bills.length, 4);
    for (const [name, total] of [['Anita Nair', 120000], ['Rahul Menon', 2 * 880000], ['Fathima Sheikh', 120000], ['Joseph Mathew', 880000]]) {
      const bill = bills.find((b) => String(b._id) === String(subs[name].orderId));
      assert.equal(bill.totals.total, withTax(total), name);
      assert.deepEqual([bill.status, bill.payments.length, bill.payments[0].mode, bill.payments[0].ref, bill.payments[0].amount], ['paid', 1, 'upi', 'SAMPLE', withTax(total)]);
      assert.deepEqual([String(bill.createdBy), bill.staffName], [String(owner._id), owner.name]);
      assert.equal((await M.Customer.findOne({ outletId: outlet._id, phone: subs[name].phone })).visits, 1);
    }
    assert.ok(!subs['Meera Iyer'].orderId);
    // No money went into the drawer, so an open one must not look short.
    assert.equal(await M.CashMove.countDocuments({ outletId: outlet._id }), 0);
  }
});

test('sample plans can be added at any time of day', async () => {
  // Each time, the first day a plan may start on, and the Tuesday of the week after. 2030-03-03 is a Sunday.
  for (const [now, start, lunch, tuesday] of [
    [when('2030-03-02', '19:59'), '2030-03-03', '2030-03-04', '2030-03-05'],
    [when('2030-03-02', '23:59'), '2030-03-04', '2030-03-04', '2030-03-05'],
    [when('2030-03-03', '00:00'), '2030-03-04', '2030-03-04', '2030-03-05'],
    [when('2030-03-03', '20:00'), '2030-03-05', '2030-03-05', '2030-03-05'],
    [when('2030-03-04', '12:00'), '2030-03-05', '2030-03-05', '2030-03-12'],
    [when('2030-03-05', '23:59'), '2030-03-07', '2030-03-07', '2030-03-12'],
  ]) {
    const outlet = await olderOutlet();
    const { added } = await addSample(outlet, now);
    assert.equal(added['cancelled meals'], 7, String(now));
    const subs = await subsOf(outlet);
    assert.deepEqual([...new Set(Object.values(subs).map((s) => s.startDate))], [start]);
    const skipped = async (name) => (await slotsOf(subs[name], { status: 'skipped' })).map((s) => `${s.date} ${s.meal}`).sort();
    assert.deepEqual(await skipped('Rahul Menon'), [`${lunch} lunch`]);
    assert.deepEqual(await skipped('Joseph Mathew'), [0, 1, 2].flatMap((n) => ['dinner', 'lunch'].map((meal) => `${addDays(tuesday, n)} ${meal}`)));
    assert.deepEqual((await S.MealExtra.find({ outletId: outlet._id })).map((e) => [e.date, e.meal]), [[lunch, 'lunch']]);
  }
});

test('adding sample plans again adds nothing', async () => {
  const outlet = await olderOutlet();
  await addSample(outlet);
  const again = async () => {
    const before = [await rowCounts(), await billsOf(outlet)];
    const { added } = await addSample(outlet);
    assert.deepEqual(Object.values(added).filter(Boolean), []);
    assert.deepEqual([await rowCounts(), await billsOf(outlet)], before);
  };
  await again();
  // Staff and customers have changed all kinds of things since.
  const subs = await subsOf(outlet);
  await stop(subs['Anita Nair']);
  await S.Subscription.updateMany({ outletId: outlet._id }, { requestKey: null });
  const [skipped] = await slotsOf(subs['Rahul Menon']);
  await S.unskip(subs['Rahul Menon'], skipped, 'customer');
  const [extra] = await S.MealExtra.find({ outletId: outlet._id });
  await S.answerExtra(outlet, extra._id, false, STAFF);
  const weekly = await S.Plan.findOne({ outletId: outlet._id, name: WEEKLY });
  await S.PlanMenu.deleteOne({ planId: weekly._id, meal: 'lunch', weekday: 2 });
  await S.Plan.updateOne({ _id: weekly._id }, { name: 'Fish at noon' });
  await M.Item.updateOne({ outletId: outlet._id, name: 'Fish curry' }, { name: 'Coastal curry' });
  await again();
});

test('sample plans that stopped half-way are completed, and nobody is billed twice', async (t) => {
  const outlet = await olderOutlet();
  const breakAt = async (X, method, nth) => {
    const real = X[method];
    let calls = 0;
    const mocked = t.mock.method(X, method, function (...args) {
      if (++calls === nth) throw new Error('Stopped here');
      return real.apply(this, args);
    });
    await assert.rejects(addSample(outlet), { message: 'Stopped here', halfWay: true });
    mocked.mock.restore();
  };
  await breakAt(M.Item, 'create', 3);
  await breakAt(S.PlanMenu, 'create', 5);
  // Rahul has paid, and his lunch is not cancelled yet.
  await breakAt(S.MealSlot, 'create', 1);
  assert.equal((await billsOf(outlet)).length, 2);
  // A replaced link also drops the key of the sale.
  await S.Subscription.updateMany({ outletId: outlet._id }, { requestKey: null });
  await breakAt(S.MealExtra, 'create', 1);
  assert.equal((await billsOf(outlet)).length, 3);
  await addSample(outlet);
  assert.equal((await billsOf(outlet)).length, 4);
  assert.equal(await S.Subscription.countDocuments({ outletId: outlet._id }), 5);
  assert.equal(await S.MealSlot.countDocuments({ outletId: outlet._id }), 7);
  assert.equal(await S.MealExtra.countDocuments({ outletId: outlet._id }), 1);
  assert.equal(await S.PlanMenu.countDocuments({ outletId: outlet._id }), 18);
  assert.equal(await M.Item.countDocuments({ outletId: outlet._id }), 11);
});

test('sample plans use what the outlet has, and leave real customers alone', async () => {
  const outlet = await olderOutlet({ stations: ['Kitchen'] });
  const outletId = outlet._id;
  const regular = await M.Customer.create({ outletId, name: 'A Regular', phone: '9800000011', points: 5 });
  const [cat] = await M.Category.create([{ outletId, name: 'Seafood', sort: 9 }]);
  const fish = await M.Item.create({ outletId, code: 'F1', name: 'Fish fry', categoryId: cat._id, price: 100, variants: [{ name: 'Small', price: 100 }, { name: 'Big', price: 200 }] });
  const plan = await S.Plan.create({ outletId, name: WEEKLY, period: 'weekly', price: 50000, taxRate: 5, weekdays: [1], meals: ['lunch'], mealCount: 1 });
  await S.PlanMenu.create({ outletId, planId: plan._id, meal: 'lunch', weekday: 1, dishes: [{ itemId: fish._id, variant: 'Big', qty: 1 }] });
  const { added, notes } = await addSample(outlet);
  assert.equal(added.categories, 0);
  assert.equal(added.plans, 1);
  assert.equal(added['menu slots'], 17);
  assert.equal((await S.MealExtra.findOne({ outletId })).variant, 'Small');
  assert.deepEqual(notes.map((n) => n.split(' ').slice(0, 2).join(' ')), ['Anita Nair']);
  assert.ok(!notes.some((n) => /98000/.test(n)));
  assert.deepEqual(await M.Customer.findById(regular._id).lean(), regular.toObject());
  assert.equal((await S.menuFor(plan._id, '2030-01-07', 'lunch'))[0].variant, 'Big');
  const monthly = await S.Plan.findOne({ outletId, name: MONTHLY });
  assert.equal((await S.menuFor(monthly._id, '2030-01-08', 'dinner'))[0].variant, 'Small');
  assert.equal((await S.Plan.findById(plan._id)).price, 50000);

  // None of these can be sold, so nothing at all is added.
  for (const [reason, spoil] of [
    [/not on sale/, (o) => S.Plan.create({ outletId: o._id, name: WEEKLY, period: 'weekly', price: 1, taxRate: 5, weekdays: [1], meals: ['lunch'], mealCount: 1, active: false })],
    [/Chicken biryani/, async (o) => {
      const group = await M.AddonGroup.create({ outletId: o._id, name: 'Spice', min: 1, max: 1, options: [{ name: 'Hot', price: 0 }] });
      await M.Item.updateOne({ outletId: o._id, code: 'RC02' }, { addonGroupIds: [group._id] });
    }],
    // A combo whose dish was deleted.
    [/Chicken biryani/, (o) => M.Item.updateOne({ outletId: o._id, code: 'RC02' }, { combo: [{ itemId: new M.Item()._id, variant: '', qty: 1 }] })],
    [/Fish fry/, (o) => M.Item.create({ outletId: o._id, code: 'F1', name: 'Fish fry', price: 100, combo: [{ itemId: new M.Item()._id, variant: '', qty: 1 }] })],
    // These could be on a plan's menu, but nobody could ask for them as an extra.
    [/Fish fry/, (o) => M.Item.create({ outletId: o._id, code: 'F1', name: 'Fish fry', price: 100, online: false })],
    [/Fish fry/, async (o) => {
      const group = await M.AddonGroup.create({ outletId: o._id, name: 'Dips', min: 0, max: 1, options: [{ name: 'Mint', price: 0 }] });
      await M.Item.create({ outletId: o._id, code: 'F1', name: 'Fish fry', price: 100, addonGroupIds: [group._id] });
    }],
  ]) {
    const other = await olderOutlet();
    await spoil(other);
    const before = await rowCounts();
    await assert.rejects(addSample(other), (e) => reason.test(e.message) && !e.halfWay);
    assert.deepEqual(await rowCounts(), before);
  }
});

const runSeedPlans = (args, env) => new Promise((resolve) => {
  execFile(process.execPath, [fileURLToPath(new URL('../src/seed-plans.js', import.meta.url)), ...args], { env: { ...process.env, ...env }, timeout: 60000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }));
});

test('the sample plans command tells what it added and ends', async () => {
  const outlet = await olderOutlet();
  const before = await rowCounts();
  for (const args of [[], ['no-such-outlet'], [outlet.slug, '--Live'], [outlet.slug, '--live']]) {
    const run = await runSeedPlans(args);
    assert.equal(run.code, 1, run.output);
    assert.ok(!run.output.includes('no-such-outlet'));
    assert.deepEqual(await rowCounts(), before);
  }
  const hosted = 'postgres://postgres:s3cret-word@db-host.invalid/postgres';
  for (const [url, says, ...more] of [
    ['postgres://postgres:s3cret-word@127.0.0.1:1/postgres', /could not be reached/],
    ['postgres://postgres:s3cret-word@[bad/postgres', /could not be reached/],
    [hosted, /could not be reached/, '--live'],
    [hosted, /hosted database.*--live/],
  ]) {
    const lost = await runSeedPlans([outlet.slug, ...more], { DATABASE_URL: url });
    assert.equal(lost.code, 1);
    assert.match(lost.output, says);
    assert.doesNotMatch(lost.output, /s3cret-word|127\.0\.0\.1|db-host|bad/);
  }

  // The database refuses the extra, so four plans are paid by then.
  const table = S.MealExtra.table;
  await sql(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'refused'; END $f$; CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`);
  const broken = await olderOutlet();
  try {
    const half = await runSeedPlans([broken.slug]);
    assert.equal(half.code, 1);
    assert.match(half.output, /refused.*Some data may have been added.*again/s);
  } finally {
    await sql(`DROP TRIGGER refuse ON ${table}; DROP FUNCTION refuse()`);
  }
  assert.equal((await runSeedPlans([broken.slug])).code, 0);
  assert.equal((await billsOf(broken)).length, 4);

  const run = await runSeedPlans([outlet.slug]);
  assert.equal(run.code, 0, run.output);
  assert.ok(run.output.startsWith(`${outlet.name}, on this computer\n`), run.output);
  assert.doesNotMatch(run.output, /Some data/);
  assert.match(run.output, /dishes: 7\n/);
  assert.match(run.output, /paid subscriptions: 4\n/);
  for (const s of Object.values(await subsOf(outlet))) assert.ok(!run.output.includes(s.token));
  assert.doesNotMatch(run.output, /98000000|postgres|my-plan/);
  const again = await runSeedPlans([outlet.slug]);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /already .* Nothing was added/);
});

test('the sample plans command knows which computer the database is on', async () => {
  const { onThisComputer } = await import('../src/seed-plans.js');
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '[::1]']) assert.equal(onThisComputer(`postgres://u:p@${host}:5432/db`), true, host);
  for (const host of ['db.example.com', 'localhost.example.com', '10.0.0.4']) assert.equal(onThisComputer(`postgres://u:p@${host}/db?sslmode=require`), false, host);
  // The driver connects to this host, not to the one in front.
  assert.equal(onThisComputer('postgres://u:p@localhost/db?host=db.example.com'), false);
  // Another way to write 127.0.0.1. It is not one of the names above, so it takes the path of a hosted database.
  const outlet = await olderOutlet();
  const url = `${process.env.DATABASE_URL}?host=::ffff:127.0.0.1`;
  assert.equal((await runSeedPlans([outlet.slug], { DATABASE_URL: url })).code, 1);
  assert.equal(await S.Plan.countDocuments({ outletId: outlet._id }), 0);
  const run = await runSeedPlans([outlet.slug, '--live'], { DATABASE_URL: url });
  assert.equal(run.code, 0, run.output);
  assert.ok(run.output.startsWith(`${outlet.name}, on a hosted database\n`), run.output);
});

// Last, because it uses up this network's requests.
test('requests and changes are rate limited', async () => {
  const { sub } = await named('Busy');
  const { sub: calm } = await named('Calm');
  const hit = async (mine) => (await pub('POST', `${mine}/unskip`, { date: later(3), meal: 'lunch' })).status;
  const mine = await mineOf(sub);
  for (let i = 0; i < 60; i++) assert.equal(await hit(mine), 200);
  assert.equal(await hit(mine), 429);
  assert.equal(await hit(await mineOf(calm)), 200);
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await pub('POST', `${store()}/${calm.planId}/request`, {})).status);
  assert.equal(statuses.at(-1), 429);
});
