import { bind, item, known, quote } from './filter.js';
import { CastError, castScalar, castValue, defaultFor, isJson, isPlain, plain, sqlType, toColumn, validate } from './schema.js';

const OPERATORS = ['$set', '$setOnInsert', '$inc', '$push', '$addToSet', '$pull', '$unset'];
const literal = (s) => `'${s.replaceAll("'", "''")}'`;

/** Sorts an update into its operators. Bare fields mean $set, fields outside the schema are dropped, and so are undefined values. */
export function readUpdate(M, update) {
  if (!isPlain(update)) throw new Error(`An update of ${M.modelName} must be an object`);
  const ops = new Map(OPERATORS.map((op) => [op, []]));
  const add = (op, key, value) => {
    const path = key.split('.');
    const top = M.fields.get(path[0]);
    if (value === undefined || !top || (M.schema.timestamps && key === 'createdAt')) return;
    let field;
    try {
      field = known(top, path.slice(1), key);
    } catch {
      return;
    }
    if (!isJson(top) && path.length > 1) return;
    ops.get(op).push({ key, path, top, field, value });
  };
  for (const [key, value] of Object.entries(update)) {
    if (!key.startsWith('$')) add('$set', key, value);
    else if (!ops.has(key)) throw new Error(`Unsupported update operator ${key}`);
    else if (!isPlain(value)) throw new Error(`${key} needs an object`);
    else for (const [k, v] of Object.entries(value)) add(key, k, v);
  }
  if (ops.get('$set').some((x) => x.key === '_id') || ops.get('$unset').some((x) => x.key === '_id')) throw new Error('_id cannot be changed');
  return ops;
}

/** The value of $set for one path, cast. Objects set whole get no defaults, items of a list do. */
const cast = ({ field, value, key }) => (value === null ? null : castValue(field, value, key, field.kind !== 'object'));
const json = (params, field, value) => {
  if (value === null) return `'null'::jsonb`;
  if (field.kind === 'scalar' && field.type !== 'mixed') return bind(params, JSON.stringify(value), 'jsonb');
  return bind(params, toColumn(field, value) ?? '{}', 'jsonb');
};
function amount({ field, value, key }) {
  if (!['number', 'mixed'].includes(field.type) || typeof value !== 'number') throw new CastError('number', value, key);
  return castScalar({ type: 'number' }, value, key);
}
function newItems({ field, value, key }) {
  if (field.kind !== 'array') throw new Error(`${key} is not a list`);
  if (isPlain(value) && Object.hasOwn(value, '$each')) {
    if (Object.keys(value).length > 1 || !Array.isArray(value.$each)) throw new Error(`Unsupported $each on ${key}`);
    return castValue(field, value.$each, key);
  }
  return castValue(field, [value], key);
}

/** SQL that puts a changed value back at a path inside JSON, making the objects on the way when they are absent. */
function inside(e, path, change) {
  if (!path.length) return change(e);
  const [key, ...rest] = path;
  if (/^\d+$/.test(key)) return `jsonb_set(${e}, '{${Number(key)}}', ${inside(`(${e} -> ${Number(key)})`, rest, change)})`;
  const child = inside(`(${e} -> ${literal(key)})`, rest, change);
  return `(CASE WHEN jsonb_typeof(${e}) = 'object' THEN ${e} ELSE '{}' END || jsonb_build_object(${literal(key)}, ${child}))`;
}

/** The SET part of an UPDATE. current is the alias of the row. */
export function setClause(M, ops, params, current, now) {
  const columns = new Map();
  const change = ({ path, top }, make) => {
    const column = `${current}.${quote(path[0])}`;
    const before = columns.get(path[0]) ?? column;
    columns.set(path[0], path.length > 1 ? inside(before, checked(top, path.slice(1)), make) : make(before));
  };
  for (const x of ops.get('$set')) {
    const v = cast(x);
    if (x.path.length > 1) change(x, () => json(params, x.field, v));
    else columns.set(x.key, bind(params, toColumn(x.top, v), sqlType(x.top)));
  }
  for (const x of ops.get('$unset')) {
    if (x.path.length > 1) columns.set(x.path[0], `(${columns.get(x.path[0]) ?? `${current}.${quote(x.path[0])}`} #- ${bind(params, x.path.slice(1), 'text[]')})`);
    else columns.set(x.key, 'NULL');
  }
  for (const x of ops.get('$inc')) {
    const by = bind(params, amount(x), 'float8');
    if (x.path.length > 1) change(x, (e) => `to_jsonb(CASE WHEN jsonb_typeof(${e}) = 'number' THEN (${e})::float8 ELSE 0 END + ${by})`);
    else change(x, (e) => `(COALESCE(${e}, 0) + ${by})`);
  }
  for (const x of ops.get('$push')) {
    const added = bind(params, toColumn(x.field, newItems(x)), 'jsonb');
    change(x, (e) => `(COALESCE(NULLIF(${e}, 'null'), '[]') || ${added})`);
  }
  for (const x of ops.get('$addToSet')) {
    if (x.field.kind !== 'array' || x.field.of.kind !== 'scalar') throw new Error(`$addToSet works on lists of single values: ${x.key}`);
    for (const v of newItems(x)) {
      const one = bind(params, JSON.stringify([v]), 'jsonb');
      change(x, (e) => `(CASE WHEN ${e} @> ${one} THEN ${e} ELSE COALESCE(NULLIF(${e}, 'null'), '[]') || ${one} END)`);
    }
  }
  for (const x of ops.get('$pull')) {
    if (x.field.kind !== 'array') throw new Error(`${x.key} is not a list`);
    const gone = item('p.v', x.field.of, x.value, params, x.key);
    change(x, (e) => `(CASE WHEN jsonb_typeof(${e}) = 'array' THEN (SELECT COALESCE(jsonb_agg(p.v ORDER BY p.n) FILTER (WHERE (${gone}) IS NOT TRUE), '[]') FROM jsonb_array_elements(${e}) WITH ORDINALITY AS p(v, n)) ELSE ${e} END)`);
  }
  if (M.schema.timestamps && !columns.has('updatedAt')) columns.set('updatedAt', bind(params, now, sqlType(M.fields.get('updatedAt'))));
  return [...columns].map(([name, e]) => `${quote(name)} = ${e}`).join(', ');
}
/** Names inside an untyped field come from the caller, so only plain ones are allowed into SQL. */
function checked(top, path) {
  for (const p of path) if (!/^\w{1,60}$/.test(p)) throw new Error(`Unsupported name ${p}`);
  return path;
}

/** With runValidators, the new values must pass the same checks as a document. */
export function validateUpdate(ops) {
  for (const x of ops.get('$set')) validate(x.field, cast(x), x.key);
  for (const x of ops.get('$unset')) validate(x.field, undefined, x.key);
  for (const x of [...ops.get('$push'), ...ops.get('$addToSet')]) validate(x.field, newItems(x), x.key);
}

/** The row an upsert adds: what the filter asks to be equal, then the update. Defaults come later. */
export function upsertValues(M, filter, ops) {
  const values = {};
  const set = (path, value) => {
    let at = values;
    for (const p of path.slice(0, -1)) at = at[p] ??= {};
    at[path.at(-1)] = value;
  };
  for (const [key, given] of Object.entries(filter ?? {})) {
    if (key.startsWith('$')) continue;
    const only = isPlain(given) && Object.keys(given).some((k) => k.startsWith('$'));
    if (only && !Object.hasOwn(given, '$eq')) continue;
    const value = only ? given.$eq : given;
    const path = key.split('.');
    const field = M.schema.path(key) ?? M.fields.get(key);
    if (value === null || value === undefined) continue;
    if (field?.kind !== 'scalar') throw new Error(`An upsert cannot start from ${key}`);
    set(path, castScalar(field, value, key));
  }
  const get = (path) => path.reduce((at, p) => at?.[p], values);
  for (const x of [...ops.get('$setOnInsert'), ...ops.get('$set')]) {
    checked(x.top, x.path);
    if (x.path.some((p) => ['__proto__', 'constructor', 'prototype'].includes(p))) throw new Error(`Unsupported name in ${x.key}`);
    const v = cast(x);
    set(x.path, v === null || x.field.kind === 'scalar' ? v : plain(x.field, v));
  }
  for (const x of ops.get('$inc')) set(x.path, (get(x.path) ?? defaultFor(x.field) ?? 0) + amount(x));
  for (const op of ['$push', '$addToSet']) {
    for (const x of ops.get(op)) {
      const list = [...(get(x.path) ?? defaultFor(x.field) ?? [])];
      for (const v of plain(x.field, newItems(x))) if (op === '$push' || !list.some((y) => JSON.stringify(y) === JSON.stringify(v))) list.push(v);
      set(x.path, list);
    }
  }
  return values;
}
