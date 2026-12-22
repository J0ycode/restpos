import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
const SECRET = 's'.repeat(32);
const DAY = 86400000;
let rs, server, hook, base, M, G, lib, main, second, items, tables;
const jars = {};
const received = [];
let hookStatus = 200;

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
const item = (code) => String(items.find((i) => i.code === code)._id);
const lines = [{ itemId: null, qty: 1 }];
const customer = (more) => M.Customer.create({ outletId: main._id, ...more });
const paid = (c, total, paidAt, more = {}) => M.Order.create({
  outletId: main._id, trackToken: lib.token(), number: 900, type: 'pickup', customerId: c._id, status: 'paid', stage: 'delivered', totals: { total }, paidAt, ...more,
});

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URL = rs.getUri('test');
  process.env.JWT_SECRET = 'x'.repeat(40);
  for (const k of ['CAMPAIGN_WEBHOOK_URL', 'CAMPAIGN_WEBHOOK_SECRET', 'PUBLIC_URL']) delete process.env[k];
  await mongoose.connect(process.env.MONGO_URL);
  M = await import('../src/models.js');
  lib = await import('../src/lib.js');
  G = await import('../src/modules/guests.js');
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
  lines[0].itemId = item('BR02');
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) {
    const r = await call(role, 'POST', '/login', { email: `${role}@demo.test`, password: PASSWORD });
    jars[role] = r.cookie.split(';')[0];
  }
  hook = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    received.push({ raw, signature: req.headers['x-signature'] });
    res.writeHead(hookStatus).end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => hook.once('listening', r));
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  hook?.closeAllConnections();
  hook?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('roles and outlet walls', async () => {
  assert.equal((await call('x', 'GET', '/guests/records')).status, 401);
  assert.equal((await call('kitchen', 'GET', '/guests/records')).status, 403);
  assert.equal((await call('cashier', 'GET', '/campaigns')).status, 403);
  assert.equal((await call('cashier', 'POST', '/guests/screen-token')).status, 403);
  const foreign = await M.Customer.create({ outletId: second._id, name: 'Other', phone: '9811111111' });
  assert.equal((await call('manager', 'POST', `/customers/${foreign._id}/consent`, { optIn: true })).status, 404);
  const campaign = await G.Campaign.create({ outletId: second._id, provider: 'chat', message: 'x' });
  assert.equal((await call('manager', 'GET', `/campaigns/${campaign._id}`)).status, 404);
});

test('table calls reach staff and are limited for each table', async () => {
  const t = tables.find((x) => x.name === 'T3');
  const stop = new AbortController();
  const events = await fetch(`${base}/events?outlet=${main._id}`, { headers: { cookie: jars.captain }, signal: stop.signal });
  const reader = events.body.getReader();
  await ok('x', 'POST', `/public/table/${t.token}/call`, { kind: 'bill' });
  let seen = '';
  while (!seen.includes('"call"')) seen += new TextDecoder().decode((await reader.read()).value);
  stop.abort();
  assert.match(seen, /T3 asks for the bill/);
  assert.equal((await call('x', 'POST', `/public/table/${t.token}/call`, { kind: 'other' })).status, 400);
  assert.equal((await call('x', 'POST', `/public/table/${lib.token()}/call`, { kind: 'staff' })).status, 404);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call('x', 'POST', `/public/table/${t.token}/call`, { kind: 'staff' })).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 429, 429]);
});

test('order page: UPI details appear only once the bill is printed', async () => {
  const t = tables.find((x) => x.name === 'T4');
  const { track } = await ok('x', 'POST', `/public/table/${t.token}/orders`, { lines, customer: { phone: '98222 22222', name: 'Asha' }, marketing: true });
  const url = `/public/track/${track}`;
  assert.equal((await ok('x', 'GET', url)).pay, null);
  await ok('x', 'POST', `${url}/call`, { kind: 'staff' });
  const o = await M.Order.findOne({ $or: [{ trackToken: track }, { 'guestLinks.token': track }] });
  await ok('cashier', 'POST', `/orders/${o._id}/accept`);
  await ok('cashier', 'POST', `/orders/${o._id}/bill`);
  const shown = await ok('x', 'GET', url);
  assert.equal(shown.pay.upiId, 'demo@example');
  assert.equal(shown.pay.amount, shown.totals.total);
  assert.ok(!JSON.stringify(shown).includes('98222') && !JSON.stringify(shown).includes('Asha'));
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: shown.totals.total }] });
  assert.equal((await ok('x', 'GET', url)).pay, null);
  assert.equal((await call('x', 'POST', `${url}/call`, { kind: 'staff' })).status, 409);
  assert.equal((await G.Consent.findOne({ outletId: main._id, phoneKey: '9822222222' })).optIn, true);
});

test('order screen: numbers only, and a replaced link stops working', async () => {
  const o = await ok('cashier', 'POST', '/orders', { type: 'pickup', clientId: crypto.randomUUID(), lines, customer: { name: 'Secret Name', phone: '9833333333' } });
  await ok('cashier', 'POST', '/orders', { type: 'pickup', clientId: crypto.randomUUID(), lines, fire: false });
  const { screenToken } = await ok('manager', 'GET', '/guests/settings');
  let s = await ok('x', 'GET', `/public/screen/${screenToken}`);
  assert.deepEqual(Object.keys(s).sort(), ['outlet', 'preparing', 'ready']);
  assert.deepEqual([s.preparing, s.ready], [[o.number], []]);
  await ok('cashier', 'POST', `/orders/${o._id}/stage`, { stage: 'ready' });
  s = await ok('x', 'GET', `/public/screen/${screenToken}`);
  assert.deepEqual([s.preparing, s.ready], [[], [o.number]]);
  await ok('cashier', 'POST', `/orders/${o._id}/stage`, { stage: 'delivered' });
  assert.deepEqual((await ok('x', 'GET', `/public/screen/${screenToken}`)).ready, []);
  const next = await ok('manager', 'POST', '/guests/screen-token');
  assert.notEqual(next.screenToken, screenToken);
  assert.equal((await call('x', 'GET', `/public/screen/${screenToken}`)).status, 404);
  await ok('x', 'GET', `/public/screen/${next.screenToken}`);
});

test('tiers use the last 12 months, less refunds', async () => {
  const gold = await customer({ name: 'Gold', phone: '9840000001' });
  const old = await customer({ name: 'Old', phone: '9840000002', spent: 9000000 });
  const back = await customer({ name: 'Back', phone: '9840000003' });
  await paid(gold, 1500000, new Date());
  await paid(gold, 500000, new Date(Date.now() - 200 * DAY));
  await paid(old, 9000000, new Date(Date.now() - 400 * DAY));
  await paid(back, 600000, new Date(), { refunds: [{ amount: 200000, mode: 'cash' }] });
  const rows = await ok('captain', 'GET', '/guests/records');
  const of = (c) => rows.find((x) => x.customerId === String(c._id));
  assert.deepEqual([of(gold).tier, of(gold).spend], ['Gold', 2000000]);
  assert.deepEqual([of(old).tier, of(old).spend], ['', 0]);
  assert.deepEqual([of(back).tier, of(back).spend], ['', 400000]);
  assert.equal((await call('manager', 'PATCH', '/guests/settings', { tiers: [{ name: 'A', minSpend: 100 }, { name: 'a', minSpend: 200 }] })).status, 400);
  await ok('manager', 'PATCH', '/guests/settings', { tiers: [{ name: 'Star', minSpend: 400000 }] });
  assert.equal((await ok('captain', 'GET', '/guests/records')).find((x) => x.customerId === String(back._id)).tier, 'Star');
});

test('campaigns include only customers who agreed, and opting out sticks', async () => {
  const yes = await customer({ name: 'Yes {code}', phone: '9850000001', visits: 6 });
  await customer({ name: 'Never asked', phone: '9850000002', visits: 6 });
  const no = await customer({ name: 'No', phone: '9850000003', visits: 6 });
  await customer({ name: 'Same as yes', phone: '+919850000001', visits: 6 });
  await ok('cashier', 'POST', `/customers/${yes._id}/consent`, { optIn: true });
  await ok('cashier', 'POST', `/customers/${no._id}/consent`, { optIn: false });
  const body = { segment: 'regular', message: 'Hello {name}, use {code} at {outlet}', code: 'welcome10' };
  const p = await ok('manager', 'POST', '/campaigns/preview', body);
  assert.deepEqual([p.matched, p.included], [4, 1]);
  assert.match(p.samples[0].text, /^Hello (Yes \{code\}|Same as yes), use WELCOME10 at Neem/);
  for (const bad of [{ code: 'NOPE' }, { message: 'Hi {phone}' }, { message: 'No code here' }, { code: '' }]) {
    assert.equal((await call('manager', 'POST', '/campaigns/preview', { ...body, ...bad })).status, 400);
  }
  assert.equal((await call('manager', 'POST', '/campaigns', { ...body, provider: 'webhook' })).status, 409);
  assert.equal((await call('manager', 'POST', '/campaigns', { ...body, provider: 'constructor' })).status, 400);

  const c = await ok('manager', 'POST', '/campaigns', { ...body, provider: 'chat' });
  const { messages } = await ok('manager', 'GET', `/campaigns/${c._id}`);
  assert.equal(messages.length, 1);
  const open = `/campaigns/${c._id}/messages/${messages[0]._id}/open`;
  const link = await ok('manager', 'POST', open);
  assert.equal((await ok('manager', 'GET', '/campaigns')).find((x) => x._id === c._id).done, 1);

  const stop = `/public${link.stopPath.replace('/guest', '')}`;
  assert.equal((await ok('x', 'GET', stop)).stopped, false);
  await ok('x', 'POST', stop);
  assert.equal((await ok('x', 'GET', stop)).stopped, true);
  assert.equal((await call('manager', 'POST', open)).status, 409);
  assert.equal((await ok('manager', 'GET', `/campaigns/${c._id}`)).messages[0].allowed, false);
  await G.allowOffers(main._id, '09850000001', 'Table order page');
  assert.equal((await ok('manager', 'POST', '/campaigns/preview', body)).included, 0);
});

test('away, birthday and tier groups', async () => {
  const month = lib.istDate().slice(5, 7);
  const a = await customer({ name: 'Away', phone: '9860000001', lastVisit: new Date(Date.now() - 31 * DAY) });
  const b = await customer({ name: 'Bday', phone: '9860000002', birthday: `1990-${month}-10`, lastVisit: new Date() });
  const t = await M.Customer.findOne({ phone: '9840000001' });
  for (const c of [a, b, t]) await ok('manager', 'POST', `/customers/${c._id}/consent`, { optIn: true });
  const names = async (more) => (await ok('manager', 'POST', '/campaigns/preview', { message: 'Hi {name}', ...more })).samples.map((s) => s.name);
  assert.deepEqual(await names({ segment: 'away' }), ['Away']);
  assert.deepEqual(await names({ segment: 'birthday' }), ['Bday']);
  assert.deepEqual(await names({ segment: 'tier', tier: 'Star' }), ['Gold']);
});

test('sending service: signed, retried on request, never to someone who opted out', async () => {
  const body = { segment: 'away', message: 'Hi {name}', provider: 'webhook' };
  Object.assign(process.env, { CAMPAIGN_WEBHOOK_SECRET: SECRET, PUBLIC_URL: 'https://pos.example.test', CAMPAIGN_WEBHOOK_URL: 'http://10.0.0.1/x' });
  assert.equal((await call('manager', 'POST', '/campaigns', body)).status, 409);
  process.env.CAMPAIGN_WEBHOOK_URL = `http://127.0.0.1:${hook.address().port}/send`;
  const c = await ok('manager', 'POST', '/campaigns', body);
  hookStatus = 500;
  assert.deepEqual(await ok('manager', 'POST', `/campaigns/${c._id}/send`), { left: 0, failed: 1 });
  hookStatus = 200;
  await ok('manager', 'POST', `/campaigns/${c._id}/send`);
  assert.equal(received.length, 1);
  assert.deepEqual(await ok('manager', 'POST', `/campaigns/${c._id}/send`, { retry: true }), { left: 0, failed: 0 });
  assert.equal(received.length, 2);
  const [first, again] = received;
  assert.ok(lib.validSignature(SECRET, again.raw, again.signature));
  const sent = JSON.parse(again.raw);
  assert.equal(sent.id, JSON.parse(first.raw).id);
  assert.equal(sent.to, '9860000001');
  assert.match(sent.text, /^Hi Away\n\nStop offers: https:\/\/pos\.example\.test\/guest\/stop\/[\w-]{24}$/);

  const later = await ok('manager', 'POST', '/campaigns', body);
  await ok('cashier', 'POST', `/customers/${(await M.Customer.findOne({ phone: '9860000001' }))._id}/consent`, { optIn: false });
  await ok('manager', 'POST', `/campaigns/${later._id}/send`);
  assert.equal(received.length, 2);
  assert.equal((await G.CampaignMessage.findOne({ campaignId: later._id })).status, 'skipped');
});

test('waitlist: place in the queue through a private link', async () => {
  const url = `/public/waitlist/${main.slug}`;
  const join = (name, phone) => ({ name, phone, covers: 2 });
  assert.equal((await call('x', 'POST', `${url}/join`, join('A', '9870000001'))).status, 409);
  await ok('manager', 'PATCH', '/guests/settings', { waitlistOpen: true });
  const a = await ok('x', 'POST', `${url}/join`, join('Anu', '9870000001'));
  const b = await ok('x', 'POST', `${url}/join`, join('Bala', '9870000002'));
  assert.equal((await ok('x', 'GET', url)).waiting, 2);
  const seen = await ok('x', 'GET', `/public/place/${b.place}`);
  assert.equal(seen.position, 2);
  assert.ok(!/Anu|Bala|98700/.test(JSON.stringify(seen)));
  const row = (await ok('captain', 'GET', '/reservations')).find((x) => x.name === 'Anu');
  await ok('captain', 'PATCH', `/reservations/${row._id}`, { status: 'seated' });
  assert.equal((await ok('x', 'GET', `/public/place/${a.place}`)).status, 'seated');
  assert.equal((await ok('x', 'GET', `/public/place/${b.place}`)).position, 1);
  await ok('x', 'POST', `/public/place/${b.place}/leave`);
  assert.equal((await ok('x', 'GET', `/public/place/${b.place}`)).status, 'closed');
  assert.equal((await call('x', 'POST', `/public/place/${b.place}/leave`)).status, 409);
  assert.equal((await call('x', 'GET', `/public/place/${lib.token()}`)).status, 404);
});
