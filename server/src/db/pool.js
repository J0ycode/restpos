import pg from 'pg';

const MAX = 16;
// Some connections stay free for queries outside a transaction. Otherwise transactions waiting for such a query could take them all and stop for good.
const MAX_TRANSACTIONS = 12;
const TRIES = 60;
const { builtins } = pg.types;
const INT8_LIST = 1016;
const NUMERIC_LIST = 1231;
const toNumbers = (parse) => (v) => parse(v).map((n) => (n === null ? null : Number(n)));
const parsers = new Map([
  [builtins.INT8, Number], [builtins.NUMERIC, Number],
  [INT8_LIST, toNumbers(pg.types.getTypeParser(INT8_LIST))], [NUMERIC_LIST, toNumbers(pg.types.getTypeParser(NUMERIC_LIST))],
]);
const types = { getTypeParser: (oid, format) => (format !== 'binary' && parsers.get(oid)) || pg.types.getTypeParser(oid, format) };

let pool = null;
let connectedTo = '';

/**
 * An encrypted connection always checks the server's certificate. Without that, someone in between could read everything.
 * The driver plans to drop the check for these modes, so the strict one is named here. Only uselibpqcompat=true in the URL turns it off.
 */
export function readUrl(url) {
  const u = new URL(url);
  if (['prefer', 'require', 'verify-ca'].includes(u.searchParams.get('sslmode')) && u.searchParams.get('uselibpqcompat') !== 'true') u.searchParams.set('sslmode', 'verify-full');
  return u.href;
}
const REFUSED = /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(VERIFY|GET)_\w+|CERT_\w+)$/;
const WRONG_HOST = 'ERR_TLS_CERT_ALTNAME_INVALID';
/** Says what to do when the database server's certificate is not trusted. */
export function certificateHint(e) {
  if (e?.code !== WRONG_HOST && !REFUSED.test(e?.code)) return e;
  const advice = e.code === WRONG_HOST ? 'Use the host name your provider gives in DATABASE_URL.' : 'If your provider uses its own certificate authority, download its CA certificate and add sslrootcert=/path/to/ca.pem to DATABASE_URL.';
  const message = `The database server's certificate was refused (${e.message}). ${advice}`;
  return Object.assign(new Error(message, { cause: e }), { code: e.code });
}
export async function connect(url, { timeout = 5000 } = {}) {
  if (pool) {
    if (connectedTo === url) return;
    throw new Error('Already connected to another database');
  }
  const next = new pg.Pool({ connectionString: readUrl(url), max: MAX, types, connectionTimeoutMillis: timeout, idleTimeoutMillis: 30000, keepAlive: true });
  // A connection that breaks while idle is replaced on the next use. Without a listener it would end the process.
  next.on('error', (e) => console.error('Database connection lost:', e.message));
  next.on('connect', (client) => client.on('error', () => {}));
  try {
    const { rows } = await next.query("SELECT current_setting('server_version_num')::int AS v");
    if (rows[0].v < 150000) throw new Error('PostgreSQL 15 or newer is needed');
  } catch (e) {
    await next.end();
    throw certificateHint(e);
  }
  // Under load a request may wait for a free connection longer than for the first one.
  next.options.connectionTimeoutMillis = Math.max(timeout, 15000);
  pool = next;
  connectedTo = url;
}
export async function disconnect() {
  const old = pool;
  pool = null;
  connectedTo = '';
  await old?.end();
}
function live() {
  if (!pool) throw new Error('The database is not connected');
  return pool;
}

/* ---- errors ---- */
/** Unique index or constraint name -> its columns, for every registered model. */
export const uniqueFields = new Map();
function explain(e) {
  if (e?.code === '23505' && !e.fields) e.fields = uniqueFields.get(e.constraint) ?? [...(/^Key \((.*?)\)=/.exec(e.detail ?? '')?.[1] ?? '').matchAll(/"([^"]+)"|(\w+)/g)].map((m) => m[1] ?? m[2]);
  return e;
}
export const isDuplicate = (e, field) => e?.code === '23505' && (field === undefined || !!e.fields?.includes(field));
// Another transaction changed the same rows first, or each waited for the other.
const RETRY = ['40001', '40P01'];

/* ---- queries ---- */
class Session {
  constructor(client) {
    this.client = client;
    this.last = Promise.resolve();
    this.error = null;
    this.over = false;
    this.undo = [];
  }

  /** One at a time, so calls made together with Promise.all share the connection safely. */
  query(text, params) {
    if (this.over) return Promise.reject(new Error('This transaction is already over'));
    const run = this.last.then(() => this.client.query(text, params));
    this.last = run.catch((e) => { this.error ??= e; });
    return run;
  }
}
/** Runs SQL and gives the driver's result: rows and rowCount. */
export async function query(text, params = [], session = null) {
  if (session && !(session instanceof Session)) throw new Error('This is not a transaction session');
  try {
    return await (session ?? live()).query(text, params);
  } catch (e) {
    throw explain(e);
  }
}
export async function sql(text, params = [], session = null) {
  const r = await query(text, params, session);
  return Array.isArray(r) ? r.at(-1).rows : r.rows;
}

/* ---- transactions ---- */
let running = 0;
const waiting = [];
async function takeTurn() {
  if (running < MAX_TRANSACTIONS) running += 1;
  else await new Promise((go) => waiting.push(go));
}
function endTurn() {
  if (waiting.length) waiting.shift()();
  else running -= 1;
}
async function attempt(fn) {
  await takeTurn();
  let client;
  let broken;
  try {
    client = await live().connect();
    const session = new Session(client);
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      let out;
      let thrown = null;
      try {
        out = await fn(session);
      } catch (error) {
        thrown = { error };
      }
      // Queries that fn started but did not wait for must finish before the transaction ends.
      session.over = true;
      await session.last;
      // After a failed query PostgreSQL drops the whole transaction, even when fn caught the error.
      if (thrown && !RETRY.includes(session.error?.code)) throw thrown.error;
      if (session.error) throw session.error;
      await client.query('COMMIT');
      return out;
    } catch (e) {
      session.over = true;
      await client.query('ROLLBACK').catch((x) => { broken = x; });
      session.undo.reverse().forEach((f) => f());
      throw e;
    }
  } finally {
    client?.release(broken);
    endTurn();
  }
}
/** Runs fn in one transaction on a fixed picture of the data. All of fn runs again when another transaction changed the same rows first. */
export async function transaction(fn) {
  for (let n = 1; ; n++) {
    try {
      return await attempt(fn);
    } catch (e) {
      if (!RETRY.includes(e?.code) || n >= TRIES) throw explain(e);
      await new Promise((r) => setTimeout(r, Math.random() * Math.min(200, 5 * 2 ** n)));
    }
  }
}
