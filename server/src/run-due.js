/** Makes the meals that are due and sends their notices once, then ends. It is for a schedule, where the server may be asleep. */
import { config } from './config.js';
import { connect, disconnect, init } from './db.js';
import { followersDone } from './services/orders.js';
import { findMissed } from './services/printing.js';
import { createDueMeals, sendNotices } from './services/subscriptions.js';

let code = 0;
const failed = (e) => {
  // Only the message is logged: the whole error of a bad address would show the database password.
  console.error('Meal plan run failed:', e.message || e.code);
  code = 1;
};
try {
  // A hosted database that sleeps takes a while to answer the first time.
  await connect(config.databaseUrl, { timeout: 15000 });
  await init();
  // findMissed queues kitchen tickets for the printers. The server may not wake up in time to find them.
  for (const step of [createDueMeals, findMissed, sendNotices]) {
    try {
      await step();
    } catch (e) {
      failed(e);
    }
  }
  // New orders also queue their own tickets, and that needs the database.
  await followersDone();
} catch (e) {
  failed(e);
}
await disconnect();
// A push that was given up may still hold a connection open.
process.exit(code);
