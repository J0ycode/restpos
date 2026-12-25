import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const need = (k) => {
  if (!process.env[k]) throw new Error(`${k} is not set. Run "npm run setup" first.`);
  return process.env[k];
};
export const config = {
  port: Number(process.env.PORT || 4100),
  // While developing, only this computer can connect, because the demo accounts have an easy password.
  host: process.env.HOST || (process.env.NODE_ENV === 'production' ? undefined : '127.0.0.1'),
  databaseUrl: need('DATABASE_URL'),
  jwtSecret: need('JWT_SECRET'),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  production: process.env.NODE_ENV === 'production',
  trustProxy: Number(process.env.TRUST_PROXY || 0),
  // Shows everyone who opens the sign-in page the names and login IDs of all staff. Meant for demos.
  loginList: process.env.LOGIN_LIST === 'true',
  // Lets short passwords stay in use on a live site. Meant for demos: anyone could guess them.
  shortPasswords: process.env.ALLOW_SHORT_PASSWORDS === 'true',
};
if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
