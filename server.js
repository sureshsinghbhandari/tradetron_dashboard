import http from 'node:http';
import path from 'node:path';
import { loadConfig, ROOT } from './src/config.js';
import { Auth } from './src/auth.js';
import { brokerKey, BrokerLogins, cloudSource, fileSource } from './src/broker-login.js';
import { cloudSettings, Publisher } from './src/cloud.js';
import { Connect } from './src/connect.js';
import { Dashboard } from './src/dashboard.js';
import { DemoMarket, DEMO_PASSWORD } from './src/demo.js';
import { createHandler } from './src/http.js';
import { SidFetcher } from './src/sid-fetch.js';
import { createTradetronClient } from './src/tradetron.js';
import { loadQuoteService, parseOption, QuoteService } from './src/quotes.js';

const demo = process.argv.includes('--demo') || process.env.DEMO === '1';
// --users: the demo accounts belong to two people, to try sign-in
const demoUsers = process.argv.includes('--users');
const config = await loadConfig({ demo });

let dashboard;
if (demo) {
  const market = new DemoMarket();
  config.accounts = market.accountList({ users: demoUsers });
  config.users = [...new Set(config.accounts.flatMap((a) => a.usernames || []))].sort();
  dashboard = new Dashboard(config, {
    clientFactory: (account) => market.clientFor(account),
    persist: false,
    historyIntervalMs: 10_000,
  });
  dashboard.history.seed(market.seedHistory(config.accounts.map((a) => a.id)));
  market.seedMonth(dashboard.positions, config.accounts);
  market.seedReports(dashboard.positions.ledger, config.accounts);
  // made-up broker prices, so the live-price display can be tried
  const pretend = { name: 'Demo broker', quote: async (list) => new Map(list.map((x, i) => [x, { price: Math.round((parseOption(x) ? 40 + (i % 7) * 13 + (Date.now() / 7000) % 5 : 24500 + (Date.now() / 3000) % 40) * 100) / 100 }])) };
  dashboard.setQuotes(new QuoteService({ us: pretend, india: pretend, minGapMs: 3000 }));
} else {
  dashboard = new Dashboard(config, {
    clientFactory: (account) => createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey }),
  });
}
// live broker prices (Tradier, Kotak): only on this PC, never on a server, and only with a brokers.local.json
if (!demo && !process.env.TT_ACCOUNTS_JSON) {
  const { service, warning } = await loadQuoteService(path.resolve(ROOT, process.env.TT_BROKERS || 'brokers.local.json'));
  if (warning) console.warn(`Config warning: ${warning}`);
  if (service) {
    dashboard.setQuotes(service);
    console.log(`Live prices from: ${Object.values(service.status()).map((s) => s.broker).join(', ')}`);
  }
}
const host = process.env.HOST || config.host;
const portArg = process.argv.find((a) => a.startsWith('--port='));
const port = Number((portArg && portArg.slice(7)) || process.env.PORT || config.port);

// Answering on the network (HOST=0.0.0.0, as on a server) rather than only on this PC.
const publicServer = !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
config.hosted = publicServer;

const auth = new Auth({
  users: config.users || [],
  // next to accounts.json (on a server, on its data disk); only scrypt hashes, never the passwords
  passwordsFile: config.configFromEnv
    ? path.join(config.dataDir, 'passwords.json')
    : path.join(path.dirname(config.configFile || path.join(ROOT, 'accounts.json')), 'passwords.json'),
  // on a server: the text of passwords.json in the TT_PASSWORDS_JSON setting
  passwordsJson: process.env.TT_PASSWORDS_JSON?.trim() ? process.env.TT_PASSWORDS_JSON : null,
  sessionsFile: path.join(config.dataDir || path.join(ROOT, 'data'), 'sessions.json'),
  persist: !demo,
});
if (demo && demoUsers) {
  // try sign-in with demo data: the passwords are in README (Several people, one dashboard)
  for (const u of auth.users) await auth.setPassword(u, DEMO_PASSWORD);
}
try {
  await auth.load();
} catch (err) {
  console.error(`The TT_PASSWORDS_JSON setting is not valid: ${err.message}. Paste the whole passwords.json there.`);
  process.exit(2);
}
if (publicServer && !auth.enabled && !demo) {
  console.error(`\nNot starting: with HOST=${host} the dashboard answers on the network, and no account has a "username",`);
  console.error('so anyone who finds the address could read every account. Give each account a "username" and set the');
  console.error('passwords first (README: "Running it on the internet").');
  process.exit(2);
}
if (publicServer) {
  for (const u of auth.users) if (!auth.hasPassword(u)) console.warn(`${u} has no password yet, so that page can't be opened.`);
}
// the Broker Token tab: this PC only (in the demo, kept in memory and signing in nowhere)
let brokers = null;
if (demo) brokers = new BrokerLogins({ canRun: false });
else if (!publicServer) {
  const file = fileSource(path.join(ROOT, 'broker-logins.local.json'));
  // with Supabase set up, they are kept there (encrypted), where the daily GitHub run reads them
  const settings = await cloudSettings(ROOT);
  brokers = settings
    ? new BrokerLogins({ source: cloudSource({ settings, key: await brokerKey(path.join(ROOT, 'broker-key.local')) }), earlier: file, online: true })
    : new BrokerLogins({ source: file });
}
const sidFetcher = new SidFetcher({ dir: config.dataDir || path.join(ROOT, 'data') });
const server = http.createServer(createHandler({ dashboard, config, auth, host, port, publicServer, brokers, sidFetcher }));

// Claim the port before collecting anything, so a second copy never polls Tradetron or writes to data/.
const where = `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`;
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${port} is already in use, so this copy did not start.`);
    console.error(`The dashboard is probably running already: open ${where}/`);
    console.error('To restart it with the latest code, run start-dashboard.bat and choose 1 (Build and restart),');
    console.error('or click Stop and then Start in bat-launcher.hta.');
    console.error(`If another program uses this port, set "port" in accounts.json to a free one, such as ${port + 10}.`);
    process.exit(3);
  }
  if (err.code === 'EACCES') {
    console.error(`\nWindows did not allow the dashboard to use port ${port}. Set "port" in accounts.json to another one, such as ${port + 10}.`);
    process.exit(3);
  }
  throw err;
}
await dashboard.start();
// the second connection to Tradetron: this PC only, and only for accounts with "connect": true
if (!demo && !publicServer && config.accounts.some((a) => a.connect)) {
  const connect = new Connect({
    dir: config.dataDir || path.join(ROOT, 'data'),
    redirect: `http://127.0.0.1:${port}/connect/callback`,
    ledger: dashboard.positions.ledger,
    deployments: (id) => dashboard.connectDeployments(id),
  });
  await connect.load(config.accounts.filter((a) => a.connect).map((a) => a.id));
  dashboard.setConnect(connect);
  const tick = () => dashboard.syncConnected();
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}
// copies the saved data to Supabase for the website, once its key is in supabase.local.json
const cloud = !demo && !publicServer ? await cloudSettings(ROOT) : null;
if (cloud) {
  const publisher = new Publisher({ dataDir: config.dataDir || path.join(ROOT, 'data'), settings: cloud, accountIds: config.accounts.map((a) => a.id) });
  await publisher.load();
  dashboard.setPublisher(publisher);
  setInterval(() => dashboard.publishEndOfDay(), 5 * 60_000).unref();
}
console.log(`Tradetron dashboard${demo ? ' (DEMO DATA)' : ''} running at ${where}`);
if (config.setupError) console.warn(`Setup needed: ${config.setupError}`);
for (const w of config.configWarnings || []) console.warn(`Config warning: ${w}`);
if (!demo) console.log(`Accounts: ${config.accounts.map((a) => a.name).join(', ') || 'none'}`);
if (auth.enabled) {
  console.log('Sign-in is on. Each person has their own page:');
  for (const u of auth.users) {
    const n = config.accounts.filter((a) => (a.usernames || []).includes(u)).length;
    const how = publicServer ? 'add it to TT_PASSWORDS_JSON' : 'start-dashboard.bat, choose 3';
    console.log(`  ${where}/u/${u}/  (${n} account${n === 1 ? '' : 's'}${auth.hasPassword(u) ? '' : `, no password yet: ${how}`})`);
  }
  console.log(`Local API: send your username and password (HTTP Basic). Try it at ${where}/docs/ (click Authorize) or ${where}/u/<username>/docs/`);
} else {
  console.log(`Local API: ${where}/api/accounts and ${where}/api/notifications (try them at ${where}/docs)`);
}
if (config.noPasswords) {
  if (!auth.enabled) {
    console.warn('noPasswords has no effect: sign-in is off already.');
  } else {
    console.warn(`noPasswords is ON: no password is asked for. Anyone who opens ${where}/u/<username>/ sees that person's accounts, so keep the usernames secret.`);
  }
}
if (config.localNoAuth) {
  if (publicServer) {
    console.warn('localNoAuth is ignored: this copy answers on the network, so every call needs a sign-in.');
  } else if (!auth.enabled) {
    console.warn('localNoAuth has no effect: sign-in is off, so the local API is already open to this PC.');
  } else {
    console.warn(`localNoAuth is ON: any program on this PC can read every account at ${where}/api/... without a password. The pages under /u/<username>/ still need sign-in.`);
  }
}
