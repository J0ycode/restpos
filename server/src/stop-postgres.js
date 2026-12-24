// Stops the local PostgreSQL used for development and tests.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';

/** On Windows the package ends the server by force, which can leave a part of it running and holding its files. pg_ctl ends all of it. */
export async function stopPostgres(server, databaseDir) {
  // Waiting for a server that already ended by itself would never finish.
  if (!server?.process || server.process.exitCode !== null || server.process.signalCode !== null) return;
  if (process.platform !== 'win32') {
    await server.stop();
    return;
  }
  const exit = once(server.process, 'exit');
  const { pg_ctl: pgCtl } = await import(`@embedded-postgres/windows-${process.arch}`);
  await promisify(execFile)(pgCtl, ['stop', '-D', databaseDir, '-m', 'fast', '-w']);
  await exit;
}
