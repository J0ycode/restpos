import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const PASSWORD = 'test-password-123';
let rs, server, base;
// Each address stands for a different network.
const post = (path, body, ip, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers }, body: JSON.stringify(body) }).then((r) => r.status);

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  Object.assign(process.env, { MONGO_URL: rs.getUri('test'), JWT_SECRET: 'x'.repeat(40), TRUST_PROXY: '1' });
  await mongoose.connect(process.env.MONGO_URL);
  const { seed } = await import('../src/seed.js');
  await seed(PASSWORD);
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await rs?.stop();
});

test('guesses at one account stop, whichever network they come from', async () => {
  const guess = (n, loginId) => post('/login', { loginId, password: 'wrong' }, `10.0.0.${n}`);
  const got = [];
  for (let i = 0; i < 50; i++) got.push(await guess(i, i % 2 ? 'owner' : ' OWNER'));
  assert.ok(got.every((s) => s === 401));
  assert.equal(await guess(60, 'owner'), 429);
  assert.equal(await post('/login', { loginId: 'owner', password: PASSWORD }, '10.0.1.1'), 429);
  assert.equal(await post('/login', { loginId: 'cashier', password: PASSWORD }, '10.0.1.1'), 200);
});
test('requests with a wrong key are cut off', async () => {
  const send = (path) => post(path, {}, '10.0.2.1', { Authorization: `Bearer ${'x'.repeat(30)}` });
  for (const path of ['/partners/zomato/neem-indiranagar/orders', '/print/jobs/aaaaaaaaaaaaaaaaaaaaaaaa']) {
    const got = await Promise.all(Array.from({ length: 125 }, () => send(path)));
    assert.deepEqual([got.filter((s) => s === 401).length, got.filter((s) => s === 429).length], [120, 5], path);
  }
});
