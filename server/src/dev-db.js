// Local MongoDB for development. Data persists in .data/mongo. Production should use a real replica set.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const dbPath = fileURLToPath(new URL('../../.data/mongo', import.meta.url));
mkdirSync(dbPath, { recursive: true });
const rs = await MongoMemoryReplSet.create({
  replSet: { name: 'tablekart', count: 1, storageEngine: 'wiredTiger' },
  instanceOpts: [{ port: 27117, dbPath, storageEngine: 'wiredTiger' }],
});
console.log(`MongoDB ready: ${rs.getUri('tablekart')}`);
const stop = async () => {
  await rs.stop({ doCleanup: false });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
