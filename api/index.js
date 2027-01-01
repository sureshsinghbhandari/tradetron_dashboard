/**
 * The dashboard on Vercel. vercel.json sends every address here (one function), and this hands each
 * request to the same handler the PC version uses. What differs on Vercel:
 *
 * - Settings come from the project's Environment Variables, never from the repo:
 *     TT_ACCOUNTS_JSON   the text of accounts.json (holds the API keys: mark it Sensitive)
 *     TT_PASSWORDS_JSON  the text of passwords.json (made on the PC: start-dashboard.bat, option 3)
 *     TT_BROKER_KEY      with SUPABASE_URL and SUPABASE_SECRET_KEY: turns on the Broker Token tab
 *     TT_TIMEZONE        your time zone, e.g. America/New_York (Vercel does not allow TZ)
 * - Nothing runs between requests, so an open page is what refreshes its accounts (at the usual
 *   refreshSeconds), and nobody's keys are used while nobody looks.
 * - There is no lasting disk: files go to /tmp, kept only while Vercel keeps this copy running.
 *   Notifications come back from Tradetron (it keeps 24 hours); the P&L curve covers the time a
 *   page was open.
 * - Sign-ins are signed cookies, so they survive Vercel starting a fresh copy.
 */
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Auth } from '../src/auth.js';
import { BrokerLogins, cloudSource } from '../src/broker-login.js';
import { cloudSettings, newestPublished, pullPublished } from '../src/cloud.js';
import { loadConfig } from '../src/config.js';
import { Connect } from '../src/connect.js';
import { Dashboard } from '../src/dashboard.js';
import { createHandler } from '../src/http.js';
import { createTradetronClient } from '../src/tradetron.js';

// Vercel's own waitUntil (what @vercel/functions calls): keeps a refresh going after the answer.
const waitUntil = (promise) => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(promise);

let ready = null;
let published = null; // { settings, newest, checkedAt }: what this copy read from Supabase
const RECHECK_MS = 5 * 60_000;

/** After a new publish, this copy starts over so it reads it. */
async function freshen() {
  if (!published || Date.now() - published.checkedAt < RECHECK_MS) return;
  published.checkedAt = Date.now();
  try {
    if ((await newestPublished(published.settings)) !== published.newest) ready = null;
  } catch (err) {
    console.error(`[publish] could not check for newer data: ${err.message}`);
  }
}

async function build() {
  process.env.TT_DATA_DIR ||= '/tmp/tradetron-dashboard';
  const setting = (name) => (process.env[name]?.trim() ? process.env[name] : null);
  if (!setting('TT_ACCOUNTS_JSON')) {
    return { problem: 'Add the TT_ACCOUNTS_JSON environment variable (the text of accounts.json), then redeploy.' };
  }
  const config = await loadConfig();
  if (config.setupError) return { problem: config.setupError };
  config.hosted = true;
  config.onDemand = true; // whatever refreshWhenClosed says

  const passwordsJson = setting('TT_PASSWORDS_JSON');
  const auth = new Auth({
    users: config.users || [],
    passwordsJson,
    passwordsFile: path.join(config.dataDir, 'passwords.json'),
    sessionsFile: path.join(config.dataDir, 'sessions.json'),
    persist: false,
    // the password hashes are secret, so they make a good key; a new password ends old sign-ins
    sessionSecret: setting('TT_SESSION_SECRET') || (passwordsJson ? createHash('sha256').update(`tradetron-dashboard\n${passwordsJson}`).digest() : randomBytes(32)),
  });
  try {
    await auth.load();
  } catch (err) {
    return { problem: `The TT_PASSWORDS_JSON setting is not valid (${err.message}). Paste the whole passwords.json there.` };
  }
  if (!auth.enabled) {
    // on the internet, never show accounts without a password
    return { problem: 'No account in TT_ACCOUNTS_JSON has a "username", so the dashboard stays closed. Give each account a "username".' };
  }

  // the data the PC published (see src/cloud.js), read into the temporary folder before the dashboard opens it
  const cloud = await cloudSettings(process.cwd());
  // order history and P&L are not put behind a username alone, unless the owner says so
  const open = config.noPasswords && !setting('TT_PUBLISHED_WITHOUT_PASSWORDS');
  published = null;
  if (cloud && !open) {
    try {
      const newest = await newestPublished(cloud);
      await pullPublished(cloud, config.dataDir);
      published = { settings: cloud, newest, checkedAt: Date.now() };
    } catch (err) {
      console.error(`[publish] could not read the published data: ${err.message}`);
    }
  } else if (cloud) {
    console.warn('[publish] published data is not shown: sign-in is without passwords (see README)');
  }

  const dashboard = new Dashboard(config, {
    clientFactory: (account) => createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey }),
    keepAlive: waitUntil,
  });
  await dashboard.start();
  if (published) {
    // reads only: the website holds no sign-in, so nothing here asks Tradetron for orders
    const connect = new Connect({ dir: config.dataDir, redirect: null, ledger: dashboard.positions.ledger, deployments: (id) => dashboard.connectDeployments(id) });
    await connect.load(config.accounts.map((a) => a.id));
    dashboard.setConnect(connect);
  }
  // the Broker Token tab: needs the same three settings as the daily GitHub run
  const brokerKeySetting = setting('TT_BROKER_KEY')?.trim();
  const brokers = cloud && brokerKeySetting ? new BrokerLogins({ source: cloudSource({ settings: cloud, key: brokerKeySetting }), online: true }) : null;
  const handler = createHandler({ dashboard, config, auth, host: '0.0.0.0', port: 443, launchExplorer: false, publicServer: true, brokers });
  return { handler };
}

export default async function vercel(req, res) {
  let app;
  try {
    await freshen();
    app = await (ready ??= build());
  } catch (err) {
    ready = null;
    app = { problem: `Could not start: ${err.message}` };
  }
  if (app.problem) {
    ready = null; // read the settings again next time
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    return res.end(`Tradetron dashboard: setup needed.\n\n${app.problem}\n\nSee "Running it on Vercel" in the README.\n`);
  }
  return app.handler(req, res);
}
