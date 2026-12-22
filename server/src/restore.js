// npm run restore -- <file> [--replace]    Stop the app first.
import path from 'node:path';
import mongoose from 'mongoose';
import { config } from './config.js';
import { backupDir, checkBackup, restoreBackup, writeBackup } from './services/backups.js';

const [file] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const replace = process.argv.includes('--replace');
if (!file) {
  console.error('Usage: npm run restore -- <backup file> [--replace]');
  process.exit(1);
}
const full = path.resolve(process.env.INIT_CWD || '.', file);
await mongoose.connect(config.mongoUrl, { serverSelectionTimeoutMS: 5000, autoIndex: false, autoCreate: false });
try {
  const { db } = mongoose.connection;
  await checkBackup(full);
  if (replace) {
    const safety = path.join(backupDir(), `before-restore-${Date.now()}.ndjson.gz`);
    await writeBackup(mongoose.connection.getClient(), db, safety);
    console.log(`Saved what was there to ${safety}`);
    await db.dropDatabase();
  }
  const { at, counts } = await restoreBackup(db, full);
  console.log(`Restored the backup from ${at}: ${Object.values(counts).reduce((a, n) => a + n, 0)} records. Start the app now.`);
} catch (e) {
  console.error(e.message === 'The database is not empty' ? 'The database already has data. Add --replace to swap it for the backup. A copy of the current data is saved first.' : e.message);
  process.exitCode = 1;
}
await mongoose.disconnect();
