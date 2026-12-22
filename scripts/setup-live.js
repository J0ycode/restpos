import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

const file = new URL('../live.env', import.meta.url);
const domain = process.argv[2];
if (existsSync(file)) console.log('live.env already exists. Left unchanged.');
else if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain || '')) {
  console.error('Usage: npm run setup:live -- pos.example.com');
  process.exitCode = 1;
} else {
  writeFileSync(file, `DOMAIN=${domain}
JWT_SECRET=${randomBytes(48).toString('base64url')}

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
  console.log('Created live.env with a fresh secret. Never share this file.');
}
