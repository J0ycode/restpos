import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { connect, disconnect, init, models, sql } from '../src/db.js';
import { startTestDb } from './db.js';

const PASSWORD = 'test-password-123';
const SECRET = 'webhook-secret';
let db, server, fake, base, M, main, dir, pay, P;
const jars = {};
const items = {};
const links = new Map();
const refunds = new Map();
const sent = [];
const rejected = { cancel: false, whatsapp: false, down: false };

async function call(role, method, url, body, headers = {}) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', cookie: jars[role] || '', 'x-outlet': String(main?._id || ''), ...headers }, body: typeof body === 'string' ? body : body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} gave ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return assert.fail(`Never happened: ${what}`);
};
const line = (code, qty = 1) => ({ itemId: String(items[code]._id), qty });
const sell = (lines = [line('MN03')], more = {}) => ok('cashier', 'POST', '/orders', { type: 'pickup', clientId: randomUUID(), lines, ...more });
const billed = async (...a) => ok('cashier', 'POST', `/orders/${(await sell(...a))._id}/bill`);
const linkOf = (o) => pay.PayLink.findOne({ orderId: o._id }).sort({ createdAt: -1 });
const order = (o) => M.Order.findById(o._id);
function hook(link, more = {}, secret = SECRET) {
  const raw = JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: link.linkId, status: 'paid', amount_paid: link.amount, ...more } }, payment: { entity: { id: `pay_${link.linkId}`, method: 'upi', status: 'captured' } } } });
  return call('nobody', 'POST', '/webhooks/razorpay', raw, { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex') });
}

// Stands in for Razorpay and WhatsApp, answering in the shapes their documentation shows.
function standIn(req, res) {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (rejected.down) return req.socket.destroy();
    if (req.url.endsWith('/messages')) {
      if (rejected.whatsapp) return send(400, { error: { message: 'Bad', error_data: { details: 'Template does not exist' } } });
      sent.push({ auth: req.headers.authorization, url: req.url, ...body });
      return send(200, { messages: [{ id: `wamid.${sent.length}` }] });
    }
    assert.equal(req.headers.authorization, `Basic ${Buffer.from('rzp_test_x:shh').toString('base64')}`);
    const [, id, action] = /^\/v1\/payment_links\/([^/]*)\/?(\w*)$/.exec(req.url) || [];
    if (req.method === 'POST' && id === '') {
      const l = { id: `plink_${links.size + 1}`, short_url: `https://rzp.io/i/${links.size + 1}`, status: 'created', amount_paid: 0, payments: null, ...body };
      links.set(l.id, l);
      return send(200, l);
    }
    if (id) {
      const l = links.get(id);
      if (action !== 'cancel') return send(200, l);
      if (l.status !== 'created' || rejected.cancel) return send(400, { error: { description: 'cannot cancel' } });
      l.status = 'cancelled';
      return send(200, l);
    }
    const key = req.headers['x-refund-idempotency'];
    if (!refunds.has(key)) refunds.set(key, { id: `rfnd_${refunds.size + 1}`, status: 'pending', amount: body.amount, payment: req.url.split('/')[3] });
    return send(200, refunds.get(key));
  });
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'tk-test-'));
  fake = http.createServer(standIn).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  const url = `http://127.0.0.1:${fake.address().port}`;
  db = await startTestDb();
  Object.assign(process.env, {
    JWT_SECRET: 'x'.repeat(40), NODE_ENV: 'production', PUBLIC_URL: 'https://eat.example', BACKUP_DIR: dir,
    RAZORPAY_URL: url, RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'shh', RAZORPAY_WEBHOOK_SECRET: SECRET,
    WHATSAPP_URL: url, WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_ID: '555', WHATSAPP_ORDER_TEMPLATE: 'order_update', WHATSAPP_OFFER_TEMPLATE: 'offer',
  });
  M = await import('../src/models.js');
  pay = await import('../src/services/razorpay.js');
  P = await import('../src/services/printing.js');
  await (await import('../src/seed.js')).seed(PASSWORD);
  server = (await import('../src/app.js')).createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  // Every module has its own tables, and all of them are loaded now.
  await init();
  base = `http://127.0.0.1:${server.address().port}/api`;
  main = await M.Outlet.findOne({ code: 'IN' });
  for (const i of await M.Item.find({ outletId: main._id })) items[i.code] = i;
  for (const role of ['owner', 'manager', 'cashier', 'captain', 'kitchen']) jars[role] = (await call('nobody', 'POST', '/login', { loginId: role, password: PASSWORD })).cookie.split(';')[0];
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  fake?.closeAllConnections();
  fake?.close();
  await db?.stop();
  await rm(dir, { recursive: true, force: true });
});

test('a paid payment page closes the bill once, however often the news arrives', async () => {
  const open = await sell();
  assert.match((await call('cashier', 'POST', `/orders/${open._id}/pay-link`)).body.error, /Print the bill first/);
  assert.equal((await call('captain', 'POST', `/orders/${open._id}/pay-link`)).status, 403);
  const o = await ok('cashier', 'POST', `/orders/${open._id}/bill`);
  const a = await ok('cashier', 'POST', `/orders/${o._id}/pay-link`);
  assert.equal(a.amount, o.totals.total);
  assert.deepEqual(await ok('cashier', 'POST', `/orders/${o._id}/pay-link`), a);
  const link = await linkOf(o);
  assert.equal(links.get(link.linkId).amount, o.totals.total);
  assert.equal(links.get(link.linkId).callback_url, `https://eat.example/track/${o.trackToken}`);
  assert.equal((await hook(link, {}, 'wrong')).status, 401);
  assert.equal((await order(o)).status, 'billed');
  links.get(link.linkId).status = 'paid';
  assert.deepEqual((await Promise.all([hook(link), hook(link), hook(link)])).map((r) => r.status), [200, 200, 200]);
  const done = await order(o);
  assert.equal(done.status, 'paid');
  assert.deepEqual(done.payments.map((p) => [p.mode, p.amount, p.ref]), [['online', o.totals.total, `pay_${link.linkId}`]]);
  assert.equal((await linkOf(o)).status, 'paid');
  assert.equal((await ok('cashier', 'GET', '/pay-links')).length, 0);
});

test('a payment is found even when the webhook never comes', async () => {
  const o = await billed();
  await ok('cashier', 'POST', `/orders/${o._id}/pay-link`);
  const link = await linkOf(o);
  Object.assign(links.get(link.linkId), { status: 'paid', amount_paid: o.totals.total, payments: [{ payment_id: 'pay_poll', amount: o.totals.total, method: 'card', status: 'captured' }] });
  await pay.checkLinks(-1000);
  assert.equal((await order(o)).payments[0].ref, 'pay_poll');
});

test('taking cash or reopening the bill closes its payment page', async () => {
  const o = await billed();
  await ok('cashier', 'POST', `/orders/${o._id}/pay-link`);
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: o.totals.total }] });
  await until('the page closes', async () => (await linkOf(o)).status === 'closed');
  assert.equal(links.get((await linkOf(o)).linkId).status, 'cancelled');

  const b = await billed();
  await ok('cashier', 'POST', `/orders/${b._id}/pay-link`);
  const first = await linkOf(b);
  rejected.down = true;
  await ok('manager', 'POST', `/orders/${b._id}/reopen`);
  await until('closing is noted', async () => (await linkOf(b)).closing);
  rejected.down = false;
  await pay.checkLinks(-1000);
  assert.equal(links.get(first.linkId).status, 'cancelled');
  await ok('cashier', 'POST', `/orders/${b._id}/lines`, { lines: [line('BR01')] });
  const again = await ok('cashier', 'POST', `/orders/${b._id}/bill`);
  assert.equal((await ok('cashier', 'POST', `/orders/${b._id}/pay-link`)).amount, again.totals.total);
});

test('money for a bill that is already paid waits for a manager, who can send it back', async () => {
  const o = await billed();
  await ok('cashier', 'POST', `/orders/${o._id}/pay-link`);
  const link = await linkOf(o);
  rejected.cancel = true;
  await ok('cashier', 'POST', `/orders/${o._id}/settle`, { payments: [{ mode: 'cash', amount: o.totals.total }] });
  await hook(link);
  rejected.cancel = false;
  const [waiting] = await ok('cashier', 'GET', '/pay-links');
  assert.match(waiting.note, /already paid/);
  assert.equal((await order(o)).payments.length, 1);
  assert.equal((await call('cashier', 'POST', `/pay-links/${waiting._id}/refund`)).status, 403);
  await ok('manager', 'POST', `/pay-links/${waiting._id}/refund`);
  assert.equal(refunds.get(`link-${waiting._id}`).amount, o.totals.total);
  assert.equal((await call('manager', 'POST', `/pay-links/${waiting._id}/refund`)).status, 404);
  assert.equal((await ok('cashier', 'GET', '/pay-links')).length, 0);
});

test('a refund can go back through the payment service', async () => {
  const cash = await billed();
  await ok('cashier', 'POST', `/orders/${cash._id}/settle`, { payments: [{ mode: 'cash', amount: cash.totals.total }] });
  assert.match((await call('manager', 'POST', `/orders/${cash._id}/refund`, { amount: 1000, mode: 'gateway', reason: 'Cold' })).body.error, /not paid online/);
  const o = await billed();
  await ok('cashier', 'POST', `/orders/${o._id}/pay-link`);
  const link = await linkOf(o);
  await hook(link);
  const back = await ok('manager', 'POST', `/orders/${o._id}/refund`, { amount: 1000, mode: 'gateway', reason: 'Cold' });
  const r = refunds.get(`${o._id}-0-1000`);
  assert.deepEqual([r.amount, r.payment], [1000, `pay_${link.linkId}`]);
  assert.deepEqual(back.refunds.map((x) => [x.mode, x.amount, x.ref]), [['online', 1000, r.id]]);
  rejected.down = true;
  assert.equal((await call('manager', 'POST', `/orders/${o._id}/refund`, { amount: 2000, mode: 'gateway', reason: 'Late' })).status, 409);
  rejected.down = false;
  assert.equal((await order(o)).refunds.length, 1);
});

test('a website guest pays after staff accept, and gets the updates they asked for', async () => {
  const place = (updates) => ok('guest', 'POST', '/public/store/neem-indiranagar/orders', { type: 'pickup', customer: { name: 'Ila', phone: '98111 00011' }, lines: [line('MN03')], updates, key: randomUUID() });
  sent.length = 0;
  const { track } = await place(true);
  const o = await M.Order.findOne({ trackToken: track });
  assert.equal((await ok('guest', 'GET', `/public/track/${track}`)).online, false);
  assert.equal((await call('guest', 'POST', `/public/track/${track}/pay`)).status, 409);
  await ok('cashier', 'POST', `/orders/${o._id}/accept`);
  assert.equal((await ok('guest', 'GET', `/public/track/${track}`)).online, true);
  const taps = await Promise.all([1, 2].map(() => call('guest', 'POST', `/public/track/${track}/pay`)));
  assert.ok(taps.some((t) => /^https:\/\/rzp\.io/.test(t.body.url)));
  await hook(await linkOf(o));
  await ok('cashier', 'POST', `/orders/${o._id}/stage`, { stage: 'ready' });
  await until('three updates', () => sent.length >= 3);
  assert.deepEqual(sent.map((m) => m.template.components[0].parameters[2].text).sort(), ['has been accepted', 'is paid', 'is ready to collect']);
  assert.deepEqual([sent[0].to, sent[0].auth, sent[0].template.name], ['+919811100011', 'Bearer tok', 'order_update']);
  assert.equal(sent[0].template.components[0].parameters[3].text, `https://eat.example/track/${track}`);

  const quiet = await M.Order.findOne({ trackToken: (await place(false)).track });
  await ok('cashier', 'POST', `/orders/${quiet._id}/accept`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sent.length, 3);
});

test('a guest who is not confirmed at the table cannot open its payment page', async () => {
  const table = await M.Table.findOne({ outletId: main._id, name: 'R2' });
  const o = await ok('captain', 'POST', '/orders', { type: 'dinein', tableId: String(table._id), clientId: randomUUID(), lines: [line('MN03')] });
  const { track } = await ok('guest', 'POST', `/public/table/${table.token}/orders`, { lines: [line('BR01')] });
  await ok('captain', 'POST', `/orders/${o._id}/reject`, { reason: 'Not here' });
  await ok('cashier', 'POST', `/orders/${o._id}/bill`);
  assert.equal((await call('guest', 'POST', `/public/track/${track}/pay`)).status, 409);
  const seen = await ok('guest', 'GET', `/public/track/${track}`);
  assert.deepEqual([seen.online, seen.pay], [false, null]);
});

test('staff send a bill on WhatsApp, and campaigns go out with a way to stop them', async () => {
  const o = await billed([line('MN03')], { customer: { name: 'Ravi', phone: '9822200022' } });
  sent.length = 0;
  await ok('cashier', 'POST', `/orders/${o._id}/whatsapp`);
  assert.equal(sent[0].template.components[0].parameters[2].text, 'has its bill ready');
  rejected.whatsapp = true;
  assert.match((await call('cashier', 'POST', `/orders/${o._id}/whatsapp`)).body.error, /Template does not exist/);
  rejected.whatsapp = false;
  const c = await M.Customer.findOne({ outletId: main._id, phone: '9822200022' });
  await M.Customer.updateOne({ _id: c._id }, { visits: 9 });
  await ok('manager', 'POST', `/customers/${c._id}/consent`, { optIn: true });
  assert.equal((await call('manager', 'POST', '/campaigns', { segment: 'regular', message: 'x'.repeat(800), provider: 'whatsapp' })).status, 400);
  const k = await ok('manager', 'POST', '/campaigns', { segment: 'regular', message: 'Hi {name}\nCome back', provider: 'whatsapp' });
  assert.deepEqual(await ok('manager', 'POST', `/campaigns/${k._id}/send`), { left: 0, failed: 0 });
  const m = sent.find((x) => x.template.name === 'offer').template.components[0].parameters.map((p) => p.text);
  assert.equal(m[1], 'Hi Ravi Come back');
  assert.match(m[2], /^https:\/\/eat\.example\/guest\/stop\//);
});

test('tickets and bills reach the printers through the helper', async (t) => {
  const got = { kitchen: [], bar: [] };
  const cut = [];
  const listen = async (name) => {
    const srv = net.createServer((s) => { const parts = []; s.on('data', (d) => parts.push(d)); s.on('end', () => { got[name].push(Buffer.concat(parts).toString('latin1')); s.end(); }); s.on('error', (e) => cut.push(`${name}: ${e.code}`)); });
    for (let port = 9150 + Math.floor(Math.random() * 40); ; port++) {
      if (await new Promise((r) => { srv.once('error', () => r(false)); srv.listen(port, '127.0.0.1', () => r(true)); })) return [srv, `127.0.0.1:${port}`];
    }
  };
  const [kitchen, kitchenAt] = await listen('kitchen');
  const [bar, barAt] = await listen('bar');
  // A failed check must not leave these open, or the run never ends.
  t.after(() => { kitchen.close(); bar.close(); });
  const save = (printers) => call('manager', 'PATCH', `/outlets/${main._id}`, { printers });
  const early = await sell([line('MN03')]);
  await M.Order.updateOne({ _id: early._id }, { 'lines.0.sentAt': new Date(Date.now() - 60000) });
  assert.equal((await save([{ name: 'Bad', host: '8.8.8.8', use: 'Kitchen' }])).status, 400);
  assert.equal((await save([{ name: 'Bad', host: '192.168.1.5:22', use: 'Kitchen' }])).status, 400);
  assert.equal((await save([{ name: 'Hot', host: kitchenAt, use: 'Kitchen' }, { name: 'Till', host: barAt, use: P.BILLS, width: 32 }])).status, 200);
  assert.equal((await fetch(`${base}/print/jobs`)).status, 401);
  const { secret } = await ok('manager', 'POST', '/print/token');
  const o = await sell([{ ...line('MN03', 2), note: 'No ghee' }, line('BR02')]);
  await until('the ticket waits', () => P.PrintJob.exists({ status: 'waiting' }));
  const lateSale = async (more) => sell([line('MN03')], { placedAt: new Date(Date.now() - 3600000).toISOString(), ...more, payments: [{ mode: 'cash', amount: (await ok('cashier', 'GET', `/orders/${(await billed())._id}`)).totals.total }] });
  const late = await lateSale({ paperTicket: true });
  const unsure = await lateSale();
  await until('the late ticket is recorded', () => P.PrintJob.exists({ label: `Kitchen ticket ${late.lines[0].kotNo} for #${late.number}`, status: 'done' }));

  // Nothing has printed yet: one ticket waits for the helper, and staff must decide about the unmarked offline sale.
  const alertFor = async (x) => (await ok('captain', 'GET', '/print/alerts')).find((a) => a.label.endsWith(` #${x.number}`));
  const doubt = await until('staff are told', () => alertFor(unsure));
  const waits = await alertFor(o);
  assert.deepEqual([waits, doubt].map((a) => [a.failed, a.error]), [[false, 'The print helper is off'], [true, 'Sold offline. Ask the kitchen before printing it.']]);
  assert.equal(await alertFor(late), undefined);
  await ok('kitchen', 'POST', `/print/jobs/${doubt._id}/clear`);
  assert.equal((await call('kitchen', 'POST', `/print/jobs/${doubt._id}/clear`)).status, 404);
  assert.equal(await alertFor(unsure), undefined);
  assert.ok(await alertFor(o));
  assert.equal((await ok('kitchen', 'GET', '/kitchen')).find((t) => t.orderId === String(late._id)).offline.how, 'paper');

  // A ticket lost between saving the order and queueing it is found again, once.
  const lost = await sell([line('MN03')]);
  const job = { label: `Kitchen ticket ${lost.lines[0].kotNo} for #${lost.number}` };
  await until('its ticket waits', () => P.PrintJob.exists(job));
  await P.PrintJob.deleteOne(job);
  await Promise.all([P.findMissed(), P.findMissed()]);
  assert.equal(await P.PrintJob.countDocuments(job), 1);
  // An order from before the printers were set up stays off the paper.
  assert.equal(await P.PrintJob.countDocuments({ label: `Kitchen ticket ${early.lines[0].kotNo} for #${early.number}` }), 0);

  const helper = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/print-helper.js', import.meta.url))], { env: { ...process.env, TABLEKART_URL: base.replace('/api', ''), PRINT_KEY: secret }, stdio: 'ignore' });
  try {
    const mine = () => got.kitchen.filter((t) => t.includes(`#${o.number}\n`));
    await until('the ticket prints', () => mine().length);
    assert.match(mine()[0], /2 x Slow-cooked black/);
    assert.match(mine()[0], /Note: No ghee/);
    assert.doesNotMatch(mine()[0], /naan/);
    await ok('kitchen', 'POST', `/kitchen/${o._id}`, { lineIds: [o.lines[0]._id], status: 'ready' });
    await ok('cashier', 'POST', `/orders/${o._id}/print-kot`, { kotNo: o.lines[0].kotNo });
    await until('the copy prints', () => mine().length === 2);
    assert.match(mine()[1], /DUPLICATE/);
    const b = await ok('cashier', 'POST', `/orders/${o._id}/bill`);
    await ok('cashier', 'POST', `/orders/${o._id}/print-bill`);
    await ok('cashier', 'POST', `/orders/${o._id}/print-bill`);
    await until('two bills print', () => got.bar.length === 2);
    assert.ok(got.bar[0].includes(b.invoiceNo) && got.bar[0].includes((b.totals.total / 100).toFixed(2)) && got.bar[0].includes('upi://pay?'));
    assert.doesNotMatch(got.bar[0], /duplicate/);
    assert.match(got.bar[1], /duplicate/);
    assert.ok(got.bar[0].split('\n').filter((l) => /^[\x20-\x7e]+$/.test(l)).every((l) => l.length <= 32));
    assert.equal(got.kitchen.filter((t) => t.includes(`#${late.number}\n`)).length, 0);
    assert.equal((await ok('manager', 'GET', '/print/status')).on, true);

    bar.close();
    await ok('cashier', 'POST', `/orders/${o._id}/print-bill`);
    await until('the failure is noted', () => P.PrintJob.exists({ name: 'Till', tries: { $gte: 1 }, status: 'waiting' }));

    // A printer that answers is asked for its paper first, so an empty one never counts as printed.
    let paper = 0x72;
    const smart = net.createServer((s) => {
      const parts = [];
      s.on('data', (d) => { parts.push(d); if (d.includes(Buffer.from([0x10, 4, 4]))) s.write(Buffer.from([0x12, paper])); });
      s.on('end', () => { got.kitchen.push(Buffer.concat(parts).toString('latin1')); s.end(); });
      // The helper hangs up on an empty printer. With paper in, it must let the ticket finish.
      s.on('error', (e) => paper === 0x12 && cut.push(`smart: ${e.code}`));
    });
    t.after(() => smart.close());
    let port = 9100;
    while (!(await new Promise((r) => { smart.once('error', () => r(false)); smart.listen(port, '127.0.0.1', () => r(true)); }))) port += 1;
    await save([{ name: 'Smart', host: `127.0.0.1:${port}`, use: 'Kitchen' }]);
    const dry = await sell([line('MN03')]);
    const printed = () => got.kitchen.filter((t) => t.includes(`#${dry.number}\n`));
    await until('the empty printer is noticed', () => P.PrintJob.exists({ name: 'Smart', tries: { $gte: 1 }, error: 'The printer is out of paper' }));
    assert.equal(printed().length, 0);
    paper = 0x12;
    await until('it prints once there is paper', () => printed().length === 1);
    await save([]);
    await P.PrintJob.updateMany({ name: 'Till', status: { $in: ['waiting', 'sending'] } }, { status: 'cleared' });
    await until('the helper has nothing left', async () => !(await P.PrintJob.exists({ status: { $in: ['waiting', 'sending'] } })));
    assert.deepEqual(cut, []);
  } finally {
    helper.kill();
    kitchen.close();
    bar.close();
    await save([]);
  }
});

test('a full backup restores to the same data, and a damaged one is refused', async () => {
  const B = await import('../src/services/backups.js');
  await until('orders settle', async () => !(await P.PrintJob.exists({ status: 'sending' })));
  assert.equal((await call('manager', 'POST', '/backups')).status, 403);
  const everything = async () => {
    const out = {};
    for (const { table } of Object.values(models)) out[table] = (await sql(`SELECT to_jsonb(t) AS row FROM "${table}" t ORDER BY t."_id"`)).map((x) => x.row);
    return out;
  };
  // Read first, because making a backup is itself recorded afterwards.
  const saved = await everything();
  for (const t of ['orders', 'users', 'items', 'counters', 'outlets', 'materials']) assert.ok(saved[t].length, t);
  const { files } = await ok('owner', 'POST', '/backups');
  assert.equal(files.length, 1);
  const file = path.join(dir, files[0].name);
  await sql('CREATE DATABASE copy');
  await sql('CREATE DATABASE other');
  const use = async (name) => {
    await disconnect();
    await connect(Object.assign(new URL(db.url), { pathname: `/${name}` }).href);
  };
  try {
    await use('copy');
    const { counts } = await B.restoreBackup(file);
    assert.ok(counts.orders > 5);
    assert.deepEqual(await everything(), saved);
    await assert.rejects(B.restoreBackup(file), /not empty/);
    const cut = path.join(dir, 'cut.gz');
    await writeFile(cut, gzipSync(gunzipSync(await readFile(file)).toString().split('\n').slice(0, -2).join('\n')));
    await use('other');
    await assert.rejects(B.restoreBackup(cut), /not complete/);
    assert.deepEqual(await sql("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"), []);
  } finally {
    await disconnect();
    await connect(db.url);
  }
});

test('on a live site a short password only opens the change password screen', async () => {
  const { hashPassword } = await import('../src/lib.js');
  await M.User.updateOne({ loginId: 'kitchen' }, { passwordHash: await hashPassword('1234') });
  const login = await call('nobody', 'POST', '/login', { loginId: 'kitchen', password: '1234' });
  jars.weak = login.cookie.split(';')[0];
  assert.equal(login.body.mustChange, true);
  assert.equal((await ok('weak', 'GET', '/me')).mustChange, true);
  assert.equal((await call('weak', 'GET', '/kitchen')).status, 403);
  const changed = await call('weak', 'POST', '/me/password', { current: '1234', next: 'a-longer-password' });
  jars.weak = changed.cookie.split(';')[0];
  assert.equal((await ok('weak', 'GET', '/me')).mustChange, false);
  await ok('weak', 'GET', '/kitchen');
});
