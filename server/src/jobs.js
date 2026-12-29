import { dailyBackup } from './services/backups.js';
import { findMissed } from './services/printing.js';
import { checkLinks } from './services/razorpay.js';
import { createDueMeals, sendNotices } from './services/subscriptions.js';

/** Work that repeats while the server runs. */
export function startJobs() {
  const every = (ms, fn) => {
    const run = () => fn().catch((e) => console.error(`${fn.name}:`, e.message));
    run();
    return setInterval(run, ms);
  };
  const timers = [every(15000, checkLinks), every(60000, findMissed), every(10 * 60000, dailyBackup), every(60000, createDueMeals), every(60000, sendNotices)];
  return () => timers.forEach(clearInterval);
}
