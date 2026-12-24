import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../live.env', import.meta.url);
const domain = process.argv[2];
const databasePassword = `POSTGRES_PASSWORD=${randomBytes(32).toString('hex')}`;
if (existsSync(file)) {
  // A live.env from the MongoDB version has no database password yet. What is already there is never changed.
  const text = readFileSync(file, 'utf8');
  if (/^\s*POSTGRES_PASSWORD\s*=/m.test(text)) console.log('live.env already exists. Left unchanged.');
  else {
    appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}\n# The database's own password. Keep it: the database is locked with it.\n${databasePassword}\n`);
    console.log('Added a database password to live.env. The rest is unchanged.');
  }
} else if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain || '')) {
  console.error('Usage: npm run setup:live -- pos.example.com');
  process.exitCode = 1;
} else {
  writeFileSync(file, `DOMAIN=${domain}
JWT_SECRET=${randomBytes(48).toString('base64url')}
# The database's own password. Keep it: the database is locked with it.
${databasePassword}

# Online payment. Empty means off. The README says where to find each value.
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=

# WhatsApp Business. Empty means off.
WHATSAPP_TOKEN=
WHATSAPP_PHONE_ID=
WHATSAPP_ORDER_TEMPLATE=
WHATSAPP_OFFER_TEMPLATE=
WHATSAPP_LANG=en
`, { mode: 0o600 });
  console.log('Created live.env with fresh secrets. Never share this file.');
}
