/**
 * Tries the Vercel version (api/index.js) on this PC with demo data: npm run demo:vercel, then open
 * http://localhost:4304/u/alex/ or /u/sam/ (password: demo-password). A stand-in answers like
 * Tradetron's API, so no real account or key is used. Refreshes happen only while a page is open,
 * as on Vercel.
 */
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/auth.js';
import { DEMO_PASSWORD, DemoMarket } from '../src/demo.js';

const port = Number(process.env.PORT || 4304);
const market = new DemoMarket();
const accounts = market.accountList({ users: true });

const fake = http.createServer(async (req, res) => {
  const i = Number(/^Bearer ttk_demo_(\d+)$/.exec(String(req.headers.authorization || ''))?.[1]);
  try {
    if (!accounts[i]) throw Object.assign(new Error('HTTP 401: Invalid or expired API key.'), { status: 401 });
    const client = market.clientFor(accounts[i]);
    // this stand-in is the US site too: what one doesn't have, the other may
    const body = await client.get(req.url).catch((err) => (err.status === 404 ? client.get(req.url, { us: true }) : Promise.reject(err)));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  } catch (err) {
    res.writeHead(err.status || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: false, message: err.message }));
  }
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));

process.env.TT_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), 'ttdash-vercel-demo-'));
process.env.TT_ACCOUNTS_JSON = JSON.stringify({
  baseUrl: `http://127.0.0.1:${fake.address().port}`,
  refreshSeconds: 15,
  offHoursRefreshSeconds: 15,
  callsPerMinute: 600,
  accounts: accounts.map((a, i) => ({ name: a.name, apiKey: `ttk_demo_${i}`, username: a.usernames[0] })),
});
const hash = await hashPassword(DEMO_PASSWORD);
process.env.TT_PASSWORDS_JSON = JSON.stringify({ users: { alex: hash, sam: hash } });

const { default: handler } = await import('../api/index.js');
http.createServer(handler).listen(port, '127.0.0.1', () => {
  console.log(`Vercel version with demo data: http://localhost:${port}/u/alex/ and /u/sam/ (password: ${DEMO_PASSWORD})`);
});
