import { isDeepStrictEqual } from 'node:util';
import { bind, quote, where } from './filter.js';
import { query, transaction } from './pool.js';
import { FIELD, Schema, ValidationError, fill, fromColumn, handler, isJson, isPlain, newId, plain, settle, toColumn, validate } from './schema.js';
import { createTables, planIndexes } from './tables.js';
import { readUpdate, setClause, upsertValues, validateUpdate } from './update.js';

const STATE = Symbol('state');
export const models = Object.create(null);

function allowOnly(options, allowed, what) {
  const unknown = Object.keys(options ?? {}).find((k) => !allowed.includes(k));
  if (unknown) throw new Error(`Unsupported option ${unknown} for ${what}`);
  return options ?? {};
}

/* ---- choosing columns ---- */
/** Reads 'name phone', '-filled', '+passwordHash', 'totals.total' or { name: 1 }. */
function readSelect(M, given, into) {
  if (given === undefined || given === null || given === '') return into;
  const list = typeof given === 'string' ? given.trim().split(/\s+/) : isPlain(given) ? Object.entries(given).map(([k, v]) => {
    if (![0, 1, true, false].includes(v)) throw new Error(`Unsupported projection of ${k}`);
    return v ? k : `-${k}`;
  }) : null;
  if (!list) throw new Error('Unsupported projection');
  for (const word of list) {
    const [, sign, name] = /^([+-]?)(.+)$/.exec(word);
    const [top, ...rest] = name.split('.');
    if (!M.schema.path(name) && !(M.fields.get(top)?.type === 'mixed' && rest.length)) throw new Error(`Unknown field ${name} in a projection of ${M.modelName}`);
    if (sign && rest.length) throw new Error(`Unsupported projection ${word}`);
    if (sign === '+') into.add.add(name);
    else if (sign === '-') into.drop.add(name);
    else into.keep.set(top, rest.length ? [...(into.keep.get(top) ?? []), rest] : []);
  }
  return into;
}
const noSelect = () => ({ keep: new Map(), drop: new Set(), add: new Set() });
function columnsOf(M, { keep, drop, add }) {
  return [...M.fields].filter(([k, f]) => {
    if (drop.has(k)) return false;
    if (keep.size) return k === '_id' || keep.has(k) || add.has(k);
    return f.options.select !== false || add.has(k);
  }).map(([k]) => k);
}
/** Keeps only the wanted paths of a JSON value. */
function trim(value, paths) {
  if (Array.isArray(value)) return value.map((v) => trim(v, paths));
  if (!isPlain(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const under = paths.filter((p) => p[0] === k).map((p) => p.slice(1));
    if (under.length) out[k] = under.some((p) => !p.length) ? v : trim(v, under);
  }
  return out;
}

/* ---- documents ---- */
function newTarget(M, state) {
  const target = Object.create(M.prototype);
  Object.defineProperty(target, FIELD, { value: M.root });
  Object.defineProperty(target, STATE, { value: state });
  return target;
}
const present = (row) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== undefined));
function load(M, row, columns) {
  const only = new Set(columns);
  const target = newTarget(M, { M, isNew: false, row: present(row), only, forced: new Set() });
  fill(target, M.root, structuredCloneJson(M, target[STATE].row), '', true, (k) => only.has(k));
  return new Proxy(target, handler);
}
/** An untyped value is changed in place by its document, so the stored copy must not be the same object. */
const structuredCloneJson = (M, row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, M.fields.get(k).type === 'mixed' ? structuredClone(v) : v]));
const settleAll = (M, doc) => {
  for (const [k, f] of M.fields) settle(f, doc[k], k);
};
/** Numbers, dates and JSON are the same when they would be stored the same. The order of keys does not matter. */
const unchanged = (field, a, b) => a === b || (field.type === 'buffer' ? !!a && !!b && a.equals(b) : isDeepStrictEqual(stored(field, a), stored(field, b)));
const stored = (field, v) => {
  const c = toColumn(field, v);
  return isJson(field) && c !== null ? JSON.parse(c) : c;
};

function check(M, doc, names) {
  for (const k of names) validate(M.fields.get(k), doc[k], k);
  if (doc._id === undefined || doc._id === null) throw new ValidationError('_id is required', '_id');
}
function stamp(M, doc) {
  if (!M.schema.timestamps) return;
  doc.createdAt ??= new Date();
  doc.updatedAt = doc.createdAt;
}
/** Remembers what is stored now. If the transaction is undone, so is this. */
function saved(doc, session) {
  const state = doc[STATE];
  const before = { row: state.row, isNew: state.isNew, forced: state.forced, only: state.only };
  session?.undo.push(() => Object.assign(state, before));
  const row = {};
  for (const [k, f] of state.M.fields) if (doc[k] !== undefined && doc[k] !== null) row[k] = plain(f, doc[k]);
  Object.assign(state, { row, isNew: false, forced: new Set(), only: state.only && new Set([...state.only, ...Object.keys(row)]) });
}

async function insert(M, docs, session) {
  if (!docs.length) return;
  for (const doc of docs) {
    settleAll(M, doc);
    stamp(M, doc);
    check(M, doc, M.fields.keys());
  }
  const columns = [...M.fields.keys()].filter((k) => docs.some((d) => d[k] !== undefined && d[k] !== null));
  const size = Math.floor(60000 / columns.length);
  const run = async (s) => {
    for (let i = 0; i < docs.length; i += size) {
      const params = [];
      const rows = docs.slice(i, i + size).map((d) => `(${columns.map((k) => `$${params.push(toColumn(M.fields.get(k), d[k]))}`).join(', ')})`);
      await query(`INSERT INTO ${quote(M.table)} (${columns.map(quote).join(', ')}) VALUES ${rows.join(', ')}`, params, s);
    }
  };
  // All of it or nothing, also when it takes more than one statement.
  if (docs.length > size && !session) await transaction(run);
  else await run(session);
  for (const doc of docs) saved(doc, session);
}

/* ---- queries ---- */
/** Absent values sort first, as they did in MongoDB. Rows that tie keep the order they were added in. */
function orderBy(M, sort, limited, alias) {
  const at = `${alias}.`;
  if (sort !== undefined && sort !== null && !isPlain(sort)) throw new Error('Sort needs an object');
  const parts = Object.entries(sort ?? {}).map(([k, dir]) => {
    const field = M.fields.get(k);
    if (!field || isJson(field)) throw new Error(`Cannot sort ${M.modelName} by ${k}`);
    if (![1, -1].includes(dir)) throw new Error(`Unsupported sort order for ${k}`);
    return `${at}${quote(k)} ${dir === 1 ? 'ASC NULLS FIRST' : 'DESC NULLS LAST'}`;
  });
  // Asking for the first match by id alone could make PostgreSQL walk the whole table in that order, so an expression keeps it from trying.
  if (!sort || !Object.hasOwn(sort, '_id')) parts.push(!parts.length && limited ? `(${at}"_id" || '')` : `${at}"_id"`);
  return `ORDER BY ${parts.join(', ')}`;
}
const LISTS = ['find'];
const ROWS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete'];

class Query {
  constructor(M, op, { filter, select, options, ...rest }) {
    Object.assign(this, { M, op, filter: filter ?? {}, chosen: readSelect(M, select, noSelect()), options, ...rest });
    this.tx = options?.session ?? null;
    this.order = options?.sort;
    this.paths = [];
    this.isLean = false;
    readSelect(M, options?.projection, this.chosen);
  }

  only(ops, what) {
    if (!ops.includes(this.op)) throw new Error(`${what} is not supported on ${this.op}`);
    return this;
  }

  session(s) {
    this.tx = s ?? null;
    return this;
  }

  lean() {
    this.isLean = true;
    return this;
  }

  select(fields) {
    readSelect(this.M, fields, this.chosen);
    return this.only(ROWS, 'select');
  }

  sort(order) {
    this.order = { ...this.order, ...order };
    return this.only(ROWS, 'sort');
  }

  limit(n) {
    if (!Number.isInteger(n) || n < 0) throw new Error('Limit needs a whole number');
    this.max = n;
    return this.only(LISTS, 'limit');
  }

  skip(n) {
    if (!Number.isInteger(n) || n < 0) throw new Error('Skip needs a whole number');
    this.from = n;
    return this.only(LISTS, 'skip');
  }

  populate(path, fields) {
    const field = this.M.fields.get(path);
    if (field?.type !== 'id' || !field.ref) throw new Error(`Cannot populate ${this.M.modelName}.${path}`);
    this.paths.push({ path, ref: field.ref, fields });
    return this.only(['find', 'findOne'], 'populate');
  }

  /** Reads the matching ids first, then the rows in batches, so a slow reader holds no connection. */
  async* cursor(options) {
    this.only(LISTS, 'cursor');
    const { batchSize = 200 } = allowOnly(options, ['batchSize'], 'cursor');
    const ids = (await this.rows(['_id'])).map((r) => r._id);
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const next = new Query(this.M, 'find', { filter: { $and: [{ _id: { $in: batch } }, this.filter] }, options: {} });
      Object.assign(next, { tx: this.tx, chosen: this.chosen, paths: this.paths, isLean: this.isLean });
      const found = new Map((await next).map((d) => [d._id, d]));
      for (const id of batch) if (found.has(id)) yield found.get(id);
    }
  }

  then(ok, bad) {
    return this.exec().then(ok, bad);
  }

  catch(bad) {
    return this.exec().catch(bad);
  }

  finally(f) {
    return this.exec().finally(f);
  }

  /** Runs once, however often it is awaited. */
  exec() {
    this.running ??= this.run();
    return this.running;
  }

  async rows(columns) {
    const { M } = this;
    const params = [];
    const max = this.op === 'findOne' ? 1 : this.max || null;
    const match = where(M, this.filter, params, 't');
    const limit = `${max ? ` LIMIT ${bind(params, max, 'int')}` : ''}${this.from ? ` OFFSET ${bind(params, this.from, 'int')}` : ''}`;
    return (await query(`SELECT ${columns.map((c) => `t.${quote(c)}`).join(', ')} FROM ${quote(M.table)} AS t WHERE ${match} ${orderBy(M, this.order, !!limit, 't')}${limit}`, params, this.tx)).rows;
  }

  async run() {
    const { M, op, tx } = this;
    const table = quote(M.table);
    const params = [];
    if (ROWS.includes(op)) {
      const columns = columnsOf(M, this.chosen);
      if (!this.isLean) {
        if (this.paths.length) throw new Error('populate needs lean()');
        if ([...this.chosen.keep.values()].some((p) => p.length)) throw new Error('Part of a field can only be read with lean()');
      }
      let rows;
      if (LISTS.includes(op) || op === 'findOne') rows = await this.rows(columns);
      else if (op === 'findOneAndUpdate') rows = [(await changeOne(M, this.filter, this.update, { ...this.options, sort: this.order, columns, before: this.options.returnDocument !== 'after' }, tx)).row];
      else rows = (await this.remove(columns)).rows;
      const out = rows.filter(Boolean).map((r) => (this.isLean ? this.leanRow(r, columns) : load(M, r, columns)));
      for (const p of this.paths) await attach(out, p, tx);
      return op === 'find' ? out : out[0] ?? null;
    }
    if (op === 'updateOne') return (await changeOne(M, this.filter, this.update, { ...this.options, columns: ['_id'] }, tx)).result;
    if (op === 'deleteOne') return { acknowledged: true, deletedCount: (await this.remove(['_id'])).rowCount };
    const match = where(M, this.filter, params, 't');
    if (op === 'exists') return (await query(`SELECT t."_id" FROM ${table} AS t WHERE ${match} LIMIT 1`, params, tx)).rows[0] ?? null;
    if (op === 'countDocuments') return (await query(`SELECT count(*) AS n FROM ${table} AS t WHERE ${match}`, params, tx)).rows[0].n;
    if (op === 'deleteMany') return { acknowledged: true, deletedCount: (await query(`DELETE FROM ${table} AS t WHERE ${match}`, params, tx)).rowCount };
    if (op === 'distinct') {
      const field = M.fields.get(this.field);
      if (!field || isJson(field)) throw new Error(`Cannot list the values of ${M.modelName}.${this.field}`);
      const column = `t.${quote(this.field)}`;
      return (await query(`SELECT DISTINCT ${column} AS v FROM ${table} AS t WHERE ${match} AND ${column} IS NOT NULL ORDER BY 1`, params, tx)).rows.map((r) => r.v);
    }
    // updateMany
    const ops = readUpdate(M, this.update);
    if (this.options.runValidators) validateUpdate(ops);
    const set = setClause(M, ops, params, 't', new Date()) || '"_id" = t."_id"';
    const { rowCount } = await query(`UPDATE ${table} AS t SET ${set} WHERE ${match}`, params, tx);
    return updated(rowCount);
  }

  leanRow(row, columns) {
    const out = {};
    for (const k of columns) {
      if (row[k] === null || row[k] === undefined) continue;
      const v = fromColumn(this.M.fields.get(k), row[k]);
      const paths = this.chosen.keep.get(k);
      out[k] = paths?.length ? trim(v, paths) : v;
    }
    return out;
  }

  remove(columns) {
    const { M } = this;
    const table = quote(M.table);
    const params = [];
    return query(`WITH pick AS MATERIALIZED (SELECT p."_id" FROM ${table} AS p WHERE ${where(M, this.filter, params, 'p')} ${orderBy(M, this.order, true, 'p')} LIMIT 1 FOR UPDATE)
      DELETE FROM ${table} AS t USING pick WHERE t."_id" = pick."_id" RETURNING ${columns.map((c) => `t.${quote(c)}`).join(', ')}`, params, this.tx);
  }
}
const updated = (n, id = null) => ({ acknowledged: true, matchedCount: id ? 0 : n, modifiedCount: id ? 0 : n, upsertedCount: id ? 1 : 0, upsertedId: id });

/** Puts the linked records in place of their ids. A record that no longer exists becomes null. */
async function attach(rows, { path, ref, fields }, session) {
  const ids = [...new Set(rows.map((r) => r[path]).filter(Boolean))];
  if (!ids.length) return;
  const found = new Map((await model(ref).find({ _id: { $in: ids } }, fields).session(session).lean()).map((d) => [d._id, d]));
  for (const r of rows) if (r[path]) r[path] = found.get(r[path]) ?? null;
}

/**
 * Changes one row in one statement. It locks the row first, and PostgreSQL then checks the filter again on the newest version.
 * An upsert that loses a race to add the row finds the winner's row on the next try.
 */
async function changeOne(M, filter, update, { upsert, runValidators, sort, columns, before = false }, session) {
  const ops = readUpdate(M, update);
  if (runValidators) validateUpdate(ops);
  const table = quote(M.table);
  const tries = upsert ? 5 : 1;
  for (let n = 1; ; n++) {
    const now = new Date();
    const params = [];
    const match = where(M, filter, params, 'p');
    const set = setClause(M, ops, params, 't', now) || '"_id" = t."_id"';
    const { rows } = await query(`WITH pick AS MATERIALIZED (SELECT p.* FROM ${table} AS p WHERE ${match} ${orderBy(M, sort, true, 'p')} LIMIT 1 FOR UPDATE)
      UPDATE ${table} AS t SET ${set} FROM pick WHERE t."_id" = pick."_id" RETURNING ${columns.map((c) => `${before ? 'pick' : 't'}.${quote(c)}`).join(', ')}`, params, session);
    if (rows.length) return { row: rows[0], result: updated(1) };
    if (!upsert) return { row: null, result: updated(0) };
    const doc = new M(upsertValues(M, filter, ops));
    stamp(M, doc);
    if (runValidators) check(M, doc, M.fields.keys());
    const values = [];
    const names = [...M.fields.keys()].filter((k) => doc[k] !== undefined && doc[k] !== null);
    const holes = names.map((k) => `$${values.push(toColumn(M.fields.get(k), doc[k]))}`);
    // The last try lets the error out: the clash is then with another unique field, not with the row being looked for.
    const { rows: added } = await query(`INSERT INTO ${table} (${names.map(quote).join(', ')}) VALUES (${holes.join(', ')})${n < tries ? ' ON CONFLICT DO NOTHING' : ''} RETURNING ${columns.map(quote).join(', ')}`, values, session);
    if (added.length) return { row: before ? null : added[0], result: updated(0, doc._id) };
  }
}

/* ---- models ---- */
export class Model {
  constructor(values = {}) {
    const M = new.target;
    const target = newTarget(M, { M, isNew: true, row: {}, only: null, forced: new Set() });
    fill(target, M.root, values);
    return new Proxy(target, handler);
  }

  get isNew() {
    return this[STATE].isNew;
  }

  get id() {
    return this._id;
  }

  /** Writes the columns that changed, and nothing when none did. */
  async save(options) {
    const { session = null } = allowOnly(options, ['session'], 'save');
    const state = this[STATE];
    const { M } = state;
    if (state.isNew) {
      await insert(M, [this], session);
      return this;
    }
    settleAll(M, this);
    const was = {};
    fill(was, M.root, structuredCloneJson(M, state.row), '', true, (k) => state.only === null || state.only.has(k));
    const names = [...M.fields].filter(([k, f]) => {
      if (M.schema.timestamps && ['createdAt', 'updatedAt'].includes(k)) return false;
      return state.forced.has(k) || !unchanged(f, was[k], this[k]);
    }).map(([k]) => k);
    if (!names.length) return this;
    if (names.includes('_id')) throw new Error('_id cannot be changed');
    check(M, this, names);
    const before = this.updatedAt;
    if (M.schema.timestamps) {
      this.updatedAt = new Date();
      session?.undo.push(() => { this.updatedAt = before; });
      names.push('updatedAt');
    }
    const params = [];
    const set = names.map((k) => `${quote(k)} = $${params.push(toColumn(M.fields.get(k), this[k]))}`).join(', ');
    const { rowCount } = await query(`UPDATE ${quote(M.table)} SET ${set} WHERE "_id" = ${bind(params, this._id, 'text')}`, params, session);
    if (!rowCount) throw Object.assign(new Error(`${M.modelName} ${this._id} no longer exists`), { name: 'DocumentNotFoundError' });
    saved(this, session);
    return this;
  }

  async deleteOne(options) {
    const { session = null } = allowOnly(options, ['session'], 'deleteOne');
    const { M } = this[STATE];
    const { rowCount } = await query(`DELETE FROM ${quote(M.table)} WHERE "_id" = $1`, [this._id], session);
    return { acknowledged: true, deletedCount: rowCount };
  }

  markModified(path) {
    const top = String(path).split('.')[0];
    if (!this[STATE].M.fields.has(top)) throw new Error(`Unknown field ${path}`);
    this[STATE].forced.add(top);
  }

  toObject() {
    return plain(this[STATE].M.root, this);
  }

  toJSON() {
    return this.toObject();
  }

  static init() {
    return createTables([this]);
  }

  static find(filter, select, options) {
    return new Query(this, 'find', { filter, select, options: allowOnly(options, ['session', 'sort'], 'find') });
  }

  static findOne(filter, select, options) {
    return new Query(this, 'findOne', { filter, select, options: allowOnly(options, ['session', 'sort'], 'findOne') });
  }

  static findById(id, select, options) {
    return this.findOne({ _id: id }, select, options);
  }

  static exists(filter, options) {
    return new Query(this, 'exists', { filter, options: allowOnly(options, ['session'], 'exists') });
  }

  static countDocuments(filter, options) {
    return new Query(this, 'countDocuments', { filter, options: allowOnly(options, ['session'], 'countDocuments') });
  }

  static distinct(field, filter, options) {
    return new Query(this, 'distinct', { field, filter, options: allowOnly(options, ['session'], 'distinct') });
  }

  static findOneAndUpdate(filter, update, options) {
    const o = allowOnly(options, ['session', 'upsert', 'returnDocument', 'runValidators', 'sort', 'projection'], 'findOneAndUpdate');
    if (![undefined, 'before', 'after'].includes(o.returnDocument)) throw new Error('returnDocument is before or after');
    return new Query(this, 'findOneAndUpdate', { filter, update, options: o });
  }

  static findByIdAndUpdate(id, update, options) {
    return this.findOneAndUpdate({ _id: id }, update, options);
  }

  static updateOne(filter, update, options) {
    return new Query(this, 'updateOne', { filter, update, options: allowOnly(options, ['session', 'upsert', 'runValidators'], 'updateOne') });
  }

  static updateMany(filter, update, options) {
    return new Query(this, 'updateMany', { filter, update, options: allowOnly(options, ['session', 'runValidators'], 'updateMany') });
  }

  static findOneAndDelete(filter, options) {
    return new Query(this, 'findOneAndDelete', { filter, options: allowOnly(options, ['session', 'sort', 'projection'], 'findOneAndDelete') });
  }

  static deleteOne(filter, options) {
    return new Query(this, 'deleteOne', { filter, options: allowOnly(options, ['session'], 'deleteOne') });
  }

  static deleteMany(filter, options) {
    return new Query(this, 'deleteMany', { filter, options: allowOnly(options, ['session'], 'deleteMany') });
  }

  static async create(values, options) {
    const { session = null } = allowOnly(options, ['session'], 'create');
    const docs = (Array.isArray(values) ? values : [values]).map((v) => (v instanceof this ? v : new this(v)));
    await insert(this, docs, session);
    return Array.isArray(values) ? docs : docs[0];
  }

  static insertMany(values, options) {
    return this.create([].concat(values), options);
  }

  /** Runs updateOne steps in order. */
  static async bulkWrite(steps, options) {
    const { session = null } = allowOnly(options, ['session'], 'bulkWrite');
    const total = { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    for (const step of steps) {
      const { updateOne: one, ...other } = step;
      if (!one || Object.keys(other).length) throw new Error('bulkWrite supports updateOne only');
      const { filter, update, ...rest } = one;
      const r = await this.updateOne(filter, update, { ...rest, session });
      for (const k of Object.keys(total)) total[k] += r[k];
    }
    return total;
  }
}

/** The table names Mongoose gave its collections. */
const tableName = (name) => name.toLowerCase().replace(/([^aeiou])y$/, '$1ies').replace(/([^s])$/, '$1s');

/** Defines a model, or finds one by name. */
export function model(name, schema) {
  if (!schema) {
    if (!Object.hasOwn(models, name)) throw new Error(`There is no model called ${name}`);
    return models[name];
  }
  if (!(schema instanceof Schema)) throw new Error('A model needs a Schema');
  if (Object.hasOwn(models, name)) throw new Error(`The model ${name} already exists`);
  const M = { [name]: class extends Model {} }[name];
  if (!schema.fields.has('_id')) schema.fields.set('_id', { kind: 'scalar', type: 'id', options: { default: newId } });
  schema.fields = new Map([['_id', schema.fields.get('_id')], ...schema.fields]);
  for (const k of schema.fields.keys()) if (k in Model.prototype) throw new Error(`${name}.${k} is a reserved name`);
  Object.assign(M, { modelName: name, schema, fields: schema.fields, table: tableName(name), root: { kind: 'object', fields: schema.fields, options: {} }, arrayPaths: new Set(), expiry: [], ready: false });
  M.plans = planIndexes(M);
  models[name] = M;
  return M;
}
