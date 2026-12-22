import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { computeTotals } from '../../shared/billing.js';
import { csvCell, csvText } from '../../web/src/pages/reports/csv.js';

const PASSWORD = 'test-password-123';
let rs, server, base, M, main, second, items, xmlText;
let seq = 0;
const jars = {};

async function call(role, method, path, body, { outlet = main?._id } = {}) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(outlet || '') }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
const byCode = (code) => items.find((i) => i.code === code);
const line = (code, qty, more = {}) => {
  const i = byCode(code);
  return { itemId: i._id, name: i.name, variant: '', addons: [], qty, unitPrice: i.price, taxRate: i.taxRate, taxType: i.taxType, hsn: i.hsn, status: 'served', sentAt: new Date(), ...more };
};
/** A past order, with totals from the real billing maths. */
async function past(at, lines, more = {}) {
  const o = { type: 'pickup', channel: 'pos', servicePct: 0, packaging: 0, delivery: 0, taxInclusive: false, defaultTaxRate: 5, staffName: 'Asha', status: 'paid', ...more };
  const totals = computeTotals({ ...o, lines });
  const time = new Date(at);
  const [doc] = await M.Order.create([{
    outletId: main._id, trackToken: randomUUID(), number: ++seq, invoiceNo: `T/${String(seq).padStart(4, '0')}`, createdAt: time, paidAt: time, lines, totals, payments: [{ mode: 'cash', amount: totals.total, at: time }], ...o,
  }]);
  return doc;
}

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URL = rs.getUri('test');
  process.env.JWT_SECRET = 'x'.repeat(40);
  await mongoose.connect(process.env.MONGO_URL);
  M = await import('../src/models.js');
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  const { createApp } = await import('../src/app.js');
  ({ xmlText } = await import('../src/modules/insights.js'));
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  second = await M.Outlet.findOne({ code: 'JN' });
  items = await M.Item.find({ outletId: main._id }).lean();
  for (const role of ['owner', 'manager', 'cashier']) {
    jars[role] = (await call(role, 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD })).cookie.split(';')[0];
  }
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('roles, input checks and the owner-only outlet view', async () => {
  const q = 'from=2025-03-01&to=2025-03-02';
  for (const p of [`/insights/menu?${q}`, `/insights/activity?${q}`, '/insights/gst?month=2025-03', '/insights/day-close?date=2025-03-01', `/insights/tally?${q}`, '/insights/ledgers']) {
    assert.equal((await call('cashier', 'GET', p)).status, 403, p);
    assert.equal((await call('manager', 'GET', p, null, { outlet: second._id })).status, 403, p);
  }
  assert.equal((await call('manager', 'GET', `/insights/outlets?${q}`)).status, 403);
  assert.equal((await ok('owner', 'GET', `/insights/outlets?${q}`)).length, 2);
  for (const p of ['/insights/menu?from=2025-03-02&to=2025-03-01', '/insights/menu?from=2020-01-01&to=2025-01-01', '/insights/gst?month=2025-13', '/insights/day-close?date=2025-02-31', '/insights/day-close?date=2999-01-01', `/insights/activity?${q}&limit=0`]) {
    assert.equal((await call('manager', 'GET', p)).status, 400, p);
  }
  assert.equal((await call('manager', 'GET', `/insights/compare/constructor?${q}&from2=2025-01-01&to2=2025-01-02`)).status, 404);
});

test('day close: locked figures stay put and later changes show beside them', async () => {
  const day = '2025-03-10';
  const url = `/insights/day-close?date=${day}`;
  // 00:30 IST on the 10th is still the 9th in UTC.
  const first = await past('2025-03-10T00:30:00+05:30', [line('BR02', 2), line('TN01', 1, { status: 'void', voidBy: 'Dev' })], { tips: [{ mode: 'cash', amount: 2000 }] });
  await past('2025-03-11T00:10:00+05:30', [line('BR02', 9)]);
  await past('2025-03-10T12:00:00+05:30', [line('BR02', 5)], { status: 'nocharge', noCharge: { kind: 'staff' }, payments: [] });
  await past('2025-03-10T13:00:00+05:30', [line('BR02', 1)], { status: 'open', payments: [], paidAt: null });
  await past('2025-03-10T14:00:00+05:30', [line('RC01', 1)], { channel: 'zomato' });
  const old = await past('2025-03-01T14:00:00+05:30', [line('RC01', 1)]);
  await M.Order.updateOne({ _id: old._id }, { $push: { refunds: { mode: 'cash', amount: 1000, reason: 'Cold', at: new Date('2025-03-10T15:00:00+05:30'), by: 'Dev' } } });
  await M.Register.create({ outletId: main._id, openedBy: 'Asha', openingCash: 5000, open: false, closedAt: new Date('2025-03-10T23:00:00+05:30'), closedBy: 'Asha', expectedCash: 9000, countedCash: 8900 });

  const live = await ok('manager', 'GET', url);
  assert.equal(live.locked, null);
  assert.equal(live.day.sales.orders, 2);
  assert.equal(live.day.sales.items, 12000 + 24000);
  assert.equal(live.day.sales.total, sum(live.day.payments, 'amount'));
  assert.equal(live.day.taxes.cgst, 300);
  assert.equal(live.day.taxes.platform, 1200);
  assert.equal(live.day.tips, 2000);
  assert.deepEqual([live.day.refunds.amount, live.day.removed.value, live.day.open.count], [1000, 27000, 1]);
  assert.deepEqual([live.day.cash.expected, live.day.cash.counted], [9000, 8900]);

  assert.equal((await call('cashier', 'POST', '/insights/day-close', { date: day, stamp: live.stamp })).status, 403);
  assert.equal((await call('manager', 'POST', '/insights/day-close', { date: day, stamp: 'a'.repeat(64) })).status, 409);
  const codes = (await Promise.all([1, 2, 3].map(() => call('manager', 'POST', '/insights/day-close', { date: day, stamp: live.stamp, note: 'All fine' })))).map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 409, 409]);

  const locked = await ok('manager', 'GET', url);
  assert.equal(locked.locked.note, 'All fine');
  assert.deepEqual(locked.changes, []);
  assert.deepEqual(locked.day, live.day);
  await past('2025-03-10T20:00:00+05:30', [line('BR02', 1)], { payments: [{ mode: 'upi', amount: 6300 }] });
  const later = await ok('manager', 'GET', url);
  assert.deepEqual(later.day, live.day);
  const change = (label) => later.changes.find((c) => c.label === label);
  assert.deepEqual(change('Orders'), { label: 'Orders', type: 'num', locked: 2, now: 3 });
  assert.equal(change('Total sales').now - change('Total sales').locked, 6300);
  assert.deepEqual(change('Paid by UPI'), { label: 'Paid by UPI', type: 'money', locked: 0, now: 6300 });
  const row = (await ok('manager', 'GET', '/insights/day-closes?month=2025-03')).find((d) => d.date === day);
  assert.equal(row.now - row.locked, 6300);
  assert.equal(first.status, 'paid');
});

test('compare: change in rupees and percent, days matched by position', async () => {
  await past('2025-04-01T12:00:00+05:30', [line('BR02', 1)]);
  await past('2025-04-08T12:00:00+05:30', [line('BR02', 2)]);
  await past('2025-04-09T12:00:00+05:30', [line('BR01', 1)], { payments: [{ mode: 'upi', amount: 3200 }] });
  const q = 'from=2025-04-08&to=2025-04-09&from2=2025-04-01&to2=2025-04-02';
  const daily = await ok('manager', 'GET', `/insights/compare/daily?${q}`);
  assert.deepEqual(daily.rows[0], { parts: ['2025-04-08', '2025-04-01'], count: 1, countBefore: 1, now: 12600, before: 6300, change: 6300, percent: 100 });
  assert.equal(daily.rows[1].percent, null);
  assert.equal(daily.rows.length, 2);
  assert.deepEqual(daily.summary.find((s) => s.label === 'Orders'), { label: 'Orders', type: 'num', now: 2, before: 1, change: 1, percent: 100 });
  for (const n of ['hourly', 'items', 'categories', 'payments', 'channels', 'staff']) {
    const d = await ok('manager', 'GET', `/insights/compare/${n}?${q}`);
    assert.equal(sum(d.rows, 'change'), ['items', 'categories'].includes(n) ? 9000 : 9500, n);
  }
});

test('all outlets: sales and food cost stay with their own outlet', async () => {
  const at = new Date('2025-05-05T12:00:00+05:30');
  await past(at, [line('MN01', 2)], { discount: { kind: 'flat', value: 8000 } });
  await past(at, [line('BR02', 1)], { outletId: second._id });
  const milk = await M.Material.findOne({ outletId: main._id, name: 'Milk' });
  await M.StockMove.create([
    { outletId: main._id, materialId: milk._id, qty: -4, cost: 3000, kind: 'sale', createdAt: at }, { outletId: main._id, materialId: milk._id, qty: 1, cost: 3000, kind: 'sale-return', createdAt: at },
    { outletId: main._id, materialId: milk._id, qty: -1, cost: 1000, kind: 'wastage', createdAt: at }, { outletId: main._id, materialId: milk._id, qty: 50, cost: 3000, kind: 'purchase', createdAt: at },
  ]);
  const rows = await ok('owner', 'GET', '/insights/outlets?from=2025-05-05&to=2025-05-05');
  const [a, b] = [main, second].map((o) => rows.find((r) => r._id === String(o._id)));
  assert.deepEqual([a.orders, a.discounts, a.net, a.foodCost, a.foodPercent], [1, 8000, 50000, 10000, 20]);
  assert.deepEqual([b.orders, b.sales, b.foodCost], [1, 6300, 0]);
});

test('menu performance: groups, discounts, missing recipes and missing costs', async () => {
  await M.Material.updateMany({ outletId: main._id }, { avgCost: 10000 });
  await M.Material.updateOne({ outletId: main._id, name: 'Lime' }, { avgCost: 0 });
  await past('2025-06-05T12:00:00+05:30', [line('BR02', 50), line('MN02', 40), line('RC02', 1), line('TN03', 3), line('DR01', 2), line('DR03', 4)]);
  await past('2025-06-05T13:00:00+05:30', [line('TN01', 2, { off: { kind: 'percent', value: 50 } }), { ...line('BR02', 1), itemId: new mongoose.Types.ObjectId(), name: 'Old dish' }]);
  const d = await ok('manager', 'GET', '/insights/menu?from=2025-06-05&to=2025-06-05');
  const get = (name) => d.rows.find((r) => r.name === name);
  assert.equal(get('Butter naan').group, 'volume');
  assert.equal(get('Butter naan').unitCost, 1000);
  assert.equal(get('Butter naan').unitMargin, 5000);
  assert.equal(get('Butter chicken').group, 'star');
  assert.equal(get('Chicken biryani').group, 'hidden');
  assert.equal(get('Water bottle').group, 'loss');
  assert.equal(get('Fresh lime soda').group, 'nocost');
  assert.equal(get('Old dish').group, 'gone');
  assert.deepEqual([get('Charred broccoli').group, get('Charred broccoli').unitMargin, get('Charred broccoli').label], ['norecipe', null, 'No recipe']);
  assert.equal(get('Paneer tikka').price, 13500);
  assert.equal(get('Masala chai').qty, 0);
  assert.deepEqual((await ok('manager', 'GET', '/insights/menu?from=2024-06-05&to=2024-06-05')).rows, []);
});

test('GST working file: every view agrees, refunds and platform tax are apart', async () => {
  const at = '2025-07-31T23:50:00+05:30';
  await past(at, [line('BR02', 3, { hsn: '9963' }), line('TN01', 1, { hsn: '', taxRate: 18 })], { type: 'dinein', servicePct: 7, discount: { kind: 'percent', value: 13 } });
  const refundMe = await past('2025-06-30T12:00:00+05:30', [line('TN01', 1)]);
  const free = await past(at, [line('BR02', 1)], { discount: { kind: 'percent', value: 100 }, payments: [] });
  await past(at, [line('BR02', 1), line('BR03', 1, { taxType: 'VAT', taxRate: 20 })], { channel: 'swiggy' });
  await past('2025-08-01T00:05:00+05:30', [line('BR02', 7)]);
  await M.Order.updateOne({ _id: refundMe._id }, { status: 'refunded', $push: { refunds: { mode: 'upi', amount: refundMe.totals.total, reason: 'Late', at: new Date(at), by: 'Dev' } } });
  const d = await ok('manager', 'GET', '/insights/gst?month=2025-07');
  for (const side of ['restaurant', 'platform']) {
    for (const k of ['taxable', 'cgst', 'sgst']) {
      assert.equal(sum(d[side].invoices.rows, k), sum(d[side].rates.rows, k), `${side} ${k}`);
      assert.equal(sum(d[side].hsn.rows, k), sum(d[side].rates.rows, k), `${side} ${k}`);
    }
  }
  assert.equal(d.restaurant.count, 2);
  assert.ok(d.restaurant.invoices.rows.some((r) => r.invoiceNo === free.invoiceNo && r.taxable === 0));
  assert.ok(d.restaurant.hsn.rows.some((r) => r.about === 'Service, packing and delivery'));
  assert.equal(sum(d.platform.rates.rows, 'taxable'), 6000);
  assert.deepEqual(d.vat, { taxable: 7000, tax: 1400 });
  const [f] = d.restaurant.refunds.rows;
  assert.deepEqual([f.invoiceNo, f.date, f.invoiceDate, f.amount, f.taxable, f.cgst], [refundMe.invoiceNo, '2025-07-31', '2025-06-30', refundMe.totals.total, refundMe.totals.taxable, refundMe.totals.taxes[0].cgst]);
});

test('Tally file: vouchers balance, names are escaped, platform tax is apart', async () => {
  const at = '2025-09-02T12:00:00+05:30';
  const a = await past(at, [line('BR03', 1)]);
  await past(at, [line('BR02', 1)], { payments: [{ mode: 'upi', amount: 300 }, { mode: 'due', amount: 6000 }] });
  await past(at, [line('BR02', 1)], { channel: 'zomato', payments: [{ mode: 'online', amount: 6300 }] });
  await M.Order.updateOne({ _id: a._id }, { $push: { refunds: { $each: [{ mode: 'cash', amount: 500, at: new Date(at) }, { mode: 'online', amount: 100, at: new Date(at) }] } } });
  const names = await ok('manager', 'GET', '/insights/ledgers');
  assert.equal((await call('manager', 'POST', '/insights/ledgers', { ...names, cash: ' ' })).status, 400);
  await ok('manager', 'POST', '/insights/ledgers', { ...names, company: 'A & B "Foods"', cash: '<Cash> & Till\u0001' });
  const { xml, vouchers } = await ok('manager', 'GET', '/insights/tally?from=2025-09-01&to=2025-09-03');
  assert.equal(vouchers, 4);
  assert.ok(xml.includes('<SVCURRENTCOMPANY>A &amp; B &quot;Foods&quot;</SVCURRENTCOMPANY>'));
  assert.ok(xml.includes('<LEDGERNAME>&lt;Cash&gt; &amp; Till</LEDGERNAME>'));
  const parts = xml.match(/<VOUCHER .*?<\/VOUCHER>/g);
  assert.deepEqual(parts.map((p) => /VCHTYPE="(\w+)"/.exec(p)[1]), ['Sales', 'Receipt', 'Payment', 'Journal']);
  const amounts = (p) => Object.fromEntries([...p.matchAll(/<LEDGERNAME>(.*?)<\/LEDGERNAME><ISDEEMEDPOSITIVE>(\w+)<\/ISDEEMEDPOSITIVE><AMOUNT>(.*?)<\/AMOUNT>/g)].map((m) => {
    assert.equal(m[2] === 'Yes', Number(m[3]) < 0);
    return [m[1], Math.round(m[3] * 100)];
  }));
  for (const p of parts) assert.equal(Object.values(amounts(p)).reduce((x, y) => x + y, 0), 0);
  const sale = amounts(parts[0]);
  assert.equal(sale['Tax Paid by Delivery Platforms'], 300);
  assert.equal(sale['Output CGST'], 175 + 150);
  assert.equal(sale['Customer Credit'], -6000);
  assert.equal(sale['Online Orders Receivable'], -6300);
  assert.equal((await call('manager', 'GET', '/insights/tally?from=2025-01-01&to=2025-09-01')).status, 400);
  assert.equal(xmlText('a\ud800\u0000<b>\'"&😀'), 'a\ufffd&lt;b&gt;&apos;&quot;&amp;😀');
});

test('unusual activity goes to the person who did it, or to nobody', async () => {
  const at = new Date('2025-10-04T12:00:00+05:30');
  const flat = (value, reason) => ({ discount: { kind: 'percent', value, reason } });
  const known = await past(at, [line('BR02', 10)], { ...flat(30, 'Regular'), staffName: 'Asha', paidAt: new Date(+at + 3600000) });
  await M.AuditLog.create({ outletId: main._id, by: 'Dev', action: 'Discount given', detail: `Order ${known.number}: 180.00 (Regular)`, createdAt: new Date(+at + 60000) });
  await past(at, [line('BR02', 10)], flat(40, 'Unmatched'));
  await past(at, [line('BR02', 10)], flat(5, 'Small'));
  await past(at, [line('BR02', 10)], { discount: { kind: 'percent', value: 50, code: 'HALF' } });
  await past(at, [line('BR02', 1), line('BR03', 1, { off: { kind: 'free', reason: 'Birthday', by: 'Meera' } }), line('TN01', 2, { status: 'void', voidBy: 'Dev' }), line('TN01', 1, { status: 'void', voidBy: 'Asha', sentAt: null })]);
  await M.Order.updateOne({ _id: known._id }, { $push: { refunds: { mode: 'cash', amount: 700, reason: 'Cold', at, by: 'Dev' } } });
  await M.AuditLog.create({ outletId: main._id, by: 'Dev', action: 'Bill reopened', detail: known.invoiceNo, createdAt: at });
  const { staff, events } = await ok('manager', 'GET', '/insights/activity?from=2025-10-04&to=2025-10-04&limit=20');
  assert.deepEqual(staff.map((s) => s.name), ['Dev', 'Meera', 'Not recorded']);
  assert.deepEqual(staff[0], { name: 'Dev', orders: 0, discounts: 1, discountValue: 18000, removed: 1, removedValue: 54000, refunds: 1, refundsValue: 700, reopened: 1, reprints: 0, free: 0, freeValue: 0 });
  assert.equal(staff[1].discountValue, 7000);
  assert.equal(events.length, 6);
});

test('CSV cells cannot run as formulas', () => {
  const text = { type: 'text' };
  for (const bad of ['=1+1', '+91 98', '-2', '@SUM(A1)', ' =1+1', '\t=1', '\r=1', '\n=1']) assert.ok(csvCell(text, bad).startsWith('"\''), JSON.stringify(bad));
  assert.equal(csvCell(text, 'Say "hi", ok'), '"Say ""hi"", ok"');
  assert.equal(csvCell({ type: 'money' }, -1250), '-12.50');
  assert.equal(csvText({ columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [{ a: '=X' }] }), '"A"\r\n"\'=X"');
});
