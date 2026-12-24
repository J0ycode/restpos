import { createHash } from 'node:crypto';
import { hasAny, quote, valuesOf } from './filter.js';
import { query, sql, transaction, uniqueFields } from './pool.js';
import { isJson, isPlain, sqlType } from './schema.js';

const columnType = (field) => (sqlType(field) === 'text' ? 'text COLLATE "C"' : sqlType(field));
/** Names carry a hash of what they stand for, so a changed index gets a new name, and stay within PostgreSQL's 63 characters. */
const nameFor = (table, columns, made) => `${`${table}_${columns.join('_')}`.replace(/\W/g, '_').slice(0, 50)}_${createHash('sha256').update(made).digest('hex').slice(0, 8)}`;

function condition(M, filter) {
  if (!filter) return '';
  return ` WHERE ${Object.entries(filter).map(([k, v]) => {
    const field = M.fields.get(k);
    if (!field) throw new Error(`Unknown field ${k} in an index on ${M.modelName}`);
    if (v === true && field.type === 'boolean') return `${quote(k)} = TRUE`;
    if (isPlain(v) && Object.keys(v).length === 1 && (v.$exists === true || (v.$type === 'string' && field.type === 'string'))) return `${quote(k)} IS NOT NULL`;
    throw new Error(`Unsupported partial index on ${M.modelName}.${k}`);
  }).join(' AND ')}`;
}

/** Works out the PostgreSQL objects behind each index of a schema. */
export function planIndexes(M) {
  const table = quote(M.table);
  const plans = [];
  const add = (columns, body, unique = false) => {
    const name = nameFor(M.table, columns, body);
    if (plans.some((p) => p.name === name)) return;
    plans.push({ name, sql: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quote(name)} ON ${table} ${body}` });
    if (unique) uniqueFields.set(name, columns);
  };
  uniqueFields.set(`${M.table}_pkey`, ['_id']);
  for (const { keys, options } of M.schema.indexes) {
    const names = Object.keys(keys);
    const inArray = names.filter((k) => M.fields.get(k.split('.')[0])?.kind === 'array');
    const plainKeys = names.filter((k) => !inArray.includes(k));
    for (const k of plainKeys) if (!M.fields.get(k) || isJson(M.fields.get(k))) throw new Error(`Cannot index ${M.modelName}.${k}`);
    if (options.expireAfterSeconds !== undefined) M.expiry.push({ field: names[0], seconds: options.expireAfterSeconds });
    if (inArray.length) {
      if (inArray.length > 1) throw new Error(`An index can hold one list only: ${names}`);
      const [path] = inArray;
      const [column, ...rest] = path.split('.');
      const field = M.schema.path(path);
      const leaf = field?.kind === 'array' ? field.of : field;
      if (leaf?.kind !== 'scalar' || (field.kind === 'array' && rest.length)) throw new Error(`Cannot index ${M.modelName}.${path}`);
      M.arrayPaths.add(path);
      if (options.unique) {
        if (rest.length) throw new Error(`Cannot keep ${M.modelName}.${path} unique`);
        plans.push(keyTable(M, plainKeys, column));
      }
      if (leaf.type === 'date') add([...plainKeys, path], `(${[...plainKeys, '_id'].map(quote).join(', ')}) WHERE ${hasAny(quote(column), rest)}`);
      else add([path], `USING gin ((${valuesOf(quote(column), rest)}) jsonb_path_ops)`);
      continue;
    }
    // MongoDB sorts absent values first, and lets only one row leave out a unique value unless the index is partial.
    const list = names.map((k) => `${quote(k)} ${keys[k] < 0 ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}`).join(', ');
    add(names, `(${list})${options.unique && !options.partialFilterExpression ? ' NULLS NOT DISTINCT' : ''}${condition(M, options.partialFilterExpression)}`, !!options.unique);
  }
  return plans;
}

/**
 * PostgreSQL cannot keep the items of a list unique across rows. This table holds one row for each item, a real unique
 * constraint guards it, and triggers keep it in step whoever writes the main table. It also holds between open transactions.
 */
function keyTable(M, scope, column) {
  const main = quote(M.table);
  const side = quote(`${M.table}_${column}_keys`);
  const unique = `${M.table}_${column}_unique`;
  const trigger = `${M.table}_${column}_keep`;
  const list = [...scope.map(quote), '"key"', '"owner"'].join(', ');
  const items = (row) => `SELECT DISTINCT ${[...scope.map((s) => `${row}.${quote(s)}`), 'k.v', `${row}."_id"`].join(', ')}`;
  const same = [column, ...scope, '_id'].map((c) => `NEW.${quote(c)} IS NOT DISTINCT FROM OLD.${quote(c)}`).join(' AND ');
  uniqueFields.set(unique, [...scope, column]);
  return {
    name: trigger,
    sql: `
      CREATE TABLE IF NOT EXISTS ${side} (${scope.map((s) => `${quote(s)} ${columnType(M.fields.get(s))}, `).join('')}"key" text COLLATE "C" NOT NULL, "owner" text COLLATE "C" NOT NULL,
        CONSTRAINT ${quote(unique)} UNIQUE NULLS NOT DISTINCT (${[...scope.map(quote), '"key"'].join(', ')}));
      CREATE INDEX IF NOT EXISTS ${quote(`${M.table}_${column}_owner`)} ON ${side} ("owner");
      CREATE OR REPLACE FUNCTION ${quote(trigger)}() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF TG_OP = 'TRUNCATE' THEN
          DELETE FROM ${side};
          RETURN NULL;
        END IF;
        IF TG_OP = 'UPDATE' THEN
          IF ${same} THEN RETURN NULL; END IF;
        END IF;
        IF TG_OP <> 'INSERT' THEN DELETE FROM ${side} WHERE "owner" = OLD."_id"; END IF;
        IF TG_OP <> 'DELETE' THEN INSERT INTO ${side} (${list}) ${items('NEW')} FROM jsonb_array_elements_text(NEW.${quote(column)}) AS k(v); END IF;
        RETURN NULL;
      END $body$;
      DELETE FROM ${side};
      INSERT INTO ${side} (${list}) ${items('o')} FROM ${main} o CROSS JOIN LATERAL jsonb_array_elements_text(o.${quote(column)}) AS k(v);
      CREATE OR REPLACE TRIGGER ${quote(`${trigger}_all`)} AFTER TRUNCATE ON ${main} FOR EACH STATEMENT EXECUTE FUNCTION ${quote(trigger)}();
      CREATE OR REPLACE TRIGGER ${quote(trigger)} AFTER INSERT OR UPDATE OR DELETE ON ${main} FOR EACH ROW EXECUTE FUNCTION ${quote(trigger)}();`,
  };
}

/** Creates what is missing and leaves the rest alone, so a normal start takes no locks on the tables. */
export async function createTables(list) {
  await transaction(async (s) => {
    // Two servers that start together take turns. The lock ends with the transaction.
    await sql("SET TRANSACTION ISOLATION LEVEL READ COMMITTED; SELECT pg_advisory_xact_lock(hashtext('tablekart tables'))", [], s);
    const tables = list.map((M) => M.table);
    const columns = Map.groupBy(await sql(`SELECT c.relname::text AS t, a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND c.relname::text = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped`, [tables], s), (r) => r.t);
    const made = new Set((await sql(`SELECT indexname::text AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename::text = ANY($1::text[])
      UNION ALL SELECT t.tgname::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relname::text = ANY($1::text[])`, [tables], s)).map((r) => r.name));
    for (const M of list) {
      const have = columns.get(M.table);
      const define = ([k, f]) => `${quote(k)} ${columnType(f)}${k === '_id' ? ` CONSTRAINT ${quote(`${M.table}_pkey`)} PRIMARY KEY` : ''}`;
      if (!have) await sql(`CREATE TABLE ${quote(M.table)} (${[...M.fields].map(define).join(', ')})`, [], s);
      else {
        for (const [k, f] of M.fields) {
          const old = have.find((c) => c.name === k);
          if (!old) await sql(`ALTER TABLE ${quote(M.table)} ADD COLUMN ${define([k, f])}`, [], s);
          else if (old.type !== sqlType(f)) throw new Error(`Column ${M.table}.${k} is ${old.type}, but the schema needs ${sqlType(f)}`);
        }
      }
      for (const plan of M.plans) if (!made.has(plan.name)) await sql(plan.sql, [], s);
    }
  });
  for (const M of list) M.ready = true;
}

/** Drops rows whose time is up, as MongoDB's expiring indexes did. */
export async function dropExpired(list) {
  for (const M of list) {
    if (!M.ready) continue;
    for (const { field, seconds } of M.expiry) await query(`DELETE FROM ${quote(M.table)} WHERE ${quote(field)} < now() - make_interval(secs => $1)`, [seconds]);
  }
}
