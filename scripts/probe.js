/**
 * Calls the Tradetron Developer API once for one account and saves the raw answers, so you can
 * see exactly which fields Tradetron returns (the positions answer is not documented publicly).
 *
 *   npm run probe                 first account in accounts.json
 *   npm run probe -- "Family"     the account with that name
 *
 * Uses 3-4 API calls. Output goes to probe-output/ (git-ignored, it contains your P&L).
 * The printout lists field names and types only, never values.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/config.js';
import { normalizeDeploymentsPage, normalizePositions } from '../src/normalize.js';
import { createTradetronClient } from '../src/tradetron.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shape(value, depth = 0) {
  if (Array.isArray(value)) return value.length ? [shape(value[0], depth + 1), `…${value.length} item(s)`] : [];
  if (value && typeof value === 'object') {
    if (depth > 4) return '{…}';
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, depth + 1)]));
  }
  return value === null ? 'null' : typeof value;
}

const config = await loadConfig();
if (config.setupError) {
  console.error(config.setupError);
  process.exit(1);
}
const wanted = process.argv[2];
const account = wanted ? config.accounts.find((a) => a.name.toLowerCase() === wanted.toLowerCase()) : config.accounts[0];
if (!account) {
  console.error(`No account named "${wanted}". Accounts: ${config.accounts.map((a) => a.name).join(', ')}`);
  process.exit(1);
}

const client = createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey });
const out = { account: account.name, at: new Date().toISOString(), calls: {} };

async function call(label, p) {
  process.stdout.write(`GET ${p} … `);
  try {
    const body = await client.get(p);
    console.log('ok');
    out.calls[label] = { path: p, body };
    return body;
  } catch (err) {
    console.log(`failed: ${err.message}`);
    out.calls[label] = { path: p, error: err.message, status: err.status };
    return null;
  } finally {
    await sleep(5500); // stay inside 12 calls a minute
  }
}

console.log(`Probing "${account.name}" (${config.baseUrl})\n`);
const plain = await call('deployments_default_fields', '/me/deployments?page=1');
await call('deployments_dashboard_fields', `/me/deployments?page=1&fields=${encodeURIComponent(config.deploymentFields)}`);

const list = plain ? normalizeDeploymentsPage(plain).deployments : [];
const target = list.find((d) => d.openPositions > 0) || list[0];
if (target) {
  const pos = await call('positions', `/me/deployments/${encodeURIComponent(target.id)}/positions`);
  if (pos) {
    const { legs, recognised } = normalizePositions(pos);
    console.log(`\nPositions parser: ${recognised ? `found ${legs.length} leg(s)` : 'did NOT recognise the positions list'}`);
  }
  await call('live_pnl', `/me/live-pnl?ids=${encodeURIComponent(target.id)}`);
} else {
  console.log('No deployments found, skipping positions.');
}

const dir = path.join(ROOT, 'probe-output');
await mkdir(dir, { recursive: true });
const file = path.join(dir, `${account.name.replace(/[^a-z0-9]+/gi, '-')}-${Date.now()}.json`);
await writeFile(file, JSON.stringify(out, null, 2));

console.log('\nField names and types (no values):');
for (const [label, c] of Object.entries(out.calls)) {
  console.log(`\n# ${label}  ${c.path}`);
  console.log(c.body ? JSON.stringify(shape(c.body), null, 2) : `error: ${c.error}`);
}
console.log(`\nFull answers saved to ${file}`);
