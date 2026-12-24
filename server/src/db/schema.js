import { randomBytes } from 'node:crypto';

const ObjectId = Object.freeze({ type: 'id' });
const Mixed = Object.freeze({ type: 'mixed' });
const TYPES = new Map([[String, 'string'], [Number, 'number'], [Boolean, 'boolean'], [Date, 'date'], [Buffer, 'buffer'], [ObjectId, 'id'], [Mixed, 'mixed']]);
export const SQL_TYPES = { string: 'text', id: 'text', number: 'double precision', boolean: 'boolean', date: 'timestamp(3) with time zone', buffer: 'bytea', json: 'jsonb' };
const OPTIONS = ['type', 'ref', 'required', 'unique', 'index', 'default', 'enum', 'select', 'trim', 'lowercase', 'uppercase', 'expires'];

export const isPlain = (v) => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/* ---- errors ---- */
export class CastError extends Error {
  constructor(type, value, path) {
    super(`"${typeof value === 'object' ? 'an object' : String(value).slice(0, 60)}" is not a valid ${type} for ${path}`);
    this.name = 'CastError';
    this.path = path;
  }
}
export class ValidationError extends Error {
  constructor(message, path) {
    super(message);
    this.name = 'ValidationError';
    this.path = path;
  }
}

/* ---- ids ---- */
const mine = randomBytes(5).toString('hex');
let second = 0;
let count = 0;
/** 24 hex digits: the second, this process, then a counter. Later ids always sort after earlier ones, even if the clock is set back. */
export function newId() {
  second = Math.max(second, Math.floor(Date.now() / 1000));
  count += 1;
  if (count > 0xffffff) {
    count = 0;
    second += 1;
  }
  return second.toString(16).padStart(8, '0') + mine + count.toString(16).padStart(6, '0');
}

/* ---- casting single values ---- */
const YES = new Set([true, 'true', 1, '1', 'yes']);
const NO = new Set([false, 'false', 0, '0', 'no']);
/** PostgreSQL cannot store a NUL or half a surrogate pair, so neither may reach it. */
export const cleanText = (s) => (/[\0\ud800-\udfff]/.test(s) ? s.replaceAll('\0', '').toWellFormed() : s);

/** Turns a value into the type of a field, or throws. null and undefined pass through. */
export function castScalar(field, value, path) {
  if (value === null || value === undefined) return value;
  switch (field.type) {
    case 'string': {
      if (!['string', 'number', 'boolean', 'bigint'].includes(typeof value)) throw new CastError('text', value, path);
      let s = cleanText(String(value));
      if (field.trim) s = s.trim();
      if (field.lowercase) s = s.toLowerCase();
      return field.uppercase ? s.toUpperCase() : s;
    }
    case 'id': {
      const id = typeof value === 'object' ? value._id : value;
      if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) throw new CastError('id', value, path);
      return id.toLowerCase();
    }
    case 'number': {
      if (value === '') return null;
      const n = ['number', 'string', 'boolean'].includes(typeof value) ? Number(value) : NaN;
      if (!Number.isFinite(n) || (typeof value === 'string' && !value.trim())) throw new CastError('number', value, path);
      // Turns -0 into 0.
      return n + 0;
    }
    case 'boolean':
      if (YES.has(value)) return true;
      if (NO.has(value)) return false;
      throw new CastError('boolean', value, path);
    case 'date': {
      if (value === '') return null;
      const d = value instanceof Date || ['number', 'string'].includes(typeof value) ? new Date(value) : new Date(NaN);
      if (Number.isNaN(d.getTime())) throw new CastError('date', value, path);
      return d;
    }
    case 'buffer':
      if (value instanceof Uint8Array) return Buffer.isBuffer(value) ? value : Buffer.from(value);
      throw new CastError('buffer', value, path);
    default:
      return checkMixed(value, path);
  }
}
function checkMixed(value, path) {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new CastError('number', value, path);
  if (value && typeof value === 'object') for (const v of Object.values(value)) checkMixed(v, path);
  return value;
}

/* ---- schema ---- */
function readField(def, path) {
  if (def instanceof Schema) return { kind: 'object', fields: def.fields, sub: true, hasId: true, options: {} };
  if (Array.isArray(def)) return readArray(def, {}, path);
  if (TYPES.has(def)) return { kind: 'scalar', type: TYPES.get(def), options: {} };
  if (!isPlain(def)) throw new Error(`Unsupported type for ${path}`);
  // { type: String } is a field with options. { type: { type: String } } is an object with a field called type.
  if (def.type && !(isPlain(def.type) && def.type.type && !TYPES.has(def.type))) {
    const unknown = Object.keys(def).find((k) => !OPTIONS.includes(k));
    if (unknown) throw new Error(`Unsupported option ${unknown} for ${path}`);
    const { type, ...options } = def;
    const field = Array.isArray(type) ? readArray(type, options, path) : readField(type, path);
    if (field.kind === 'object') throw new Error(`Unsupported type for ${path}`);
    return { ...field, options, ref: options.ref, enum: options.enum, trim: options.trim, lowercase: options.lowercase, uppercase: options.uppercase };
  }
  return { kind: 'object', fields: readFields(def, path), sub: false, hasId: false, options: {} };
}
function readArray(def, options, path) {
  if (def.length !== 1) throw new Error(`An array needs one type: ${path}`);
  const [one] = def;
  let of;
  if (isPlain(one) && !TYPES.has(one) && !(one.type && !(isPlain(one.type) && one.type.type && !TYPES.has(one.type)))) {
    const { _id, ...rest } = one;
    if (_id !== undefined && _id !== false) throw new Error(`Unsupported _id for ${path}`);
    of = { kind: 'object', fields: readFields(rest, path), sub: true, hasId: _id !== false, options: {} };
  } else of = readField(one, path);
  if (of.kind === 'object' && of.hasId && !of.fields.has('_id')) of = { ...of, fields: new Map([['_id', idField()], ...of.fields]) };
  if (of.type === 'buffer') throw new Error(`Unsupported type for ${path}`);
  return { kind: 'array', of, options };
}
const idField = () => ({ kind: 'scalar', type: 'id', options: { default: newId } });
function readFields(def, path = '') {
  const fields = new Map();
  for (const [k, v] of Object.entries(def)) {
    if (!/^[A-Za-z_]\w*$/.test(k)) throw new Error(`Unsupported field name ${path}.${k}`);
    fields.set(k, readField(v, path ? `${path}.${k}` : k));
  }
  return fields;
}

export class Schema {
  static Types = { ObjectId, Mixed };

  constructor(def, options = {}) {
    const unknown = Object.keys(options).find((k) => k !== 'timestamps');
    if (unknown) throw new Error(`Unsupported schema option ${unknown}`);
    this.fields = readFields(def);
    this.timestamps = !!options.timestamps;
    if (this.timestamps) for (const k of ['createdAt', 'updatedAt']) if (!this.fields.has(k)) this.fields.set(k, { kind: 'scalar', type: 'date', options: {} });
    this.indexes = [];
    for (const [k, f] of this.fields) {
      const { unique, index, expires } = f.options;
      if (unique) this.index({ [k]: 1 }, { unique: true });
      else if (expires !== undefined) this.index({ [k]: 1 }, { expireAfterSeconds: expires });
      else if (index) this.index({ [k]: 1 }, isPlain(index) ? index : {});
    }
  }

  index(keys, options = {}) {
    const unknown = Object.keys(options).find((k) => !['unique', 'partialFilterExpression', 'expireAfterSeconds'].includes(k));
    if (unknown) throw new Error(`Unsupported index option ${unknown}`);
    this.indexes.push({ keys, options });
    return this;
  }

  /** The field at a dotted path, or undefined. */
  path(name) {
    let at = { kind: 'object', fields: this.fields };
    for (const part of name.split('.')) {
      if (at?.kind === 'array') at = at.of;
      at = at?.kind === 'object' ? at.fields.get(part) : undefined;
    }
    return at;
  }
}
export const isJson = (field) => field.kind !== 'scalar' || field.type === 'mixed';
export const sqlType = (field) => SQL_TYPES[isJson(field) ? 'json' : field.type];

/* ---- objects and arrays inside a document ---- */
export const FIELD = Symbol('field');
export const hide = (target, props) => {
  for (const [k, value] of Object.entries(props)) Object.defineProperty(target, k, { value, writable: true, configurable: true, enumerable: false });
  return target;
};
/** Setting a known field casts it. Anything else is kept on the object but never saved. */
export const handler = {
  set(target, key, value) {
    const field = typeof key === 'string' ? target[FIELD].fields.get(key) : undefined;
    if (field) put(target, key, field, castValue(field, value, key, field.kind !== 'object'));
    else Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false });
    return true;
  },
};
export function put(target, key, field, value) {
  if (value === undefined) delete target[key];
  else Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: true });
}

function objectOf(field, value, path, defaults) {
  const target = {};
  Object.defineProperty(target, FIELD, { value: field });
  const own = () => plain(field, target);
  hide(target, { toObject: own, toJSON: own });
  fill(target, field, value, path, defaults);
  return new Proxy(target, handler);
}
/** Casts every known field of value onto target. Unknown keys are dropped. */
export function fill(target, field, value, path = '', defaults = true, only = null) {
  for (const [k, f] of field.fields) {
    if (only && !only(k)) continue;
    const given = value && Object.hasOwn(value, k) ? value[k] : undefined;
    const at = path ? `${path}.${k}` : k;
    let v = given === undefined && defaults ? defaultFor(f) : given;
    if (f.kind === 'object') v = given === null || given === undefined ? objectOf(f, null, at, defaults) : castValue(f, given, at, defaults);
    else v = castValue(f, v, at, defaults);
    put(target, k, f, v);
  }
}
export function defaultFor(field) {
  if (Object.hasOwn(field.options, 'default')) {
    const d = field.options.default;
    return typeof d === 'function' ? d() : structuredClone(d);
  }
  return field.kind === 'array' ? [] : undefined;
}

const listMethods = {
  id(id) {
    return this.find((x) => String(x._id) === String(id)) ?? null;
  },
  pull(id) {
    for (let i = this.length - 1; i >= 0; i--) if (String(this[i]._id ?? this[i]) === String(id?._id ?? id)) Array.prototype.splice.call(this, i, 1);
    return this;
  },
  push(...items) {
    return Array.prototype.push.apply(this, castItems(this, items));
  },
  unshift(...items) {
    return Array.prototype.unshift.apply(this, castItems(this, items));
  },
  splice(...args) {
    return Array.prototype.splice.call(this, ...args.slice(0, 2), ...castItems(this, args.slice(2)));
  },
  toObject() {
    return plain(this[FIELD], this);
  },
};
const castItems = (list, items) => items.map((v) => castValue(list[FIELD].of, v, 'item'));
function arrayOf(field, value, path, defaults) {
  // A single value stands for a list of one, as it always did.
  const list = (Array.isArray(value) ? value : [value]).map((v) => castValue(field.of, v, path, defaults));
  Object.defineProperty(list, FIELD, { value: field });
  return hide(list, listMethods);
}

/** Casts a whole value: objects get their fields, arrays their items. An object set on a document replaces the old one, so it gets no defaults. */
export function castValue(field, value, path, defaults = true) {
  if (field.kind === 'scalar') return castScalar(field, value, path);
  if (field.kind === 'array') {
    if (value === undefined || value === null) return undefined;
    return value[FIELD] === field ? value : arrayOf(field, value, path, defaults);
  }
  if (value === undefined || value === null) {
    if (field.sub) throw new CastError('record', value, path);
    return objectOf(field, null, path, false);
  }
  if (value[FIELD] === field) return value;
  if (typeof value !== 'object' || Array.isArray(value) || value instanceof Date) throw new CastError('record', value, path);
  return objectOf(field, value, path, defaults);
}
/** Items put straight into an array, as in list[0] = x, are cast here before a save. */
export function settle(field, value, path) {
  if (value === undefined || value === null) return;
  if (field.kind === 'array') {
    for (let i = 0; i < value.length; i++) {
      value[i] = castValue(field.of, value[i], path);
      settle(field.of, value[i], path);
    }
  } else if (field.kind === 'object') for (const [k, f] of field.fields) settle(f, value[k], `${path}.${k}`);
  else if (field.type === 'mixed') checkMixed(value, path);
}

/* ---- plain copies ---- */
const isEmpty = (v) => isPlain(v) && !Object.keys(v).length;
const copyMixed = (v) => {
  if (Array.isArray(v)) return v.map(copyMixed);
  if (!isPlain(v)) return v?.toObject ? v.toObject() : v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, copyMixed(x)]).filter(([, x]) => !isEmpty(x)));
};
/** A copy without any document behaviour. Empty objects are left out, as they are when stored. */
export function plain(field, value) {
  if (value === undefined || value === null) return value;
  if (field.kind === 'array') return Array.from(value, (v) => plain(field.of, v));
  if (field.kind === 'scalar') return field.type === 'mixed' ? copyMixed(value) : field.type === 'date' ? new Date(value) : value;
  const out = {};
  for (const [k, f] of field.fields) {
    const v = plain(f, value[k]);
    if (v !== undefined && !((f.kind === 'object' || f.type === 'mixed') && isEmpty(v))) out[k] = v;
  }
  return out;
}

/* ---- to and from the database ---- */
const cleanJson = (_k, v) => (typeof v === 'string' ? cleanText(v) : v);
/** What a column stores. JSON columns are text here, so the driver never turns an array into a PostgreSQL array. */
export function toColumn(field, value) {
  if (value === undefined || value === null) return null;
  if (!isJson(field)) return value;
  const v = plain(field, value);
  return isEmpty(v) && field.kind !== 'array' ? null : JSON.stringify(v, cleanJson);
}
/** Dates inside JSON are text. This makes them dates again and puts keys back in the order of the schema. */
export function fromColumn(field, value) {
  if (value === undefined || value === null) return value;
  if (field.kind === 'array') return Array.isArray(value) ? value.map((v) => fromColumn(field.of, v)) : value;
  if (field.kind === 'scalar') return field.type === 'date' ? new Date(value) : value;
  const out = {};
  for (const [k, f] of field.fields) if (Object.hasOwn(value, k) && value[k] !== undefined) out[k] = fromColumn(f, value[k]);
  return out;
}

/* ---- checks before a write ---- */
export function validate(field, value, path) {
  const absent = value === undefined || value === null || (value === '' && field.type === 'string');
  if (field.options.required && absent) throw new ValidationError(`${path} is required`, path);
  if (value === undefined || value === null) return;
  if (field.enum && !field.enum.includes(value)) throw new ValidationError(`"${value}" is not allowed for ${path}`, path);
  if (field.kind === 'array') for (const v of value) validate(field.of, v, path);
  else if (field.kind === 'object') for (const [k, f] of field.fields) validate(f, value[k], `${path}.${k}`);
}
