// The data layer: the part of the Mongoose API this app uses, on PostgreSQL. Anything else throws instead of being ignored.
import { models } from './db/model.js';
import * as pool from './db/pool.js';
import { createTables, dropExpired } from './db/tables.js';

export { where } from './db/filter.js';
export { model, models } from './db/model.js';
export { isDuplicate, sql, transaction } from './db/pool.js';
export { newId, Schema } from './db/schema.js';

let sweep = null;

/** Connects and checks that the server answers. */
export async function connect(url, options) {
  await pool.connect(url, options);
  sweep ??= setInterval(() => dropExpired(Object.values(models)).catch((e) => console.error('Removing expired records:', e.message)), 60000).unref();
}
export async function disconnect() {
  clearInterval(sweep);
  sweep = null;
  for (const M of Object.values(models)) M.ready = false;
  await pool.disconnect();
}
/** Creates missing tables, columns and indexes for every model. Safe to run on every start. */
export const init = () => createTables(Object.values(models));
