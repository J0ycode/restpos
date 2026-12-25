import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { init, model } from '../src/db.js';
import { startTestDb } from './db.js';

const PASSWORD = 'test-password-123';
const HEAD = 'Code,Name,Category,Price,Sizes,Food type,Tax rate,Kitchen station,Description';
let db, server, base, M, S, lib, main, second;
const jars = {};

const headers = (role, outlet, type = 'application/json') => ({ 'Content-Type': type, cookie: jars[role] || '', 'x-outlet': String(outlet || '') });
async function call(role, method, path, body, { outlet = main?._id } = {}) {
  const res = await fetch(base + path, { method, headers: headers(role, outlet), body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const csv = async (role, path, text, outlet = main._id) => {
  const res = await fetch(base + path, { method: 'POST', headers: headers(role, outlet, 'text/csv'), body: text });
  return { status: res.status, body: await res.json() };
};
const download = async (role, path) => {
  const res = await fetch(base + path, { headers: headers(role, main._id) });
  return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer()), type: res.headers.get('content-disposition') };
};
const idOf = async (role) => String((await M.User.findOne({ loginId: role }))._id);
const day = (n) => lib.istDate(new Date(Date.now() + n * 86400000));
const at = (s) => new Date(`${s}+05:30`);

before(async () => {
  db = await startTestDb();
  process.env.JWT_SECRET = 'x'.repeat(40);
  M = await import('../src/models.js');
  S = await import('../src/modules/setup.js');
  lib = await import('../src/lib.js');
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  // Every module has its own tables, and all of them are loaded now.
  await init();
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  second = await M.Outlet.findOne({ code: 'JN' });
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) {
    const r = await call(role, 'POST', '/login', { loginId: role, password: PASSWORD });
    assert.equal(r.status, 200);
    jars[role] = r.cookie.split(';')[0];
  }
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await db?.stop();
});

test('CSV parser: quotes, line breaks, line numbers, bad quoting', () => {
  const { records, errors } = S.parseCsv('\uFEFFa,"b, ""c""",d\r\n"two\nlines",x,\r\n\r\nlast,,');
  assert.deepEqual(errors, []);
  assert.deepEqual(records, [{ line: 1, cells: ['a', 'b, "c"', 'd'] }, { line: 2, cells: ['two\nlines', 'x', ''] }, { line: 5, cells: ['last', '', ''] }]);
  assert.deepEqual(S.parseCsv('a\nb,"open\nc').errors.map((e) => e.line), [2]);
  assert.deepEqual(S.parseCsv('a\n"b"c,d').errors.map((e) => e.line), [2]);
});

test('menu import lists every error by line and writes nothing', async () => {
  const count = await M.Item.countDocuments();
  const text = [HEAD, 'NW01,Good dish,Brand new,120,,veg,5,Kitchen,', 'NW02,,Mains,abc,,fish,7,Moon,', 'NW01,Again,Mains,10,,veg,5,,', 'NW03,No price,Mains,,,veg,5,,'].join('\n');
  const p = await csv('manager', '/menu/import/preview', text);
  assert.equal(p.status, 200);
  assert.deepEqual(p.body.errors.map((e) => [e.line, e.column]), [[3, 'Name'], [3, 'Price'], [3, 'Food type'], [3, 'Tax rate'], [3, 'Kitchen station'], [4, 'Code'], [5, 'Price']]);
  assert.equal((await csv('manager', '/menu/import', text)).status, 400);
  assert.equal(await M.Item.countDocuments(), count);
  assert.equal(await M.Category.countDocuments({ name: 'Brand new' }), 0);
  assert.equal((await csv('cashier', '/menu/import', text)).status, 403);
  assert.equal((await csv('manager', '/menu/import', text, second._id)).status, 403);
  assert.match((await csv('manager', '/menu/import/preview', 'Code,Nmae\nA,B')).body.errors[0].message, /not a known column/);
});

test('menu import updates by code, creates categories, keeps recipes', async () => {
  const text = [HEAD, 'BR02,Butter naan,breads,"₹1,065.50",,veg,5,Tandoor,"Soft, ""buttery"""', 'NW01,New soup,Soups,120,Cup:120|Bowl:200.50,veg,5%,Kitchen,', 'NW02,New stew,soups,90,,egg,,,'].join('\r\n');
  const p = (await csv('manager', '/menu/import/preview', text)).body;
  assert.deepEqual([p.errors, p.create, p.update, p.newCategories], [[], 2, 1, ['Soups']]);
  assert.deepEqual((await csv('manager', '/menu/import', text)).body, { created: 2, updated: 1, categories: 1 });
  const naan = await M.Item.findOne({ outletId: main._id, code: 'BR02' });
  assert.equal(naan.price, 106550);
  assert.equal(naan.description, 'Soft, "buttery"');
  assert.equal(naan.recipe.length, 2);
  const soup = await M.Item.findOne({ outletId: main._id, code: 'NW01' }).lean();
  assert.deepEqual(soup.variants, [{ name: 'Cup', price: 12000 }, { name: 'Bowl', price: 20050 }]);
  assert.ok(await M.AuditLog.exists({ outletId: main._id, action: 'Menu imported' }));
});

test('menu export blocks formulas and comes back unchanged', async () => {
  const cat = await M.Category.findOne({ outletId: main._id, name: 'Mains' });
  await ok('manager', 'POST', '/items', { name: '=HYPERLINK("http://x","y")', code: '-F1', categoryId: String(cat._id), price: 100, taxRate: 5, description: "'=quoted\n@two", variants: [{ name: 'A|B\\C: big', price: 150 }], station: 'Kitchen' });
  const read = () => M.Item.find({ outletId: main._id }, '-updatedAt').sort({ code: 1 }).lean();
  const plain = (list) => list.map((i) => ({ ...i, hsn: i.hsn || '', station: i.station || '', description: i.description || '' })).map((i) => JSON.stringify(Object.entries(i).sort(([a], [b]) => a.localeCompare(b))));
  const was = plain(await read());
  const { text, type } = await download('manager', '/menu/export');
  assert.match(type, /attachment/);
  for (const { cells } of S.parseCsv(text).records) for (const c of cells) assert.doesNotMatch(c, /^\s*[=+\-@]/);
  const p = (await csv('manager', '/menu/import/preview', text)).body;
  assert.deepEqual([p.errors, p.create, p.newCategories], [[], 0, []]);
  assert.equal((await csv('manager', '/menu/import', text)).status, 200);
  assert.deepEqual(plain(await read()), was);
  assert.deepEqual((await csv('manager', '/menu/import/preview', (await download('manager', '/menu/template')).text)).body.errors, []);
});

test('bulk prices: preview, rounding, stale and repeated saves', async () => {
  const cat = await M.Category.findOne({ outletId: main._id, name: 'Tandoor' });
  const price = async (code) => (await M.Item.findOne({ outletId: main._id, code })).price;
  const body = { categoryId: String(cat._id), kind: 'percent', change: 7.5, round: 500 };
  const p = await ok('manager', 'POST', '/menu/prices/preview', body);
  assert.equal(p.rows.find((x) => x.code === 'TN01').after.price, 29000);
  assert.deepEqual(p.rows.find((x) => x.code === 'TN02').after.variants.map((v) => v.price), [28000, 49500]);
  assert.equal(await price('TN01'), 27000);
  await ok('manager', 'POST', '/menu/prices', { ...body, check: p.check });
  assert.equal(await price('TN01'), 29000);
  assert.equal((await call('manager', 'POST', '/menu/prices', { ...body, check: p.check })).status, 409);
  assert.equal(await price('BR01'), 3000);
  assert.equal((await call('manager', 'POST', '/menu/prices/preview', { kind: 'flat', change: -3000 })).status, 400);
  assert.equal((await call('cashier', 'POST', '/menu/prices/preview', body)).status, 403);
  const ids = (await M.Item.find({ outletId: main._id, categoryId: cat._id })).map((i) => String(i._id));
  assert.equal((await ok('manager', 'POST', '/menu/availability', { itemIds: ids, available: false })).count, 3);
  assert.equal(await M.Item.countDocuments({ _id: { $in: ids }, available: true }), 0);
});

test('menu schedules follow IST, including past midnight', async () => {
  const breakfast = { days: [1], from: '07:00', to: '11:00' };
  assert.equal(S.inWindow(breakfast, at('2026-12-21T07:00:00')), true);
  assert.equal(S.inWindow(breakfast, at('2026-12-21T11:00:00')), false);
  assert.equal(S.inWindow(breakfast, at('2026-12-22T08:00:00')), false);
  const late = { days: [6], from: '22:00', to: '02:00' };
  assert.equal(S.inWindow(late, at('2026-12-20T01:59:00')), true);
  assert.equal(S.inWindow(late, at('2026-12-19T01:00:00')), false);

  const cats = await M.Category.find({ outletId: main._id });
  const drinks = String(cats.find((c) => c.name === 'Drinks')._id);
  const body = { name: 'Never now', categoryIds: [drinks], days: [(new Date(Date.now() + 330 * 60000).getUTCDay() + 3) % 7], from: '07:00', to: '11:00' };
  const made = await ok('manager', 'POST', '/menu-schedules', body);
  let now = await ok('captain', 'GET', '/menu-schedules/open');
  assert.deepEqual(now.closed, [drinks]);
  assert.ok(!now.open.includes(drinks) && now.open.length === cats.length - 1);
  const table = await M.Table.findOne({ outletId: main._id });
  const guest = `/public/table/${table.token}`;
  const drink = await M.Item.findOne({ outletId: main._id, categoryId: drinks, online: true, available: true, 'variants.0': { $exists: false }, 'addonGroupIds.0': { $exists: false } });
  const choice = { lines: [{ itemId: String(drink._id), qty: 1 }] };
  const shown = async () => (await ok('guest', 'GET', guest)).items.some((i) => i._id === String(drink._id));
  assert.equal(await shown(), false);
  const refused = await call('guest', 'POST', `${guest}/orders`, choice);
  assert.deepEqual([refused.status, /not being served/.test(refused.body.error)], [409, true]);
  await ok('manager', 'PATCH', `/menu-schedules/${made._id}`, { active: false });
  assert.equal(await shown(), true);
  now = await ok('kitchen', 'GET', '/menu-schedules/open');
  assert.deepEqual(now.closed, []);
  assert.equal((await call('manager', 'POST', '/menu-schedules', { ...body, to: '07:00' })).status, 400);
  assert.equal((await call('manager', 'POST', '/menu-schedules', { ...body, categoryIds: [String(second._id)] })).status, 400);
  assert.equal((await call('cashier', 'POST', '/menu-schedules', body)).status, 403);
});

test('setup checklist reads real data', async () => {
  const there = { outlet: second._id };
  let c = await ok('owner', 'GET', '/setup/checklist', null, there);
  assert.deepEqual([c.steps.filter((s) => s.done).length, c.left], [0, 6]);
  await ok('owner', 'POST', '/setup/checklist/skip', { key: 'tables', skipped: true }, there);
  await ok('owner', 'POST', '/setup/printer-checked', {}, there);
  c = await ok('owner', 'GET', '/setup/checklist', null, there);
  assert.equal(c.left, 4);
  c = await ok('manager', 'GET', '/setup/checklist');
  assert.deepEqual(c.steps.filter((s) => s.done).map((s) => s.key).filter((k) => k !== 'tax'), ['tables', 'menu', 'staff', 'upi']);
  assert.equal((await call('cashier', 'GET', '/setup/checklist')).status, 403);
});

test('shifts: marks, copy, own view', async () => {
  const shift = { date: '2026-12-01', from: '18:00', to: '02:00' };
  let m = S.shiftMarks(shift, { inAt: at('2026-12-01T18:25:00'), outAt: at('2026-12-02T01:30:00') });
  assert.deepEqual([m.late, m.early, m.leftEarly], [25, 0, 30]);
  m = S.shiftMarks(shift, { inAt: at('2026-12-01T17:30:00'), outAt: at('2026-12-02T01:55:00') });
  assert.deepEqual([m.late, m.early, m.leftEarly], [0, 30, 0]);
  assert.equal(S.shiftMarks(shift, null, false, at('2026-12-01T18:05:00')).state, 'planned');
  assert.equal(S.shiftMarks(shift, null, false, at('2026-12-01T18:30:00')).state, 'notin');
  assert.equal(S.shiftMarks(shift, null, false, at('2026-12-02T03:00:00')).state, 'missed');

  const [cashier, captain] = [await idOf('cashier'), await idOf('captain')];
  for (const userId of [cashier, captain]) await ok('manager', 'PUT', '/roster', { userId, date: '2026-11-30', from: '10:00', to: '18:00' });
  await ok('manager', 'PUT', '/roster', { userId: cashier, date: '2026-12-07', from: '12:00', to: '20:00' });
  assert.equal((await ok('manager', 'POST', '/roster/copy', { from: '2026-12-07' })).count, 1);
  const mine = await ok('cashier', 'GET', '/my/shifts?from=2026-12-07');
  assert.deepEqual(mine.shifts.map((s) => [s.userId, s.from]), [[cashier, '12:00']]);
  assert.equal((await ok('manager', 'GET', '/roster?from=2026-12-07')).shifts.length, 2);
  assert.equal((await call('captain', 'GET', '/roster?from=2026-12-07')).status, 403);
  assert.equal((await call('manager', 'PUT', '/roster', { userId: String(second._id), date: '2026-12-07', from: '10:00', to: '18:00' })).status, 404);
});

test('clocking out after midnight closes last night, not a new day', async () => {
  const mine = { outletId: main._id, userId: await idOf('kitchen') };
  await M.Attendance.deleteMany(mine);
  const inAt = new Date(Date.now() - 6 * 3600000);
  await M.Attendance.create({ ...mine, date: day(-1), inAt, status: 'present' });
  assert.equal((await ok('kitchen', 'GET', '/clock')).date, day(-1));
  const out = await ok('kitchen', 'POST', '/clock');
  assert.deepEqual([out.date, Boolean(out.outAt)], [day(-1), true]);
  assert.equal(await M.Attendance.countDocuments(mine), 1);
  assert.equal((await ok('kitchen', 'POST', '/clock')).date, day(0));
  await M.Attendance.deleteMany(mine);
  await M.Attendance.create({ ...mine, date: day(-1), inAt: new Date(Date.now() - 20 * 3600000), status: 'present' });
  assert.equal((await ok('kitchen', 'POST', '/clock')).date, day(0));
  await M.Attendance.deleteMany(mine);
});

test('leave: ask, approve, fill attendance, take back', async () => {
  const captain = await idOf('captain');
  const mark = async (n) => (await M.Attendance.findOne({ outletId: main._id, userId: captain, date: day(n) }))?.status;
  const marks = () => Promise.all([-2, -1, 0, 1].map(mark));
  const old = { outletId: main._id, userId: captain };
  await M.Attendance.create([{ ...old, date: day(-2), status: 'absent' }, { ...old, date: day(-1), status: 'present', inAt: new Date() }, { ...old, date: day(0), status: 'off' }]);
  const l = await ok('captain', 'POST', '/my/leave', { from: day(-2), to: day(1), reason: 'Family wedding' });
  assert.equal((await call('captain', 'POST', '/my/leave', { from: day(1), to: day(2), reason: 'Again' })).status, 409);
  assert.equal((await call('captain', 'POST', `/leave/${l._id}/decide`, { decision: 'paid' })).status, 403);
  await ok('manager', 'POST', `/leave/${l._id}/decide`, { decision: 'paid' });
  assert.deepEqual(await marks(), ['leave', 'present', 'off', 'leave']);
  assert.equal((await call('manager', 'POST', `/leave/${l._id}/decide`, { decision: 'declined' })).status, 409);
  assert.equal((await call('manager', 'PUT', '/roster', { userId: captain, date: day(1), from: '10:00', to: '18:00' })).status, 409);
  assert.equal((await call('captain', 'POST', `/my/leave/${l._id}/cancel`)).status, 409);
  await ok('manager', 'POST', `/leave/${l._id}/withdraw`);
  assert.deepEqual(await marks(), ['absent', 'present', 'off', undefined]);

  const own = await ok('manager', 'POST', '/my/leave', { from: day(5), to: day(5), reason: 'Rest' });
  assert.equal((await call('manager', 'POST', `/leave/${own._id}/decide`, { decision: 'paid' })).status, 403);
  await ok('owner', 'POST', `/leave/${own._id}/decide`, { decision: 'unpaid' });
  assert.equal((await M.Attendance.findOne({ userId: await idOf('manager'), date: day(5) })).status, 'absent');
  assert.equal((await ok('kitchen', 'GET', '/my/leave')).length, 0);
  assert.equal((await call('manager', 'GET', '/leave', null, { outlet: second._id })).status, 403);
});

test('materials and suppliers in use cannot be deleted', async () => {
  const [Prep, PurchaseOrder] = [model('Prep'), model('PurchaseOrder')];
  const outletId = main._id;
  const [output, input, ordered] = await M.Material.create(['Test gravy', 'Test spice', 'Test oil'].map((name) => ({ outletId, name, unit: 'kg' })));
  const supplier = await M.Supplier.create({ outletId, name: 'Test supplier' });
  const refused = async (path, message) => {
    const r = await call('manager', 'DELETE', path);
    assert.equal(r.status, 409);
    assert.match(r.body.error, message);
  };
  const prep = await Prep.create({ outletId, materialId: output._id, yieldQty: 1, inputs: [{ materialId: input._id, qty: 1 }] });
  await refused(`/materials/${output._id}`, /prep recipe/);
  await refused(`/materials/${input._id}`, /prep recipe/);
  const po = await PurchaseOrder.create({ outletId, number: 9001, supplierId: supplier._id, lines: [{ materialId: ordered._id, name: 'Test oil', unit: 'kg', qty: 1, rate: 100 }] });
  for (const status of ['draft', 'sent', 'part']) {
    await PurchaseOrder.updateOne({ _id: po._id }, { status });
    await refused(`/materials/${ordered._id}`, /open purchase order/);
    await refused(`/suppliers/${supplier._id}`, /open purchase order/);
  }
  await PurchaseOrder.updateOne({ _id: po._id }, { status: 'received' });
  await prep.deleteOne();
  for (const m of [output, input, ordered]) await ok('manager', 'DELETE', `/materials/${m._id}`);
  await ok('manager', 'DELETE', `/suppliers/${supplier._id}`);
});

test('payslips show only to the person they belong to', async () => {
  await M.Payslip.create({ outletId: main._id, userId: await idOf('kitchen'), name: 'Tenzin Lama', month: '2026-11', salary: 100, days: 30, payable: 100, net: 100, paidAt: new Date() });
  assert.equal((await ok('kitchen', 'GET', '/my/payslips')).length, 1);
  assert.equal((await ok('cashier', 'GET', '/my/payslips')).length, 0);
});

test('backup: owner only, this outlet only, no credentials, audited', async () => {
  assert.equal((await call('manager', 'GET', '/backup')).status, 403);
  await ok('owner', 'POST', `/outlets/${main._id}/secret`);
  const { integrationSecret } = await M.Outlet.findById(main._id).select('+integrationSecret');
  const { passwordHash } = await M.User.findOne().select('+passwordHash');
  const table = await M.Table.findOne({ outletId: main._id });
  await M.Customer.create({ outletId: second._id, name: 'Other outlet guest', phone: '9811111111' });
  const { text, type } = await download('owner', '/backup');
  const data = JSON.parse(text);
  assert.match(type, /backup-neem-indiranagar/);
  assert.equal(data.complete, true);
  assert.equal(data.records.Item.length, await M.Item.countDocuments({ outletId: main._id }));
  assert.ok(data.records.Shift.length && data.staff.length === 5);
  for (const s of [integrationSecret, passwordHash, table.token, 'passwordHash', 'integrationSecret', 'Other outlet guest']) assert.ok(!text.includes(s), `backup contains ${s}`);
  assert.deepEqual(S.withoutSecrets({ a: [{ apiKey: 1, key_secret: 2, ok: 3 }], pincode: 4, accessToken: 5 }), { a: [{ ok: 3 }], pincode: 4 });
  assert.ok(await M.AuditLog.exists({ outletId: main._id, action: 'Backup downloaded' }));
});
test('the sign-in page lists staff only when the site turns it on', async () => {
  const { config } = await import('../src/config.js');
  config.loginList = false;
  assert.deepEqual(await ok('nobody', 'GET', '/public/logins'), []);
  config.loginList = true;
  try {
    const gone = await M.User.create({ name: 'Left Already', loginId: 'left', role: 'cashier', outletIds: [main._id], passwordHash: 'x', active: false });
    const list = await ok('nobody', 'GET', '/public/logins');
    assert.deepEqual(list.find((p) => p.loginId === 'owner'), { name: 'Asha Rao', loginId: 'owner', role: 'owner' });
    assert.ok(!list.some((p) => p.loginId === gone.loginId));
  } finally {
    config.loginList = false;
  }
});
test('a live site makes short passwords change unless it allows them', async () => {
  const { config } = await import('../src/config.js');
  await M.User.create({ name: 'Short Password', loginId: 'short', role: 'cashier', outletIds: [main._id], passwordHash: await lib.hashPassword('1234') });
  const mustChange = async () => (await ok('nobody', 'POST', '/login', { loginId: 'short', password: '1234' })).mustChange;
  Object.assign(config, { production: true, shortPasswords: false });
  try {
    assert.equal(await mustChange(), true);
    config.shortPasswords = true;
    assert.equal(await mustChange(), false);
  } finally {
    Object.assign(config, { production: false, shortPasswords: false });
  }
});
