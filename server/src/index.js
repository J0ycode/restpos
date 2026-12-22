import mongoose from 'mongoose';
import { createApp } from './app.js';
import { config } from './config.js';
import { startJobs } from './jobs.js';
import { closeStreams } from './lib.js';
import { moveEmails } from './services/login-ids.js';

for (let attempt = 1; ; attempt++) {
  try {
    await mongoose.connect(config.mongoUrl, { serverSelectionTimeoutMS: 3000 });
    break;
  } catch (e) {
    if (attempt >= 20) throw e;
    console.log('Waiting for MongoDB...');
  }
}
if (process.env.NODE_ENV === 'production' && !config.cookieSecure) console.warn('COOKIE_SECURE is not true. Set it when the site runs on HTTPS, or sign-ins can be read on the network.');
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
await moveEmails();
const server = createApp().listen(config.port, config.host, () => console.log(`Tablekart API on http://localhost:${config.port}`));
const stopJobs = startJobs();
const stop = () => {
  stopJobs();
  closeStreams();
  server.close(() => mongoose.disconnect().then(() => process.exit(0)));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
