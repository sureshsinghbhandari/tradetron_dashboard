import http from 'node:http';
import path from 'node:path';
import { loadConfig, ROOT } from './src/config.js';
import { Auth } from './src/auth.js';
import { Dashboard } from './src/dashboard.js';
import { DemoMarket, DEMO_PASSWORD } from './src/demo.js';
import { createHandler } from './src/http.js';
import { createTradetronClient } from './src/tradetron.js';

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
} else {
  dashboard = new Dashboard(config, {
    clientFactory: (account) => createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey }),
  });
}
const host = process.env.HOST || config.host;
const portArg = process.argv.find((a) => a.startsWith('--port='));
const port = Number((portArg && portArg.slice(7)) || process.env.PORT || config.port);

const auth = new Auth({
  users: config.users || [],
  // next to accounts.json; only scrypt hashes, never the passwords
  passwordsFile: path.join(path.dirname(config.configFile || path.join(ROOT, 'accounts.json')), 'passwords.json'),
  sessionsFile: path.join(config.dataDir || path.join(ROOT, 'data'), 'sessions.json'),
  persist: !demo,
});
if (demo && demoUsers) {
  // try sign-in with demo data: the passwords are in README (Several people, one dashboard)
  for (const u of auth.users) await auth.setPassword(u, DEMO_PASSWORD);
}
await auth.load();
const server = http.createServer(createHandler({ dashboard, config, auth, host, port }));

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
console.log(`Tradetron dashboard${demo ? ' (DEMO DATA)' : ''} running at ${where}`);
if (config.setupError) console.warn(`Setup needed: ${config.setupError}`);
for (const w of config.configWarnings || []) console.warn(`Config warning: ${w}`);
if (!demo) console.log(`Accounts: ${config.accounts.map((a) => a.name).join(', ') || 'none'}`);
if (auth.enabled) {
  console.log('Sign-in is on. Each person has their own page:');
  for (const u of auth.users) {
    const n = config.accounts.filter((a) => (a.usernames || []).includes(u)).length;
    console.log(`  ${where}/u/${u}/  (${n} account${n === 1 ? '' : 's'}${auth.hasPassword(u) ? '' : ', no password yet: start-dashboard.bat, choose 3'})`);
  }
  console.log(`Local API: send your username and password (HTTP Basic). Try it at ${where}/u/<username>/docs/`);
} else {
  console.log(`Local API: ${where}/api/accounts and ${where}/api/notifications (try them at ${where}/docs)`);
}
