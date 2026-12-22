import { z } from 'zod';
import { User } from '../models.js';

/** What staff type to sign in. Capital letters do not matter. */
export const zLoginId = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,29}$/, 'Use 3 to 30 letters or digits for the login ID, with no spaces');

/** Accounts from before login IDs signed in with an email. The part before the @ becomes the login ID. */
export async function moveEmails() {
  const users = User.collection;
  // The old rule allows only one account without an email, so it has to go before any email does.
  const old = (await users.indexes().catch(() => [])).find((i) => i.name === 'email_1');
  if (old) await users.dropIndex('email_1');
  for (const u of await users.find({ loginId: { $exists: false }, email: { $type: 'string' } }).sort({ createdAt: 1 }).toArray()) {
    const start = u.email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 26);
    const base = start.length < 3 ? `staff${start}` : start;
    let loginId = base;
    for (let n = 2; await users.findOne({ loginId }); n++) loginId = `${base}${n}`;
    await users.updateOne({ _id: u._id }, { $set: { loginId }, $unset: { email: '' } });
    console.log(`${u.name} now signs in with the login ID ${loginId}`);
  }
}
