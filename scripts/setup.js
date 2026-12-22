import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

const file = new URL('../server/.env', import.meta.url);
if (existsSync(file)) {
  console.log('server/.env already exists. Left unchanged.');
} else {
  writeFileSync(file, [
    'PORT=4100',
    'MONGO_URL=mongodb://127.0.0.1:27117/tablekart?replicaSet=tablekart',
    `JWT_SECRET=${randomBytes(48).toString('base64url')}`,
    '# Password given to every demo account by "npm run seed"',
    `SEED_PASSWORD=${randomBytes(9).toString('base64url')}`,
    '# Set to true when the site is served over HTTPS',
    'COOKIE_SECURE=false',
    '# Number of reverse proxies in front of the API (0 = none)',
    'TRUST_PROXY=0',
    '',
  ].join('\n'));
  console.log('Created server/.env with fresh secrets.');
}
