// npm run owner    Makes the first outlet and owner in an empty database.
import { createInterface } from 'node:readline/promises';
import mongoose from 'mongoose';
import { z } from 'zod';
import { config } from './config.js';
import { hashPassword, token } from './lib.js';
import { Outlet, User } from './models.js';
import { zLoginId } from './services/login-ids.js';

await mongoose.connect(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });
const io = createInterface({ input: process.stdin, output: process.stdout });
const lines = io[Symbol.asyncIterator]();
const ask = async (label, rule, hint) => {
  for (;;) {
    process.stdout.write(`${label}: `);
    const { value, done } = await lines.next();
    if (done) throw new Error('Stopped');
    if (rule.safeParse(value.trim()).success) return value.trim();
    console.log(hint);
  }
};
try {
  if (await User.exists({})) throw new Error('There are staff accounts already. The owner can add more under Team.');
  const outlet = await ask('Restaurant name', z.string().min(1).max(120), 'Type a name');
  const code = await ask('Invoice code, such as MG', z.string().regex(/^[A-Z0-9]{1,4}$/), 'Use 1 to 4 capital letters or digits');
  const name = await ask('Your name', z.string().min(1).max(120), 'Type a name');
  const loginId = zLoginId.parse(await ask('Your login ID, such as owner', zLoginId, 'Use 3 to 30 letters or digits, with no spaces'));
  const password = token(12);
  await Promise.all([Outlet.init(), User.init()]);
  const o = await Outlet.create({ name: outlet, code, slug: `${outlet.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'outlet'}-${code.toLowerCase()}` });
  await User.create({ name, loginId, role: 'owner', outletIds: [o._id], passwordHash: await hashPassword(password) });
  console.log(`\nSign in as ${loginId} with this password: ${password}\nIt is shown only once. Change it after you sign in.`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
io.close();
await mongoose.disconnect();
