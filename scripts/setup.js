import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../server/.env', import.meta.url);
const databaseUrl = 'DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5439/tablekart';
if (existsSync(file)) {
  const text = readFileSync(file, 'utf8');
  if (/^\s*MONGO_URL\s*=/m.test(text) && !/^\s*DATABASE_URL\s*=/m.test(text)) {
    appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}${databaseUrl}\n`);
    console.log('Added DATABASE_URL to server/.env. MONGO_URL is no longer used, so you can delete that line.');
  } else console.log('server/.env already exists. Left unchanged.');
} else {
  writeFileSync(file, [
    'PORT=4100',
    databaseUrl,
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
