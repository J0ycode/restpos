/** Makes the meals that are due and sends their notices once, then ends. It is for a schedule, where the server may be asleep. */
import { config } from './config.js';
import { connect, disconnect, init } from './db.js';
import { findMissed } from './services/printing.js';
import { createDueMeals, sendNotices } from './services/subscriptions.js';

let code = 0;
try {
  // A hosted database that sleeps takes a while to answer the first time.
  await connect(config.databaseUrl, { timeout: 15000 });
  await init();
  await createDueMeals();
  // Waits until the new kitchen tickets are queued for the printers. The server may not wake up in time to find them.
  await findMissed();
  await sendNotices();
} catch (e) {
  // Only the message is logged: the whole error of a bad address would show the database password.
  console.error('Meal plan run failed:', e.message || e.code);
  code = 1;
}
await disconnect();
// A push that was given up may still hold a connection open.
process.exit(code);
