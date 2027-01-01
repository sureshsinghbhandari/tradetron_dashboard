/**
 * Makes today's broker token. .github/workflows/broker-token.yml starts this every 15 minutes: a
 * scheduled start signs in only the logins whose time (set in the tab, IST) has come; a start by hand
 * signs in every login.
 *
 * Reads the logins the Broker Token tab saved: from Supabase (SUPABASE_URL, SUPABASE_SECRET_KEY and
 * TT_BROKER_KEY, or this PC's supabase.local.json and broker-key.local), else broker-logins.local.json.
 * Give a name to run only that one:  node scripts/broker-token.js "My Finvasia"
 *
 * Prints the login's name and how it went, never the user ID, password or secret. Exits 1 if any failed.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerKey, BrokerLogins, cloudSource, fileSource, isDue } from '../src/broker-login.js';
import { cloudSettings } from '../src/cloud.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stop = (message) => {
  console.error(message);
  process.exit(2);
};

const scheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
const settings = await cloudSettings(ROOT);
if (process.env.GITHUB_ACTIONS && !(settings && process.env.TT_BROKER_KEY?.trim())) {
  const missing = 'Add the repository secrets SUPABASE_URL, SUPABASE_SECRET_KEY and TT_BROKER_KEY.';
  if (!scheduled) stop(missing);
  console.log(`::warning::${missing}`); // not a failure: that would send an email every 15 minutes
  process.exit(0);
}
const source = settings
  ? cloudSource({ settings, key: await brokerKey(path.join(ROOT, 'broker-key.local')) })
  : fileSource(path.join(ROOT, 'broker-logins.local.json'));
const store = new BrokerLogins({ source });
await store.load().catch((err) => stop(err.message));

const only = process.argv[2];
const logins = store.logins.filter((l) => (!only || l.name === only) && (!scheduled || isDue(l)));
if (scheduled && !logins.length) {
  console.log('Nothing is due now.');
  process.exit(0);
}
if (!logins.length) stop(only ? `No broker login named "${only}".` : 'No broker logins: add one in the Broker Token tab.');

let failed = 0;
for (const login of logins) {
  if (scheduled && !(await store.claim(login.id))) continue;
  const result = await store.run(login.id);
  if (!result.ok) failed += 1;
  console.log(`${result.ok ? 'OK    ' : 'FAILED'} ${login.name}: ${result.message}`);
}
process.exit(failed ? 1 : 0);
