/**
 * The dashboard on Vercel. vercel.json sends every address here (one function), and this hands each
 * request to the same handler the PC version uses. What differs on Vercel:
 *
 * - Settings come from the project's Environment Variables, never from the repo:
 *     TT_ACCOUNTS_JSON   the text of accounts.json (holds the API keys: mark it Sensitive)
 *     TT_PASSWORDS_JSON  the text of passwords.json (made on the PC: start-dashboard.bat, option 3)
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
import { loadConfig } from '../src/config.js';
import { Dashboard } from '../src/dashboard.js';
import { createHandler } from '../src/http.js';
import { createTradetronClient } from '../src/tradetron.js';

// Vercel's own waitUntil (what @vercel/functions calls): keeps a refresh going after the answer.
const waitUntil = (promise) => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(promise);

let ready = null;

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

  const dashboard = new Dashboard(config, {
    clientFactory: (account) => createTradetronClient({ baseUrl: config.baseUrl, apiKey: account.apiKey }),
    keepAlive: waitUntil,
  });
  await dashboard.start();
  const handler = createHandler({ dashboard, config, auth, host: '0.0.0.0', port: 443, launchExplorer: false, publicServer: true });
  return { handler };
}

export default async function vercel(req, res) {
  let app;
  try {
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
