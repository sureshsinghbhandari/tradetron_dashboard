/**
 * Checks every key in accounts.json against Tradetron and says whether it works.
 * Prints account names, key status and deployment counts only: never the key, never P&L.
 *
 *   npm run check
 *
 * Uses 2 API calls per account (spaced to stay inside Tradetron's 12 calls a minute).
 */
import { loadConfig } from '../src/config.js';
import { normalizeDeploymentsPage } from '../src/normalize.js';
import { createTradetronClient } from '../src/tradetron.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const config = await loadConfig();

if (config.setupError && !config.accounts.length) {
  console.log(config.setupError);
  process.exit(1);
}
for (const w of config.configWarnings || []) console.log(`! ${w}`);
console.log('');

let ok = 0;
let withNotifications = 0;
for (const account of config.accounts) {
  process.stdout.write(`${account.name}: `);
  if (!account.apiKey) {
    console.log('no usable key (see the warning above).');
    continue;
  }
  const client = createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey });
  try {
    const body = await client.get('/me/deployments?page=1&fields=deployment_id,deployment_type,status');
    const { deployments, lastPage } = normalizeDeploymentsPage(body);
    const paper = deployments.filter((d) => d.isPaper).length;
    const more = lastPage > 1 ? ` on page 1 of ${lastPage}` : '';
    process.stdout.write(`key works, ${deployments.length} deployment${deployments.length === 1 ? '' : 's'}${more}${paper ? ` (${paper} paper)` : ''}`);
    await sleep(5500);
    try {
      const pnlBody = await client.get('/me/deployments?page=1&fields=deployment_id,pnl,currency_code');
      const markets = [...new Set(normalizeDeploymentsPage(pnlBody).deployments.map((d) => ({ INR: 'India', USD: 'US' })[d.currency] || d.currency).filter(Boolean))];
      process.stdout.write(`${markets.length ? ` [${markets.join(', ')}]` : ''}, P&L access OK`);
      ok += 1;
    } catch (err) {
      process.stdout.write(err.status === 403 ? ', NO P&L access (recreate the key with pnl:read ticked)' : `, P&L check failed: ${err.message}`);
    }
    await sleep(5500);
    try {
      await client.get('/me/notifications?limit=1');
      console.log(', notifications OK.');
      withNotifications += 1;
    } catch (err) {
      console.log(err.status === 403 ? ', NO notifications (recreate the key with "Engine notifications" ticked).' : `, notifications check failed: ${err.message}`);
    }
  } catch (err) {
    console.log(`FAILED. ${err.message}`);
  }
  await sleep(5500);
}

console.log(`\n${ok} of ${config.accounts.length} account${config.accounts.length === 1 ? '' : 's'} ready; ${withNotifications} can read notifications.`);
if (ok) console.log('Start the dashboard from bat-launcher.hta (Start dashboard) or with: npm start');
