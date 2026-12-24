import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { isDuplicate } from './db.js';
import { HttpError, requireOutlet, requireUser } from './lib.js';
import admin from './routes/admin.js';
import backoffice from './routes/backoffice.js';
import orders from './routes/orders.js';
import publicRoutes from './routes/public.js';
import resources from './routes/resources.js';

// Each file in modules/ adds its own API: a default router (signed in, outlet known) and an optional publicRouter.
const names = readdirSync(new URL('./modules/', import.meta.url)).filter((f) => f.endsWith('.js')).sort();
const modules = await Promise.all(names.map((f) => import(`./modules/${f}`)));

const FIELD = { phone: 'phone number', code: 'code', name: 'name', loginId: 'login ID', slug: 'web address' };

export function createApp() {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  // HTTPS upgrades only make sense when the site itself is on HTTPS (tills often run on a plain LAN address).
  app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: config.cookieSecure ? [] : null } }, strictTransportSecurity: config.cookieSecure }));
  app.use(express.json({ limit: '300kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.get('/health', (_req, res) => res.json({ ok: true }));
  api.use(publicRoutes);
  modules.forEach((m) => m.publicRouter && api.use(m.publicRouter));
  api.use(admin);
  api.use(requireUser, requireOutlet, orders, resources, backoffice, ...modules.map((m) => m.default).filter(Boolean));
  api.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use('/api', api);

  const dist = fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { setHeaders: (res, p) => { if (/[\\/]assets[\\/]/.test(p)) res.set('Cache-Control', 'public, max-age=31536000, immutable'); } }));
    app.get('/{*path}', (_req, res) => res.sendFile('index.html', { root: dist }));
  }

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (isDuplicate(err)) {
      const key = err.fields.find((k) => k !== 'outletId');
      return res.status(409).json({ error: `That ${FIELD[key] || 'record'} is already in use` });
    }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(err.status).json({ error: 'The request could not be read' });
    console.error(err);
    return res.status(500).json({ error: 'Something went wrong on the server' });
  });
  return app;
}
