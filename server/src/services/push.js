/** Browser notifications (Web Push). A push address comes from a customer's browser, so only known push services are called. */
import { sendNotification } from 'web-push';

const env = (k) => process.env[k] || '';
const HOSTS = ['fcm.googleapis.com', 'web.push.apple.com'];
const SUFFIXES = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
const TIMEOUT = 10000;

export const pushReady = () => !!(env('PUSH_PUBLIC_KEY') && env('PUSH_PRIVATE_KEY')
  && env('PUBLIC_URL').startsWith('https://') && URL.canParse(env('PUBLIC_URL')));

export function knownPushHost(endpoint) {
  if (!URL.canParse(endpoint)) return false;
  // port is empty when it is the usual one, 443.
  const { protocol, hostname, username, password, port } = new URL(endpoint);
  return protocol === 'https:' && !username && !password && !port
    && (HOSTS.includes(hostname) || SUFFIXES.some((s) => hostname.endsWith(s)));
}

// web-push does not follow redirects, so a push service cannot send the server anywhere else.
let transport = (device, payload, ttl) => sendNotification(
  { endpoint: device.endpoint, keys: { auth: device.authKey, p256dh: device.publicKey } },
  JSON.stringify(payload),
  {
    vapidDetails: { subject: env('PUBLIC_URL'), publicKey: env('PUSH_PUBLIC_KEY'), privateKey: env('PUSH_PRIVATE_KEY') },
    timeout: TIMEOUT, TTL: ttl,
  },
);
let deadline = TIMEOUT;
/** For tests, which may also shorten the deadline. */
export function setTransport(fn, ms = TIMEOUT) {
  transport = fn;
  deadline = ms;
}

/** Sends one notification, which the push service keeps for ttl seconds if the device is off. Never throws. */
export async function sendPush(device, payload, ttl = 3600) {
  if (!knownPushHost(device.endpoint)) return 'failed';
  let timer;
  try {
    // web-push's own timeout only watches for silence, so a reply cut off or trickling in would never end.
    await Promise.race([
      transport(device, payload, ttl),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('No answer in time')), deadline); }),
    ]);
    return 'sent';
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) return 'gone';
    // Only the host is logged, because the rest of the address is a secret.
    console.error(`Push to ${new URL(device.endpoint).hostname} failed:`, e.statusCode || e.code || e.message);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}
