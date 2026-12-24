import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { connect, disconnect, init, isDuplicate, model, models, newId, Schema, sql, transaction, where } from '../src/db.js';
import { certificateHint, readUrl } from '../src/db/pool.js';
import { startTestDb } from './db.js';

const Id = Schema.Types.ObjectId;
const schema = (def, ...indexes) => {
  const s = new Schema(def, { timestamps: true });
  indexes.forEach(([keys, opts]) => s.index(keys, opts));
  return s;
};
const Part = new Schema({ name: String, qty: Number, status: { type: String, enum: ['new', 'done'], default: 'new' }, doneAt: Date, tags: [String], off: { kind: String, value: Number } });
const Thing = model('TestThing', schema({
  ownerId: { type: Id, ref: 'TestOwner' }, name: { type: String, trim: true }, code: { type: String, required: true }, n: { type: Number, default: 0 }, low: { type: Number, default: 0 }, on: { type: Boolean, default: true },
  at: Date, secret: { type: String, select: false }, kind: { type: String, enum: ['a', 'b'] }, data: Buffer,
  box: { kind: { type: String }, size: Number, at: Date, deep: { x: Number } }, marks: { type: [Number], default: undefined }, words: { type: [String], default: ['one'] }, ids: [Id],
  parts: [Part], pays: [{ _id: false, mode: String, amount: Number, at: Date }], any: { type: Schema.Types.Mixed, default: {} },
}, [{ ownerId: 1, code: 1 }, { unique: true }], [{ ownerId: 1, 'parts.status': 1 }], [{ ownerId: 1, 'pays.at': 1 }]));
const Owner = model('TestOwner', schema({ name: String, phone: String }));
const Slip = model('TestSlip', schema(
  { shop: String, ref: String, live: Boolean, keys: { type: [String], default: undefined }, token: { type: String, unique: true } },
  [{ shop: 1, ref: 1 }, { unique: true, partialFilterExpression: { ref: { $type: 'string' } } }],
  [{ shop: 1, live: 1 }, { unique: true, partialFilterExpression: { live: true } }],
  [{ shop: 1, keys: 1 }, { unique: true, partialFilterExpression: { keys: { $exists: true } } }],
));
const Tally = model('TestTally', new Schema({ _id: String, seq: { type: Number, default: 0 } }));
const Ended = model('TestEnded', new Schema({ _id: String, until: { type: Date, index: { expireAfterSeconds: 0 } } }));

let db;
const codes = async (filter, sort = { code: 1 }) => (await Thing.find(filter).sort(sort).lean()).map((x) => x.code);
const slip = (more) => ({ token: newId(), ...more });
const failures = async (list) => (await Promise.allSettled(list)).filter((r) => r.status === 'rejected').map((r) => r.reason);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => {
  db = await startTestDb();
  await Promise.all([init(), init(), Thing.init()]);
});
after(() => db?.stop());

test('ids are 24 hex digits and always go up', () => {
  const list = Array.from({ length: 5000 }, newId);
  assert.ok(list.every((x) => /^[0-9a-f]{24}$/.test(x)));
  assert.deepEqual([...list].sort(), list);
  assert.equal(new Set(list).size, 5000);
});

test('documents get defaults and casts, and reject wrong values', async () => {
  const d = await Thing.create({ code: 'D1', name: '  Tea ', n: '12', at: '2026-01-02T03:04:05.678Z', ids: [newId().toUpperCase()], parts: [{ name: 'x' }], nope: 1, box: { size: '3', nope: 2 } });
  assert.equal(d.name, 'Tea');
  assert.equal(d.n, 12);
  assert.equal(d.at.getTime(), Date.parse('2026-01-02T03:04:05.678Z'));
  assert.match(d.ids[0], /^[0-9a-f]{24}$/);
  assert.equal(d.parts[0].status, 'new');
  assert.match(d.parts[0]._id, /^[0-9a-f]{24}$/);
  const json = JSON.parse(JSON.stringify(d));
  assert.deepEqual(json.words, ['one']);
  assert.deepEqual(json.box, { size: 3 });
  assert.deepEqual(json.pays, []);
  assert.ok(!('nope' in json) && !('marks' in json) && !('any' in json) && !('kind' in json));
  assert.deepEqual(JSON.parse(JSON.stringify(await Thing.findById(d._id))), json);
  assert.deepEqual(JSON.parse(JSON.stringify(await Thing.findById(d._id).lean())), json);
  await assert.rejects(Thing.create({ name: 'x' }), { name: 'ValidationError' });
  await assert.rejects(Thing.create({ code: 'D2', kind: 'z' }), { name: 'ValidationError' });
  await assert.rejects(Thing.create({ code: 'D2', parts: [{ status: 'z' }] }), { name: 'ValidationError' });
  for (const bad of [{ n: NaN }, { n: Infinity }, { n: 'x' }, { at: 'x' }, { ownerId: 'x' }, { name: {} }, { any: { a: [NaN] } }]) await assert.rejects(Thing.create({ code: 'D3', ...bad }), { name: 'CastError' });
  await assert.rejects(Tally.create({ seq: 1 }), { name: 'ValidationError' });
  const odd = await Thing.create({ code: 'D4', name: 'a\0b\ud800', any: { t: 'x\0' } });
  assert.equal((await Thing.findById(odd._id)).any.t, 'x');
  await Thing.deleteMany({});
});

test('filters on lists behave as in MongoDB', async () => {
  const [p, q] = [newId(), newId()];
  const day = (n) => new Date(Date.UTC(2026, 0, n));
  await Thing.create([
    { code: 'A', ownerId: p, ids: [p, q], marks: [1, 5], parts: [{ name: 'x', status: 'done', doneAt: day(2), tags: ['hot'], off: { value: 5 } }, { name: 'y' }], pays: [{ mode: 'cash', amount: 5, at: day(3) }, { mode: 'upi', amount: 9, at: day(9) }], any: { total: 10 } },
    { code: 'B', ownerId: q, ids: [q], n: 3, low: 5, parts: [{ name: 'y' }], pays: [{ mode: 'cash', amount: 9, at: day(5) }], at: day(1), box: { kind: 'big', at: day(4) } },
    { code: 'C', ids: [], on: false, n: 7, low: 7 },
  ]);
  const is = async (filter, ...want) => assert.deepEqual(await codes(filter), want, JSON.stringify(filter));
  await is({ ids: q }, 'A', 'B');
  await is({ ids: { $in: [p] } }, 'A');
  await is({ ids: { $ne: p } }, 'B', 'C');
  await is({ ids: { $size: 0 } }, 'C');
  await is({ marks: 5 }, 'A');
  await is({ marks: { $exists: false } }, 'B', 'C');
  await is({ 'parts.status': 'done' }, 'A');
  await is({ 'parts.status': { $in: ['new', 'done'] } }, 'A', 'B');
  await is({ 'parts.status': { $ne: 'done' } }, 'B', 'C');
  await is({ 'parts.status': { $nin: ['done', 'new'] } }, 'C');
  await is({ 'parts.tags': 'hot' }, 'A');
  await is({ 'parts.off.value': { $gte: 5 } }, 'A');
  await is({ 'parts.0.name': 'x' }, 'A');
  await is({ 'parts.1': { $exists: true } }, 'A');
  await is({ 'parts.0': { $exists: false } }, 'C');
  await is({ 'parts.doneAt': { $gte: day(1), $lt: day(3) } }, 'A');
  // An item without the value matches null. A list without items does not.
  await is({ 'parts.doneAt': null }, 'A', 'B');
  // Different items may meet the two ends of a range. $elemMatch needs one item for both.
  await is({ 'pays.at': { $gte: day(4), $lt: day(8) } }, 'A', 'B');
  await is({ pays: { $elemMatch: { at: { $gte: day(4), $lt: day(8) } } } }, 'B');
  await is({ pays: { $elemMatch: { mode: 'cash', amount: 9 } } }, 'B');
  await is({ marks: { $elemMatch: { $gt: 1, $lt: 6 } } }, 'A');
  await is({ 'any.total': { $gt: 9 } }, 'A');
  await is({ 'any.total': '10' });
  await is({ 'box.at': { $lt: day(5) } }, 'B');
  await is({ 'box.kind': { $ne: 'big' } }, 'A', 'C');
  await is({ at: null }, 'A', 'C');
  await is({ at: undefined }, 'A', 'C');
  await is({ at: { $lt: day(2) } }, 'B');
  await is({ ownerId: { $in: [null, q] } }, 'B', 'C');
  await is({ ownerId: { $ne: null } }, 'A', 'B');
  await is({ on: false }, 'C');
  await is({ $expr: { $lte: ['$n', '$low'] } }, 'A', 'B', 'C');
  await is({ $expr: { $lt: ['$n', '$low'] } }, 'B');
  await is({ $or: [{ code: 'A' }, { n: { $gt: 5 } }], on: { $ne: false } }, 'A');
  await is({ code: { $regex: '^[AB]$' } }, 'A', 'B');
  await is({ code: /^a$/i }, 'A');
  await is({ code: { $type: 'string' }, _id: { $in: [] } });
  assert.deepEqual(await codes({}, { at: 1, code: -1 }), ['C', 'A', 'B']);
  assert.deepEqual(await codes({}, { at: -1, code: 1 }), ['B', 'A', 'C']);
  assert.deepEqual((await Thing.find().skip(1).limit(1)).map((x) => x.code), ['B']);
  assert.deepEqual(await Thing.distinct('ownerId', { code: { $in: ['A', 'C'] } }), [p]);
  assert.equal(await Thing.countDocuments({ n: { $gte: 3 } }), 2);
  assert.equal(await Thing.exists({ code: 'Z' }), null);
  assert.deepEqual(Object.keys(await Thing.exists({ code: 'A' })), ['_id']);
});

test('dates inside JSON are dates again, for documents and lean results', async () => {
  const lean = await Thing.findOne({ code: 'A' }).lean();
  assert.ok(lean.pays[0].at instanceof Date && lean.parts[0].doneAt instanceof Date);
  assert.ok(!('box' in lean) && !('at' in lean));
  const d = await Thing.findOne({ code: 'A' });
  assert.ok(d.pays[0].at instanceof Date);
  const [raw] = await sql(`SELECT "pays"->0->>'at' AS at FROM "testthings" WHERE "code" = $1`, ['A']);
  assert.equal(raw.at, '2026-01-03T00:00:00.000Z');
});

test('projections choose fields and parts of fields', async () => {
  assert.deepEqual(Object.keys(await Thing.findOne({ code: 'A' }, 'code n').lean()).sort(), ['_id', 'code', 'n']);
  const part = await Thing.findOne({ code: 'A' }, 'parts.status any.total').lean();
  assert.deepEqual(part.parts, [{ status: 'done' }, { status: 'new' }]);
  assert.deepEqual(part.any, { total: 10 });
  assert.ok(!('n' in (await Thing.findOne({ code: 'A' }, '-n').lean())));
  // A document read in part does not pretend to know the rest, and saving it leaves the rest alone.
  const some = await Thing.findOne({ code: 'A' }, 'code');
  assert.equal(some.words, undefined);
  some.n = 4;
  await some.save();
  const all = await Thing.findOne({ code: 'A' });
  assert.equal(all.parts.length, 2);
  assert.equal(all.n, 4);
  all.secret = 'hidden';
  await all.save();
  assert.equal((await Thing.findOne({ code: 'A' })).secret, undefined);
  assert.equal((await Thing.findOne({ code: 'A' }).select('+secret')).secret, 'hidden');
  assert.throws(() => Thing.find({}, 'nope'), /Unknown field/);
});

test('populate and cursor', async () => {
  const o = await Owner.create({ name: 'Asha', phone: '1' });
  await Thing.create([{ code: 'P1', ownerId: o._id }, { code: 'P2', ownerId: newId() }, { code: 'P3' }]);
  const list = await Thing.find({ code: { $regex: '^P' } }).sort({ code: 1 }).populate('ownerId', 'name').lean();
  assert.deepEqual(list.map((x) => x.ownerId), [{ _id: o._id, name: 'Asha' }, null, undefined]);
  const seen = [];
  for await (const x of Thing.find({ code: { $regex: '^P' } }).sort({ code: -1 }).lean().cursor({ batchSize: 2 })) seen.push(x.code);
  assert.deepEqual(seen, ['P3', 'P2', 'P1']);
  await Thing.deleteMany({ code: { $regex: '^P' } });
});

test('updates', async () => {
  const { _id } = await Thing.create({ code: 'U', marks: [1], parts: [{ name: 'x' }] });
  const up = (update, options) => Thing.findOneAndUpdate({ _id }, update, { returnDocument: 'after', ...options }).lean();
  const old = await Thing.findOneAndUpdate({ _id }, { n: 5 });
  assert.equal(old.n, 0);
  let x = await up({ name: 'bare', nope: 3, $inc: { n: 2 }, $push: { pays: { mode: 'cash', amount: '4', at: new Date(0) } }, $addToSet: { marks: 1 } });
  assert.deepEqual([x.name, x.n, x.marks, x.pays], ['bare', 7, [1], [{ mode: 'cash', amount: 4, at: new Date(0) }]]);
  assert.ok(x.updatedAt >= old.updatedAt);
  x = await up({ $push: { pays: { $each: [{ mode: 'a' }, { mode: 'b' }] } }, $addToSet: { marks: { $each: [2, 1, 2] }, words: 'two' } });
  assert.deepEqual([x.pays.length, x.marks, x.words], [3, [1, 2], ['one', 'two']]);
  x = await up({ $pull: { marks: 1, pays: { mode: { $in: ['a', 'b'] } } }, $unset: { name: 1 } });
  assert.deepEqual([x.marks, x.pays.length, 'name' in x], [[2], 1, false]);
  x = await up({ 'parts.0.doneAt': new Date(5), 'box.deep.x': 3, 'box.size': 1, 'any.k': 'v', $inc: { 'any.n': 2 } });
  assert.deepEqual([x.parts[0].doneAt, x.parts[0].name, x.box, x.any], [new Date(5), 'x', { size: 1, deep: { x: 3 } }, { k: 'v', n: 2 }]);
  x = await up({ $unset: { 'box.deep': 1 }, $set: { at: null, n: undefined } });
  assert.deepEqual([x.box, 'at' in x, x.n], [{ size: 1 }, false, 7]);
  await assert.rejects(up({ kind: 'z' }, { runValidators: true }), { name: 'ValidationError' });
  await assert.rejects(up({ $set: { code: null } }, { runValidators: true }), { name: 'ValidationError' });
  await assert.rejects(up({ $inc: { n: NaN } }), { name: 'CastError' });
  await assert.rejects(up({ $rename: { n: 'low' } }), /Unsupported update operator/);
  await assert.rejects(up({ _id: newId() }), /cannot be changed/);
  assert.equal(await Thing.findOneAndUpdate({ code: 'none' }, { n: 1 }), null);
  assert.deepEqual(await Thing.updateMany({ _id }, { $set: { low: 9 } }), { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null });
  assert.equal((await Thing.findOneAndDelete({ _id })).code, 'U');
  assert.deepEqual(await Thing.deleteOne({ _id }), { acknowledged: true, deletedCount: 0 });
});

test('an upsert starts from the filter, the update and the defaults', async () => {
  const ownerId = newId();
  const x = await Thing.findOneAndUpdate({ ownerId, code: 'UP', at: null }, { $set: { name: 'n' }, $setOnInsert: { low: 4 }, $inc: { n: 2 }, $push: { marks: 3 } }, { upsert: true, returnDocument: 'after' }).lean();
  assert.deepEqual([x.ownerId, x.code, x.name, x.low, x.n, x.marks, x.words, x.on], [ownerId, 'UP', 'n', 4, 2, [3], ['one'], true]);
  assert.ok(x.createdAt instanceof Date);
  const again = await Thing.updateOne({ ownerId, code: 'UP' }, { $setOnInsert: { low: 8 } }, { upsert: true });
  assert.deepEqual([again.matchedCount, again.upsertedCount], [1, 0]);
  assert.equal((await Thing.findOne({ ownerId })).low, 4);
  const many = await Thing.bulkWrite([
    { updateOne: { filter: { ownerId, code: 'UP' }, update: { $set: { n: 1 } } } },
    { updateOne: { filter: { ownerId, code: 'UQ' }, update: { $setOnInsert: { n: 1 } }, upsert: true } },
  ]);
  assert.deepEqual(many, { matchedCount: 1, modifiedCount: 1, upsertedCount: 1 });
});

test('upserts of the same record at the same moment make one row', async () => {
  for (let round = 0; round < 5; round++) {
    const ownerId = newId();
    const got = await Promise.all(Array.from({ length: 30 }, () => Thing.findOneAndUpdate({ ownerId, code: 'RACE' }, { $inc: { n: 1 } }, { upsert: true, returnDocument: 'after' })));
    assert.equal(new Set(got.map((x) => x._id)).size, 1);
    assert.equal((await Thing.findOne({ ownerId })).n, 30);
  }
  // A clash with another unique field is a real duplicate and is reported.
  await Slip.create({ shop: 'u', token: 'taken' });
  const [e] = await failures([Slip.findOneAndUpdate({ shop: 'v' }, { token: 'taken' }, { upsert: true })]);
  assert.ok(isDuplicate(e, 'token'));
});

test('only one of many callers gets a waiting record', async () => {
  const ownerId = newId();
  await Thing.create(Array.from({ length: 5 }, (_, i) => ({ ownerId, code: `Q${i}`, kind: 'a' })));
  const got = (await Promise.all(Array.from({ length: 20 }, () => Thing.findOneAndUpdate({ ownerId, kind: 'a' }, { kind: 'b' }, { sort: { code: 1 } })))).filter(Boolean);
  assert.equal(got.length, 5);
  assert.equal(new Set(got.map((x) => x.code)).size, 5);
});

test('a counter never loses or repeats a number in 50 transactions at once', async () => {
  const next = (s) => Tally.findOneAndUpdate({ _id: 'c' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after', session: s });
  const got = await Promise.all(Array.from({ length: 50 }, () => transaction(async (s) => {
    const { seq } = await next(s);
    await Owner.create([{ name: `n${seq}` }], { session: s });
    return seq;
  })));
  assert.deepEqual(got.sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.equal(await Owner.countDocuments({ name: { $regex: '^n[0-9]+$' } }), 50);
});

test('transactions that read and change the same row all count', async () => {
  const { _id } = await Thing.create({ code: 'W' });
  let runs = 0;
  await Promise.all(Array.from({ length: 8 }, () => transaction(async (s) => {
    runs += 1;
    const d = await Thing.findById(_id).session(s);
    await wait(10);
    d.n += 1;
    await d.save({ session: s });
  })));
  assert.equal((await Thing.findById(_id)).n, 8);
  assert.ok(runs > 8);
});

test('a failed transaction leaves nothing behind and frees its connection', async () => {
  for (let i = 0; i < 40; i++) {
    await assert.rejects(transaction(async (s) => {
      await Owner.create([{ name: 'ghost' }], { session: s });
      throw new Error('stop');
    }), /stop/);
  }
  assert.equal(await Owner.countDocuments({ name: 'ghost' }), 0);
  // PostgreSQL gives up the whole transaction after an error, so catching it inside must not look like success.
  await assert.rejects(transaction(async (s) => {
    await Owner.create([{ name: 'ghost' }], { session: s });
    await sql('SELECT 1/0', [], s).catch(() => {});
  }), /division by zero/);
  assert.equal(await Owner.countDocuments({ name: 'ghost' }), 0);
  let late;
  await transaction(async (s) => { late = s; });
  await assert.rejects(Owner.find().session(late), /already over/);
  const [{ n }] = await sql("SELECT count(*) AS n FROM pg_stat_activity WHERE state LIKE 'idle in transaction%'");
  assert.equal(n, 0);
  // A document saved in a transaction that was undone is still unsaved.
  const d = new Owner({ name: 'twice' });
  await assert.rejects(transaction(async (s) => {
    await d.save({ session: s });
    throw new Error('stop');
  }), /stop/);
  assert.equal(d.isNew, true);
  await d.save();
  assert.equal(await Owner.countDocuments({ name: 'twice' }), 1);
});

test('queries started together share one transaction', async () => {
  await transaction(async (s) => {
    await Owner.create([{ name: 'inside' }], { session: s });
    const got = await Promise.all(Array.from({ length: 10 }, () => Owner.countDocuments({ name: 'inside' }).session(s)));
    assert.ok(got.every((n) => n === 1));
    assert.equal(await Owner.countDocuments({ name: 'inside' }), 0);
  });
  // More transactions than connections, each also asking outside its own, must not lock up.
  await Promise.all(Array.from({ length: 40 }, () => transaction(async (s) => {
    await Owner.exists({ name: 'inside' }).session(s);
    await Owner.exists({ name: 'inside' });
  })));
});

test('one key is never on two rows of a shop', async () => {
  const a = await Slip.create(slip({ shop: 's', keys: ['k1', 'k1', 'k2'] }));
  await Slip.create(slip({ shop: 'other', keys: ['k1'] }));
  await Slip.create([slip({ shop: 's' }), slip({ shop: 's' })]);
  const [e] = await failures([Slip.create(slip({ shop: 's', keys: ['k9', 'k2'] }))]);
  assert.ok(isDuplicate(e, 'keys') && isDuplicate(e, 'shop') && isDuplicate(e) && !isDuplicate(e, 'token'));
  a.keys.push('k3');
  await a.save();
  assert.ok(isDuplicate((await failures([Slip.create(slip({ shop: 's', keys: ['k3'] }))]))[0], 'keys'));
  a.keys = ['k3'];
  await a.save();
  const b = await Slip.create(slip({ shop: 's', keys: ['k1'] }));
  await b.deleteOne();
  await Slip.create(slip({ shop: 's', keys: ['k1'] }));
  assert.equal((await Slip.findOne({ shop: 's', keys: 'k3' }))._id, a._id);
  // Open transactions that cannot see each other. All of them look first, then all add the same key.
  for (let round = 0; round < 5; round++) {
    let looked = 0;
    const errors = await failures(Array.from({ length: 8 }, () => transaction(async (s) => {
      await Slip.exists({ shop: 's', keys: `r${round}` }).session(s);
      looked += 1;
      while (looked < 8) await wait(5);
      await Slip.create([slip({ shop: 's', keys: [`r${round}`] })], { session: s });
    })));
    assert.equal(errors.length, 7);
    assert.ok(errors.every((x) => isDuplicate(x, 'keys')), errors.map(String).join('\n'));
    assert.equal(await Slip.countDocuments({ keys: `r${round}` }), 1);
  }
  await sql('TRUNCATE "testslips"');
  await Slip.create(slip({ shop: 's', keys: ['k1'] }));
});

test('unique rules, whole and partial', async () => {
  const clash = async (field, first, second) => {
    await Slip.create(first);
    const [e] = await failures([Slip.create(second)]);
    assert.ok(isDuplicate(e, field), String(e));
  };
  await clash('ref', slip({ shop: 'p', ref: 'r' }), slip({ shop: 'p', ref: 'r' }));
  await Slip.create([slip({ shop: 'p' }), slip({ shop: 'p' })]);
  await clash('live', slip({ shop: 'p', live: true }), slip({ shop: 'p', live: true }));
  await Slip.create([slip({ shop: 'p', live: false }), slip({ shop: 'p', live: false })]);
  // Without a partial rule only one row may leave the value out, as in MongoDB.
  await clash('token', { shop: 'p' }, { shop: 'p' });
  const _id = newId();
  await Owner.create({ _id });
  assert.ok(isDuplicate((await failures([Owner.create({ _id })]))[0], '_id'));
  // A duplicate inside a transaction reaches the caller as one and is not retried.
  let runs = 0;
  await assert.rejects(transaction(async (s) => {
    runs += 1;
    await Slip.create([slip({ shop: 'p', ref: 'r' })], { session: s });
  }), (e) => isDuplicate(e, 'ref'));
  assert.equal(runs, 1);
});

test('save writes only what changed', async () => {
  const { _id } = await Thing.create({ code: 'S', words: ['a'], parts: [{ name: 'x', qty: 1 }], any: { b: 1, a: { c: [1] } } });
  const d = await Thing.findById(_id);
  const at = +d.updatedAt;
  await wait(5);
  d.name = undefined;
  d.any = { a: { c: [1] }, b: 1 };
  d.words = ['a'];
  await d.save();
  assert.equal(+(await Thing.findById(_id)).updatedAt, at);
  // Someone else changes another column in between, and it survives.
  await Thing.updateOne({ _id }, { n: 50 });
  d.parts[0].qty = 2;
  d.parts.push({ name: 'y', tags: ['t'] });
  d.parts.id(d.parts[1]._id).off = { value: 1 };
  d.any.a.c.push(2);
  await d.save();
  let now = await Thing.findById(_id);
  assert.deepEqual([now.n, now.parts[0].qty, now.parts[1].status, now.parts[1].off.value, now.any.a.c], [50, 2, 'new', 1, [1, 2]]);
  assert.ok(+now.updatedAt > at);
  now.parts.pull(now.parts[0]._id);
  now.parts[1] = { name: 'z' };
  now.box = { kind: 'k' };
  await now.save();
  now = await Thing.findById(_id);
  assert.deepEqual([now.parts.map((p) => p.name), now.box.toObject()], [['y', 'z'], { kind: 'k' }]);
  assert.match(now.parts[1]._id, /^[0-9a-f]{24}$/);
  now.box = undefined;
  now.markModified('n');
  await now.save();
  assert.equal(now.box.kind, undefined);
  const [raw] = await sql('SELECT "box" FROM "testthings" WHERE "_id" = $1', [_id]);
  assert.equal(raw.box, null);
  const { _id: partId, ...rest } = now.parts[0].toObject();
  assert.ok(partId);
  assert.deepEqual(rest, { name: 'y', status: 'new', tags: ['t'], off: { value: 1 } });
  assert.throws(() => { now.n = 'x'; }, { name: 'CastError' });
  now.kind = 'z';
  await assert.rejects(now.save(), { name: 'ValidationError' });
  now.kind = 'a';
  await Thing.deleteOne({ _id });
  await assert.rejects(now.save(), { name: 'DocumentNotFoundError' });
});

test('buffers come back as they went in', async () => {
  const data = Buffer.from([0, 1, 255, 39, 92]);
  const { _id } = await Thing.create({ code: 'BUF', data });
  const d = await Thing.findById(_id, 'data');
  assert.ok(d.data.equals(data));
  const at = +(await Thing.findById(_id)).updatedAt;
  await wait(5);
  await d.save();
  assert.equal(+(await Thing.findById(_id)).updatedAt, at);
});

test('where carries on from the parameters already there', async () => {
  const params = ['x', 2];
  const text = where(Thing, { code: 'A', n: { $gte: 1, $lt: 9 }, 'parts.status': 'done' }, params, 'o');
  assert.match(text, /o\."code" = \$3/);
  assert.equal(params.length, 6);
  const rows = await sql(`SELECT $1::text AS x, $2::int AS y, o."code" FROM "testthings" o WHERE ${text}`, params);
  assert.deepEqual(rows, [{ x: 'x', y: 2, code: 'A' }]);
  assert.equal(where(Thing, {}, []), '(TRUE)');
  assert.throws(() => where(Thing, {}, [], 'o; SELECT 1'), /alias/);
});

test('sql gives numbers, dates, parsed JSON and nulls', async () => {
  const [r] = await sql(`SELECT count(*) AS c, 1.5::numeric AS n, ARRAY[1,2]::bigint[] AS l, '2026-01-01T00:00:00Z'::timestamptz AS t, '{"a":[1]}'::jsonb AS j, NULL AS z`);
  assert.deepEqual(r, { c: 1, n: 1.5, l: [1, 2], t: new Date('2026-01-01T00:00:00Z'), j: { a: [1] }, z: null });
  assert.deepEqual(await sql('SELECT x FROM unnest($1::text[]) AS x', [['a', 'b"c']]), [{ x: 'a' }, { x: 'b"c' }]);
});

test('input can never become SQL or an operator', async () => {
  const evil = `'; DROP TABLE "testthings"; --`;
  await Thing.create({ code: evil, name: evil, words: [evil], any: { [evil]: 1 }, parts: [{ name: evil }] });
  assert.equal(await Thing.countDocuments({ code: evil, words: evil, 'parts.name': evil, name: { $in: [evil] } }), 1);
  assert.equal(await Thing.countDocuments({ [`any.${evil}`]: 1 }), 1);
  assert.equal(await Thing.countDocuments({ code: { $regex: `' OR 1=1` } }), 0);
  await Thing.updateOne({ code: evil }, { $push: { words: evil }, $pull: { parts: { name: evil } } });
  const after = await Thing.findOne({ code: evil });
  assert.deepEqual([[...after.words], after.parts.length], [[evil, evil], 0]);
  for (const key of ['code" = "code" OR "x', '__proto__.x', 'constructor', 'toString', 'parts.constructor', 'nope', 'code.x', 'box.nope']) {
    assert.throws(() => where(Thing, { [key]: 1 }, []), /Unknown field/, key);
    assert.throws(() => Thing.find({}, key), /Unknown field/, key);
  }
  await assert.rejects(Thing.find().sort({ [evil]: 1 }), /Cannot sort/);
  await assert.rejects(Thing.updateOne({ code: evil }, { [`any.${evil}`]: 1 }), /Unsupported name/);
  await assert.rejects(Thing.find({ code: { a: 1 } }), { name: 'CastError' });
  const d = await Thing.create(JSON.parse('{"code":"PROTO","__proto__":{"admin":true},"any":{"__proto__":{"x":1}}}'));
  assert.equal(d.admin, undefined);
  assert.equal({}.x, undefined);
  assert.equal({}.admin, undefined);
});

test('what is not supported throws', async () => {
  const bad = [
    { $where: '1' }, { $nor: [{}] }, { code: { $gt: 'a', b: 1 } }, { code: { $mod: [1, 2] } }, { n: { $regex: '1' } }, { $or: [] }, { code: { $in: 'a' } },
    { $expr: { $lt: ['$code', '$n'] } }, { $expr: { $function: {} } }, { parts: { name: 'x' } }, { n: { $gt: null } },
  ];
  for (const filter of bad) assert.throws(() => where(Thing, filter, []), Error, JSON.stringify(filter));
  assert.throws(() => Thing.find({}, null, { limit: 1 }), /Unsupported option/);
  assert.throws(() => Thing.findOneAndUpdate({}, {}, { new: true }), /Unsupported option/);
  assert.throws(() => Thing.updateOne({}, {}).sort({ n: 1 }), /not supported/);
  await assert.rejects(Thing.create([{ code: 'x' }], { ordered: true }), /Unsupported option/);
  await assert.rejects(Thing.bulkWrite([{ insertOne: {} }]), /updateOne only/);
  assert.equal(Thing.aggregate, undefined);
  assert.throws(() => new Schema({ a: { type: String, minlength: 3 } }), /Unsupported option/);
  assert.throws(() => model('TestThing', new Schema({})), /already exists/);
  assert.throws(() => model('constructor'), /no model/);
  assert.equal(model('TestThing'), Thing);
  assert.ok('TestThing' in models);
});

test('large inserts go in whole or not at all', async () => {
  const ownerId = '0'.repeat(24);
  const rows = Array.from({ length: 12000 }, (_, i) => ({ code: `L${i}`, ownerId }));
  await assert.rejects(Thing.insertMany([...rows, rows[0]]), (e) => isDuplicate(e, 'code'));
  assert.equal(await Thing.countDocuments({ ownerId }), 0);
  assert.equal((await Thing.insertMany(rows)).length, 12000);
  assert.equal(await Thing.countDocuments({ ownerId }), 12000);
  assert.deepEqual(await Thing.insertMany([]), []);
});

test('indexes inside lists are used by filters', async () => {
  await sql('ANALYZE "testthings"');
  const plan = async (filter) => {
    const params = [];
    const text = where(Thing, filter, params, 'o');
    return (await sql(`EXPLAIN SELECT 1 FROM "testthings" o WHERE ${text}`, params)).map((r) => r['QUERY PLAN']).join('\n');
  };
  assert.match(await plan({ 'parts.status': 'done' }), /Index Scan.*testthings_parts_status/);
  assert.match(await plan({ 'parts.status': { $in: ['done', 'x'] } }), /Index Scan.*testthings_parts_status/);
  assert.match(await plan({ ownerId: '0'.repeat(24), 'pays.at': { $gte: new Date(0), $lt: new Date() } }), /Index.*testthings_ownerId_pays_at/);
});

test('expired records are removed', async (t) => {
  await Ended.create([{ _id: 'old', until: new Date(Date.now() - 1000) }, { _id: 'later', until: new Date(Date.now() + 60000) }]);
  await disconnect();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await connect(db.url);
  await init();
  t.mock.timers.tick(60000);
  t.mock.timers.reset();
  for (let i = 0; i < 100 && await Ended.exists({ _id: 'old' }); i++) await wait(20);
  assert.deepEqual((await Ended.find()).map((x) => x._id), ['later']);
  // The next tests need the real timer back.
  await disconnect();
  await connect(db.url);
});

test('init adds what a newer version needs and keeps the data', async () => {
  await sql('ALTER TABLE "testowners" DROP COLUMN "phone"');
  await sql('DROP TRIGGER "testslips_keys_keep" ON "testslips"');
  const { _id } = await Slip.findOne({ keys: { $exists: true } });
  await sql(`UPDATE "testslips" SET "keys" = '["moved"]' WHERE "_id" = $1`, [_id]);
  const rows = await Owner.countDocuments();
  await init();
  assert.equal(await Owner.countDocuments(), rows);
  await Owner.create({ name: 'x', phone: '5' });
  const { shop } = await Slip.findById(_id);
  assert.ok(isDuplicate((await failures([Slip.create(slip({ shop, keys: ['moved'] }))]))[0], 'keys'));
});

test('the models of the app all work', async () => {
  Object.assign(process.env, { JWT_SECRET: 'x'.repeat(40) });
  const M = await import('../src/models.js');
  for (const f of ['modules/setup', 'modules/guests', 'modules/insights', 'modules/stock-plus', 'services/printing', 'services/razorpay', 'services/whatsapp']) await import(`../src/${f}.js`);
  await Promise.all([init(), init()]);
  await init();
  const app = Object.values(models).filter((m) => !m.modelName.startsWith('Test'));
  assert.ok(app.length > 40);
  for (const m of app) assert.deepEqual(await m.find().lean(), [], m.modelName);
  const outletId = newId();
  const o = await M.Order.create({ outletId, trackToken: 'a', guestKeys: ['k'], lines: [{ name: 'Tea', qty: 1 }], guestLinks: [{ token: 'g', keys: ['k'] }] });
  assert.ok(isDuplicate((await failures([M.Order.create({ outletId, trackToken: 'b', guestKeys: ['k'] })]))[0], 'guestKeys'));
  assert.equal((await M.Order.findOne({ $or: [{ trackToken: 'g' }, { 'guestLinks.token': 'g' }] }))._id, o._id);
  assert.equal(o.discount.value, undefined);
  assert.ok(!('discount' in JSON.parse(JSON.stringify(o))));
});

test('encrypted connections check the certificate', () => {
  const ssl = (query) => new pg.Client({ connectionString: readUrl(`postgres://u:p%40ss@db.example.com:5432/x${query}`) }).connectionParameters.ssl;
  for (const mode of ['prefer', 'require', 'verify-ca', 'verify-full']) {
    const s = ssl(`?sslmode=${mode}`);
    assert.ok(s && s.rejectUnauthorized !== false && !s.checkServerIdentity, mode);
    assert.match(readUrl(`postgres://u@h/x?sslmode=${mode}`), /sslmode=verify-full/);
  }
  assert.ok(!ssl(''));
  // Only the operator's own choice turns the check off.
  assert.equal(ssl('?sslmode=require&uselibpqcompat=true').rejectUnauthorized, false);
  const own = ssl(`?sslmode=require&sslrootcert=${encodeURIComponent(fileURLToPath(import.meta.url))}`);
  assert.match(own.ca, /encrypted connections check the certificate/);
  assert.notEqual(own.rejectUnauthorized, false);
  assert.match(certificateHint(Object.assign(new Error('self-signed certificate'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' })).message, /sslrootcert=/);
  const other = new Error('refused');
  assert.equal(certificateHint(other), other);
});

test('a server that does not answer is reported in time', async () => {
  await disconnect();
  await assert.rejects(connect('postgres://postgres:postgres@127.0.0.1:1/none', { timeout: 1000 }));
  await assert.rejects(Owner.find(), /not connected/);
  await connect(db.url);
  assert.equal(await Owner.exists({ name: 'nobody' }), null);
});
