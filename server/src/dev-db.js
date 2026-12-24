// Local PostgreSQL for development. Data stays in .data/postgres. Production should use a real server with backups.
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import { stopPostgres } from './stop-postgres.js';

const databaseDir = fileURLToPath(new URL('../../.data/postgres', import.meta.url));
const port = 5439;
const user = 'postgres';
const password = 'postgres';
const log = [];
const note = (m) => {
  log.push(String(m));
  log.splice(0, log.length - 20);
};
const db = new EmbeddedPostgres({
  databaseDir, port, user, password, persistent: true, onLog: note, onError: note,
  // The same text order and encoding on every computer, whatever language Windows is set to.
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  // The password is well known, so only this computer may connect.
  postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
});
try {
  mkdirSync(path.dirname(databaseDir), { recursive: true });
  if (!existsSync(path.join(databaseDir, 'PG_VERSION'))) await db.initialise();
  await db.start();
  const client = db.getPgClient('postgres', '127.0.0.1');
  await client.connect();
  const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = 'tablekart'");
  if (!rowCount) await client.query('CREATE DATABASE tablekart');
  await client.end();
} catch (e) {
  console.error(`PostgreSQL did not start. ${e?.message ?? ''}\n${log.join('')}`);
  await stopPostgres(db, databaseDir);
  process.exit(1);
}
console.log(`PostgreSQL ready: postgres://${user}:${password}@127.0.0.1:${port}/tablekart`);
const stop = async () => {
  // Ctrl+C reaches PostgreSQL too, so it may already be stopping by itself.
  await stopPostgres(db, databaseDir).catch(() => {});
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
