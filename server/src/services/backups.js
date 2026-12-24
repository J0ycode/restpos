import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, pipeline as pipe } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip } from 'node:zlib';
import { init, models, sql, transaction } from '../db.js';
import { istDate } from '../lib.js';

const KEEP = 14;
const NAME = /^tablekart-\d{4}-\d{2}-\d{2}\.ndjson\.gz$/;
export const backupDir = () => process.env.BACKUP_DIR || fileURLToPath(new URL('../../../.data/backups', import.meta.url));

const tables = () => Object.values(models).map((m) => m.table).sort();
/** A big restaurant takes a while to copy, so limits meant for ordinary requests must not cut it short. */
const noTimeouts = async (session) => {
  for (const name of ['statement_timeout', 'idle_in_transaction_session_timeout']) await sql(`SET LOCAL ${name} = 0`, [], session);
};

/** The whole database as it was at one moment, one record per line. The last line proves the file is complete. */
async function* dump(session) {
  yield `${JSON.stringify({ tablekart: 2, at: new Date().toISOString() })}\n`;
  const counts = {};
  for (const c of tables()) {
    counts[c] = 0;
    // PostgreSQL writes each row as JSON itself, so nothing is rounded on the way. A cursor keeps big tables out of memory.
    await sql(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT row_to_json(backup_row)::text AS d FROM "${c}" AS backup_row`, [], session);
    for (;;) {
      const rows = await sql('FETCH 100 FROM backup_rows', [], session);
      if (!rows.length) break;
      counts[c] += rows.length;
      yield rows.map(({ d }) => `{"c":"${c}","d":${d}}\n`).join('');
    }
    await sql('CLOSE backup_rows', [], session);
  }
  yield `${JSON.stringify({ end: true, counts })}\n`;
}
export async function writeBackup(file) {
  await mkdir(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  try {
    await transaction(async (session) => {
      await noTimeouts(session);
      await sql("SET LOCAL TimeZone = 'UTC'", [], session);
      // The file holds sign-in hashes and guest phone numbers, so only this account may read it.
      await pipeline(Readable.from(dump(session)), createGzip(), createWriteStream(part, { mode: 0o600 }));
    });
    await rename(part, file);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
  return file;
}

/** readline also splits at U+2028, which a guest's note may contain, so lines are split here. */
async function* records(file) {
  const text = pipe(createReadStream(file), createGunzip(), () => {}).setEncoding('utf8');
  let rest = '';
  for await (const chunk of text) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) if (line) yield JSON.parse(line);
  }
  if (rest) yield JSON.parse(rest);
}
async function scan(file) {
  const counts = {};
  let head;
  let end;
  try {
    for await (const r of records(file)) {
      if (!head) {
        head = r;
        if (![1, 2].includes(head?.tablekart)) break;
      } else if (r.end) end = r;
      else counts[r.c] = (counts[r.c] || 0) + 1;
    }
  } catch (e) {
    // A file cut off in the middle ends in half a line or half a compressed block.
    if (!(e instanceof SyntaxError) && !String(e.code).startsWith('Z_')) throw e;
  }
  if (![1, 2].includes(head?.tablekart)) throw new Error('This is not a Tablekart backup');
  if (!end || Object.keys({ ...counts, ...end.counts }).some((c) => (counts[c] || 0) !== end.counts[c])) throw new Error('This backup is not complete');
  return { version: head.tablekart, at: head.at, counts: end.counts };
}
/** Reads the whole file first, so a cut-off one is refused before anything is touched. */
export async function checkBackup(file) {
  const { at, counts } = await scan(file);
  return { at, counts };
}

/* ---- backups from the MongoDB version (tablekart: 1) ---- */
const FROM_MONGO = {
  $oid: (v) => v,
  $date: (v) => new Date(typeof v === 'object' ? Number(v.$numberLong) : v).toISOString(),
  $numberInt: Number, $numberLong: Number, $numberDouble: Number,
  $binary: (v) => `\\x${Buffer.from(v.base64, 'base64').toString('hex')}`,
};
function plain(v) {
  // PostgreSQL text cannot hold the NUL character. MongoDB could, and nobody can see it.
  if (typeof v === 'string') return v.replaceAll('\0', '');
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(plain);
  const [key] = Object.keys(v);
  if (!key?.startsWith('$')) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  if (!Object.hasOwn(FROM_MONGO, key)) throw new Error(`This backup has a kind of value that cannot be read: ${key}`);
  return FROM_MONGO[key](v[key]);
}
/** Accounts from before login IDs signed in with an email. The part before the @ becomes the login ID. */
async function loginIdsFor(file) {
  const users = [];
  for await (const r of records(file)) if (r.c === 'users') users.push(plain(r.d));
  const taken = new Set(users.map((u) => u.loginId));
  const made = new Map();
  const old = users.filter((u) => u.loginId === undefined && typeof u.email === 'string');
  for (const u of old.sort((a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0))) {
    const start = u.email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 26);
    const base = start.length < 3 ? `staff${start}` : start;
    let loginId = base;
    for (let n = 2; taken.has(loginId); n++) loginId = `${base}${n}`;
    taken.add(loginId);
    made.set(u._id, { name: u.name, loginId });
  }
  return made;
}
function fromMongo(table, doc, loginIds) {
  const { __v, ...row } = plain(doc);
  if (table !== 'users') return row;
  const { email, ...user } = row;
  return { ...user, loginId: loginIds.get(user._id)?.loginId ?? user.loginId };
}

/** Puts a backup into an empty database, or with `replace` in place of what is there. All of it is saved, or none. */
export async function restoreBackup(file, { replace = false } = {}) {
  const { version, at, counts } = await scan(file);
  const known = tables();
  const strange = Object.keys(counts).find((c) => counts[c] && !known.includes(c));
  if (strange) throw new Error(`This backup has a table that this version does not know: ${strange}`);
  const loginIds = version === 1 ? await loginIdsFor(file) : new Map();
  await init();
  await transaction(async (session) => {
    await noTimeouts(session);
    // Nothing else may write until this is done, or it could end up mixed with the backup.
    await sql(`LOCK TABLE ${known.map((c) => `"${c}"`).join(', ')} IN EXCLUSIVE MODE`, [], session);
    for (const c of known) {
      if (replace) await sql(`DELETE FROM "${c}"`, [], session);
      else if ((await sql(`SELECT 1 FROM "${c}" LIMIT 1`, [], session)).length) throw new Error('The database is not empty');
    }
    const columns = Map.groupBy(await sql('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()', [], session), (r) => r.table_name);
    let batch = [];
    let size = 0;
    let into = '';
    const flush = async () => {
      if (!batch.length) return;
      const names = columns.get(into).map((r) => `"${r.column_name}"`).join(', ');
      await sql(`INSERT INTO "${into}" (${names}) SELECT ${names} FROM jsonb_populate_recordset(NULL::"${into}", $1::jsonb)`, [`[${batch.join()}]`], session);
      batch = [];
      size = 0;
    };
    for await (const r of records(file)) {
      if (!r.c) continue;
      if (r.c !== into || batch.length >= 500 || size > 4e6) await flush();
      into = r.c;
      const row = version === 1 ? fromMongo(into, r.d, loginIds) : r.d;
      const extra = Object.keys(row).find((k) => row[k] !== null && !columns.get(into).some((x) => x.column_name === k));
      if (extra) throw new Error(`This backup has a field that this version does not know: ${into}.${extra}`);
      const json = JSON.stringify(row);
      size += json.length;
      batch.push(json);
    }
    await flush();
  });
  return { at, counts, newLoginIds: [...loginIds.values()] };
}

const state = { error: '', busy: false };
export async function listBackups() {
  const names = (await readdir(backupDir()).catch(() => [])).filter((n) => NAME.test(n)).sort().reverse();
  return { files: await Promise.all(names.map(async (name) => { const s = await stat(path.join(backupDir(), name)); return { name, size: s.size, at: s.mtime }; })), error: state.error, folder: backupDir() };
}
export async function backupNow() {
  if (state.busy) return;
  state.busy = true;
  try {
    await writeBackup(path.join(backupDir(), `tablekart-${istDate()}.ndjson.gz`));
    state.error = '';
    const { files } = await listBackups();
    for (const f of files.slice(KEEP)) await rm(path.join(backupDir(), f.name));
  } catch (e) {
    state.error = e.message;
    throw e;
  } finally {
    state.busy = false;
  }
}
/** Once a day, from 4 in the morning or as soon as the server runs after that. */
export async function dailyBackup() {
  if (new Date(Date.now() + 330 * 60000).getUTCHours() < 4) return;
  const { files } = await listBackups();
  if (files[0]?.name !== `tablekart-${istDate()}.ndjson.gz`) await backupNow();
}
