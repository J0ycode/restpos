import { CastError, castScalar, castValue, isJson, isPlain, toColumn } from './schema.js';

export const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const literal = (s) => `'${s.replaceAll("'", "''")}'`;
/** Pushes a value and returns its placeholder. */
export const bind = (params, value, type) => `$${params.push(value)}::${type}`;

const COMPARE = new Map([['$gt', '>'], ['$gte', '>='], ['$lt', '<'], ['$lte', '<=']]);
const PARAM = { string: 'text', id: 'text', number: 'float8', boolean: 'boolean', date: 'timestamptz' };
const TYPEOF = { string: 'string', id: 'string', date: 'string', number: 'number', boolean: 'boolean' };
const MONGO_TYPES = { string: ['string', 'id'], objectId: ['id'], number: ['number'], double: ['number'], bool: ['boolean'], date: ['date'], array: ['array'], object: ['object'] };
const not = (x) => `(${x}) IS NOT TRUE`;
const any = (list) => (list.length === 1 ? list[0] : `(${list.join(' OR ')})`);
const all = (list) => (list.length ? list.join(' AND ') : 'TRUE');

/* A path that is indexed inside an array. The filter must use the same text as the index, or PostgreSQL cannot use it. */
const inside = (path) => literal(`$[*]${path.map((p) => `."${p}"`).join('')}`);
export const valuesOf = (column, path) => (path.length ? `jsonb_path_query_array(${column}, ${inside(path)})` : column);
export const hasAny = (column, path) => `jsonb_path_exists(${column}, ${inside(path)})`;

const isOperators = (v) => isPlain(v) && Object.keys(v).some((k) => k.startsWith('$'));
/** One condition as a list of operators. A bare value means equal to it. */
function operators(value, name) {
  if (value instanceof RegExp) return [['$regex', value]];
  if (!isOperators(value)) return [['$eq', value]];
  const list = Object.entries(value);
  const wrong = list.find(([k]) => !k.startsWith('$'));
  if (wrong) throw new Error(`Cannot mix operators and fields in the filter on ${name}`);
  return list;
}

/** What a value inside JSON would be, for a field without a fixed type. */
const guess = (v) => ({ kind: 'scalar', options: {}, type: v instanceof Date ? 'date' : ['number', 'boolean'].includes(typeof v) ? typeof v : 'string' });
const listOf = (value, op, name) => {
  if (!Array.isArray(value)) throw new Error(`${op} on ${name} needs a list`);
  return value;
};

/** Tests on one stored value. e is SQL for it: a typed column, or JSON when json is true. */
function test(e, field, op, value, params, name, json) {
  const present = json ? `COALESCE(${e}, 'null') <> 'null'` : `${e} IS NOT NULL`;
  if (op === '$exists') return value ? present : not(present);
  if (op === '$type') {
    if (!Object.hasOwn(MONGO_TYPES, value)) throw new Error(`Unsupported $type ${value} on ${name}`);
    if (field.type === 'mixed') return `COALESCE(jsonb_typeof(${e}) = ${literal(value === 'bool' ? 'boolean' : value)}, FALSE)`;
    return MONGO_TYPES[value].includes(field.type ?? field.kind) ? present : 'FALSE';
  }
  if (op === '$ne') return not(test(e, field, '$eq', value, params, name, json));
  if (op === '$nin') return not(test(e, field, '$in', value, params, name, json));
  if (field.kind !== 'scalar') {
    if (op === '$eq' && (value === null || value === undefined)) return not(present);
    throw new Error(`${op} cannot compare the whole of ${name}`);
  }
  const typed = (v) => (field.type === 'mixed' ? guess(v) : field);
  const read = (type) => {
    if (!json) return e;
    if (type === 'boolean' || type === 'number') return `CASE WHEN jsonb_typeof(${e}) = '${TYPEOF[type]}' THEN (${e})::${PARAM[type]} END`;
    return `(CASE WHEN jsonb_typeof(${e}) = 'string' THEN ${e} #>> '{}' END) COLLATE "C"`;
  };
  const give = (type, v) => (json && type === 'date' ? bind(params, v.toISOString(), 'text') : bind(params, v, PARAM[type]));
  const cast = (v) => {
    const f = typed(v);
    if (f.type === 'buffer' || (v && typeof v === 'object' && !(v instanceof Date) && f.type !== 'id')) throw new CastError(f.type, v, name);
    return [f.type, castScalar(f, v, name)];
  };
  if (op === '$eq') {
    const [type, v] = cast(value);
    return v === null || v === undefined ? not(present) : `${read(type)} = ${give(type, v)}`;
  }
  if (op === '$in') {
    const list = listOf(value, op, name).map(cast);
    const parts = [];
    for (const [type, group] of Map.groupBy(list.filter(([, v]) => v !== null && v !== undefined), ([t]) => t)) {
      parts.push(`${read(type)} = ANY(${bind(params, group.map(([, v]) => (json && type === 'date' ? v.toISOString() : v)), `${json && type === 'date' ? 'text' : PARAM[type]}[]`)})`);
    }
    if (list.some(([, v]) => v === null || v === undefined)) parts.push(not(present));
    return parts.length ? any(parts) : 'FALSE';
  }
  if (COMPARE.has(op)) {
    const [type, v] = cast(value);
    if (v === null || v === undefined) throw new Error(`${op} on ${name} needs a value`);
    if (type === 'boolean') throw new Error(`${op} is not supported on ${name}`);
    return `${read(type)} ${COMPARE.get(op)} ${give(type, v)}`;
  }
  if (op === '$regex') {
    const f = typed('');
    if (!['string', 'id'].includes(f.type)) throw new Error(`$regex is not supported on ${name}`);
    const text = value instanceof RegExp ? value.source : value;
    const flags = value instanceof RegExp ? value.flags : '';
    if (typeof text !== 'string' || !['', 'i'].includes(flags)) throw new Error(`Unsupported $regex on ${name}`);
    return `${read('string')} ${flags ? '~*' : '~'} ${bind(params, text, 'text')}`;
  }
  throw new Error(`Unsupported operator ${op} on ${name}`);
}

/** True when any item of an array passes. Each level inside another needs its own name. */
const each = (e, body) => {
  const v = `e${Number(/\be(\d+)\.v\b/.exec(e)?.[1] ?? 0) + 1}`;
  return `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${e}) = 'array' THEN ${e} END) AS ${v}(v) WHERE ${body(`${v}.v`)})`;
};

/** One operator on a path inside JSON. As in MongoDB, a path through an array matches when any item does. */
function inJson(e, field, path, op, value, params, name) {
  if (op === '$ne') return not(inJson(e, field, path, '$eq', value, params, name));
  if (op === '$nin') return not(inJson(e, field, path, '$in', value, params, name));
  if (op === '$exists' && !value) return not(inJson(e, field, path, '$exists', true, params, name));
  if (path.length) {
    const [key, ...rest] = path;
    if (field.kind === 'array') {
      if (/^\d{1,6}$/.test(key)) return inJson(`(${e} -> ${Number(key)})`, field.of, rest, op, value, params, name);
      if (op === '$eq' && (value === null || value === undefined)) return `(${not(`jsonb_typeof(${e}) = 'array'`)} OR ${each(e, (v) => inJson(v, field.of, path, op, value, params, name))})`;
      return each(e, (v) => inJson(v, field.of, path, op, value, params, name));
    }
    if (field.type === 'mixed') return inJson(`(${e} -> ${bind(params, key, 'text')})`, field, rest, op, value, params, name);
    return inJson(`(${e} -> ${literal(key)})`, field.fields.get(key), rest, op, value, params, name);
  }
  if (op === '$size') {
    if (field.kind !== 'array' || !Number.isInteger(value)) throw new Error(`Unsupported $size on ${name}`);
    return `COALESCE(CASE WHEN jsonb_typeof(${e}) = 'array' THEN jsonb_array_length(${e}) END = ${bind(params, value, 'int')}, FALSE)`;
  }
  if (op === '$elemMatch') {
    if (field.kind !== 'array') throw new Error(`$elemMatch needs a list: ${name}`);
    return each(e, (v) => item(v, field.of, value, params, name));
  }
  if (field.kind === 'array') {
    if (['$exists', '$type'].includes(op)) return test(e, field, op, value, params, name, true);
    if (op === '$eq' && Array.isArray(value)) return `${e} = ${bind(params, toColumn(field, castValue(field, value, name)), 'jsonb')}`;
    if (op === '$eq' && (value === null || value === undefined)) return test(e, field, op, value, params, name, true);
    return each(e, (v) => test(v, field.of, op, value, params, name, true));
  }
  return test(e, field, op, value, params, name, true);
}
/** All conditions on one item of an array, for $elemMatch and $pull. */
export function item(e, field, filter, params, name) {
  if (isOperators(filter) || !isPlain(filter)) return all(operators(filter, name).map(([op, v]) => inJson(e, field, [], op, v, params, name)));
  if (field.kind !== 'object') throw new Error(`${name} does not hold records`);
  return all(Object.entries(filter).flatMap(([key, value]) => {
    const path = key.split('.');
    known(field, path, `${name}.${key}`);
    return operators(value, name).map(([op, v]) => inJson(e, field, path, op, v, params, `${name}.${key}`));
  }));
}

/** Follows a dotted path and throws when the schema does not have it. */
export function known(field, path, name) {
  let at = field;
  for (const part of path) {
    if (at.kind === 'array') {
      if (/^\d{1,6}$/.test(part)) {
        at = at.of;
        continue;
      }
      at = at.of;
    }
    if (at.type === 'mixed') return at;
    at = at.kind === 'object' ? at.fields.get(part) : undefined;
    if (!at) throw new Error(`Unknown field ${name}`);
  }
  return at;
}

/** The exact JSON to look for with @>, so a GIN index can find it. Null when the path has a position in it. */
function contains(field, path, value) {
  if (!path.length) return field.kind === 'array' ? [contains(field.of, path, value)] : value;
  if (field.kind === 'array') return /^\d+$/.test(path[0]) ? null : [contains(field.of, path, value)];
  return { [path[0]]: contains(field.fields.get(path[0]), path.slice(1), value) };
}
function indexed(M, field, column, path, op, value, params, name) {
  const top = name.split('.')[0];
  const listed = M.arrayPaths.has(name);
  const leaf = known(field, path, name);
  const end = leaf.kind === 'array' ? leaf.of : leaf;
  if (field.kind !== 'array' || end.kind !== 'scalar' || end.type === 'mixed' || path.some((p) => /^\d+$/.test(p))) return null;
  const wanted = op === '$eq' ? [value] : op === '$in' && Array.isArray(value) ? value : null;
  if (!wanted) return listed && end.type === 'date' && COMPARE.has(op) ? hasAny(column, path) : null;
  if (!wanted.length || wanted.some((v) => v === null || v === undefined || Array.isArray(v) || (typeof v === 'object' && !(v instanceof Date) && end.type !== 'id'))) return null;
  const json = wanted.map((v) => JSON.stringify(listed ? [castScalar(end, v, name)] : contains(M.fields.get(top), path, castScalar(end, v, name))));
  const e = listed ? valuesOf(column, path) : column;
  return json.length === 1 ? `${e} @> ${bind(params, json[0], 'jsonb')}` : `${e} @> ANY(${bind(params, json, 'jsonb[]')})`;
}

function condition(M, key, value, params, at) {
  const path = key.split('.');
  const top = path.shift();
  const field = M.fields.get(top);
  if (!field) throw new Error(`Unknown field ${key} in a filter on ${M.modelName}`);
  known(field, path, key);
  const column = at + quote(top);
  return operators(value, key).map(([op, v]) => {
    if (!isJson(field)) {
      if (path.length) throw new Error(`Unknown field ${key} in a filter on ${M.modelName}`);
      return test(column, field, op, v, params, key, false);
    }
    const quick = indexed(M, field, column, path, op, v, params, key);
    // Containment alone decides equality. For a range it only narrows the rows down.
    if (quick && !COMPARE.has(op)) return quick;
    const full = inJson(column, field, path, op, v, params, key);
    return quick ? `(${quick} AND ${full})` : full;
  });
}

const EXPR = new Map([...COMPARE, ['$eq', '='], ['$ne', '<>']]);
/** Compares two number fields of the same row, or one with a number. An absent number sorts below all others. */
function expression(M, expr, params, at) {
  const [[op, sides] = [], ...more] = isPlain(expr) ? Object.entries(expr) : [];
  if (more.length || !EXPR.has(op) || !Array.isArray(sides) || sides.length !== 2) throw new Error('Unsupported $expr');
  const [a, b] = sides.map((side) => {
    if (typeof side === 'number') return bind(params, castScalar({ type: 'number' }, side, '$expr'), 'float8');
    const field = typeof side === 'string' && side.startsWith('$') ? M.fields.get(side.slice(1)) : undefined;
    if (field?.type !== 'number') throw new Error('$expr compares number fields only');
    return `COALESCE(${at}${quote(side.slice(1))}, '-Infinity')`;
  });
  return `${a} ${EXPR.get(op)} ${b}`;
}

function compile(M, filter, params, at) {
  if (!isPlain(filter)) throw new Error(`A filter on ${M.modelName} must be an object`);
  return all(Object.entries(filter).flatMap(([key, value]) => {
    if (key === '$or' || key === '$and') {
      if (!Array.isArray(value) || !value.length) throw new Error(`${key} needs a list of filters`);
      return `(${value.map((f) => `(${compile(M, f, params, at)})`).join(key === '$or' ? ' OR ' : ' AND ')})`;
    }
    if (key === '$expr') return expression(M, value, params, at);
    if (key.startsWith('$')) throw new Error(`Unsupported operator ${key}`);
    return condition(M, key, value, params, at);
  }));
}
/** SQL for a MongoDB-style filter. Values go onto params, so the numbering carries on from what is already there. */
export function where(M, filter = {}, params, alias = '') {
  if (!Array.isArray(params)) throw new Error('where needs the list of parameters');
  if (alias && !/^[A-Za-z_]\w*$/.test(alias)) throw new Error('Invalid alias');
  return `(${compile(M, filter ?? {}, params, alias ? `${alias}.` : '')})`;
}
