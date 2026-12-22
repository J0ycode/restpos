import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip } from 'node:zlib';
import mongoose from 'mongoose';
import { istDate } from '../lib.js';

const { EJSON } = mongoose.mongo.BSON;
const KEEP = 14;
const NAME = /^tablekart-\d{4}-\d{2}-\d{2}\.ndjson\.gz$/;
export const backupDir = () => process.env.BACKUP_DIR || fileURLToPath(new URL('../../../.data/backups', import.meta.url));

/** The whole database as it was at one moment, one record per line. The last line proves the file is complete. */
async function* dump(client, db) {
  yield `${JSON.stringify({ tablekart: 1, at: new Date().toISOString() })}\n`;
  const names = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
  const session = client.startSession({ snapshot: true });
  const counts = {};
  try {
    for (const c of names) {
      counts[c] = 0;
      for await (const d of db.collection(c).find({}, { session })) {
        counts[c] += 1;
        yield `${EJSON.stringify({ c, d }, { relaxed: false })}\n`;
      }
    }
  } finally {
    await session.endSession();
  }
  yield `${JSON.stringify({ end: true, counts })}\n`;
}
export async function writeBackup(client, db, file) {
  await mkdir(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  try {
    // The file holds sign-in hashes and guest phone numbers, so only this account may read it.
    await pipeline(Readable.from(dump(client, db)), createGzip(), createWriteStream(part, { mode: 0o600 }));
    await rename(part, file);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
  return file;
}
async function* records(file) {
  for await (const line of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) if (line) yield EJSON.parse(line, { relaxed: true });
}
/** Reads the whole file first, so a cut-off one is refused before anything is touched. */
export async function checkBackup(file) {
  const counts = {};
  let head;
  let end;
  for await (const r of records(file)) {
    if (!head) head = r;
    else if (r.end) end = r;
    else counts[r.c] = (counts[r.c] || 0) + 1;
  }
  if (head?.tablekart !== 1) throw new Error('This is not a Tablekart backup');
  if (!end || Object.entries(end.counts).some(([c, n]) => (counts[c] || 0) !== n)) throw new Error('This backup is not complete');
  return { at: head.at, counts: end.counts };
}
export async function restoreBackup(db, file) {
  const info = await checkBackup(file);
  if ((await db.listCollections().toArray()).some((c) => !c.name.startsWith('system.'))) {
    for (const { name } of await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()) if (await db.collection(name).findOne()) throw new Error('The database is not empty');
  }
  let batch = [];
  let into = '';
  const flush = async () => {
    if (batch.length) await db.collection(into).insertMany(batch);
    batch = [];
  };
  for await (const r of records(file)) {
    if (!r.c) continue;
    if (r.c !== into || batch.length >= 500) await flush();
    into = r.c;
    batch.push(r.d);
  }
  await flush();
  return info;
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
    await writeBackup(mongoose.connection.getClient(), mongoose.connection.db, path.join(backupDir(), `tablekart-${istDate()}.ndjson.gz`));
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
