/**
 * Makes today's broker token for every saved login. Run daily by .github/workflows/broker-token.yml.
 *
 * The logins come from the TT_BROKER_LOGINS setting (the text of broker-logins.local.json), else from
 * that file. Give a name to run only that one:  node scripts/broker-token.js "My Finvasia"
 *
 * Prints the login's name and how it went, never the user ID, password or secret. Exits 1 if any failed.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrokerLogins, parseLogins } from '../src/broker-login.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fromSetting = process.env.TT_BROKER_LOGINS?.trim();
let store;
try {
  store = new BrokerLogins({ file: fromSetting ? null : path.join(ROOT, 'broker-logins.local.json') });
  if (fromSetting) store.logins = parseLogins(fromSetting);
  await store.load();
} catch {
  // never the parser's own message: it can quote the text, passwords included
  console.error('The broker logins are not valid JSON. Paste the whole broker-logins.local.json.');
  process.exit(2);
}

const only = process.argv[2];
const logins = store.logins.filter((l) => !only || l.name === only);
if (!logins.length) {
  console.error(only ? `No broker login named "${only}".` : 'No broker logins: add one in the Broker Token tab, or set TT_BROKER_LOGINS.');
  process.exit(2);
}

let failed = 0;
for (const login of logins) {
  const result = await store.run(login.id);
  if (!result.ok) failed += 1;
  console.log(`${result.ok ? 'OK    ' : 'FAILED'} ${login.name}: ${result.message}`);
}
process.exit(failed ? 1 : 0);
