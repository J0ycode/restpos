// Runs on a computer in the restaurant, on the same network as the printers.
// It needs Node 22 or later and nothing else, so this one file can be copied there.
// Put TABLEKART_URL and PRINT_KEY in print-helper.env next to it, then run: node print-helper.js
import { existsSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('./print-helper.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);
const { TABLEKART_URL: site, PRINT_KEY: key } = process.env;
if (!site || !key) {
  console.error('Set TABLEKART_URL and PRINT_KEY in print-helper.env. Settings, Printers shows both.');
  process.exit(1);
}
// The key travels with every request, so it only goes over HTTPS or inside this network.
const LOCAL = /^(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
const { protocol, hostname } = new URL(site);
if (protocol !== 'https:' && hostname !== 'localhost' && !LOCAL.test(hostname)) {
  console.error('TABLEKART_URL must start with https://');
  process.exit(1);
}

async function ask(method, path, body) {
  const res = await fetch(new URL(`/api${path}`, site), {
    method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
  return data;
}
function print(job) {
  const [host, port = '9100'] = job.host.split(':');
  // Only printers on this network, whatever the server asks for.
  if (!LOCAL.test(host) || !/^91\d\d$/.test(port)) return Promise.resolve({ ok: false, error: 'Not a printer on this network' });
  return new Promise((resolve) => {
    let begun = false;
    const socket = net.connect({ host, port: Number(port) });
    const done = (r) => { socket.destroy(); resolve(r); };
    socket.setTimeout(8000, () => done({ ok: false, begun, error: 'The printer did not answer' }));
    socket.on('error', (e) => done({ ok: false, begun, error: e.code || e.message }));
    socket.on('connect', () => { begun = true; socket.end(Buffer.from(job.data, 'base64')); });
    socket.on('close', (bad) => !bad && done({ ok: true }));
    socket.resume();
  });
}
async function report(job, result) {
  for (let i = 0; i < 5; i++) {
    try {
      return await ask('POST', `/print/jobs/${job.id}`, result);
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return undefined;
}

let trouble = '';
console.log(`Print helper for ${site}. Leave this window open.`);
for (;;) {
  try {
    const jobs = await ask('GET', '/print/jobs');
    if (trouble) console.log('Connected again.');
    trouble = '';
    const byPrinter = Map.groupBy(jobs, (j) => j.host);
    // Printers work side by side. Each one gets its own tickets in order.
    await Promise.all([...byPrinter.values()].map(async (list) => {
      for (const job of list) {
        const result = await print(job);
        if (!result.ok) console.log(`${job.host}: ${result.error}`);
        await report(job, result);
      }
    }));
  } catch (e) {
    const why = e.cause ? `Cannot reach the server: ${e.cause.code || e.cause.message}` : e.message;
    if (why !== trouble) console.log(why);
    trouble = why;
  }
  await new Promise((r) => setTimeout(r, 2000));
}
