import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { connect, disconnect } from '../src/db.js';
import { stopPostgres } from '../src/stop-postgres.js';

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** A private PostgreSQL server in a temporary folder. It is a real server, so locks and constraints behave as they do live. */
export async function startTestDb() {
  const dir = await mkdtemp(path.join(tmpdir(), 'tablekart-test-'));
  const log = [];
  const note = (m) => log.push(String(m));
  let server;
  let databaseDir;
  const stop = async () => {
    await disconnect();
    await stopPostgres(server, databaseDir);
    // Windows holds on to the files for a moment after the server is gone.
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  };
  try {
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      databaseDir = path.join(dir, `data${attempt}`);
      server = new EmbeddedPostgres({
        databaseDir, port, user: 'postgres', password: 'postgres', persistent: true, onLog: note, onError: note,
        initdbFlags: ['--encoding=UTF8', '--locale=C', '--no-sync'],
        // Nothing here has to survive a power cut, so the tests do not wait for the disk.
        postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'shared_buffers=64MB'],
      });
      try {
        await server.initialise();
        await server.start();
        const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
        process.env.DATABASE_URL = url;
        await connect(url, { timeout: 10000 });
        return { url, stop };
      } catch (e) {
        // Another program may take the port between finding it and using it.
        await stopPostgres(server, databaseDir);
        server = null;
        await disconnect();
        if (attempt === 3) throw new Error(`The test database did not start: ${e?.message ?? ''}\n${log.join('')}`);
      }
    }
  } catch (e) {
    await stop();
    throw e;
  }
}
