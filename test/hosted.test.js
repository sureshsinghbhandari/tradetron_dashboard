import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Auth, hashPassword } from '../src/auth.js';
import { loadConfig, ROOT } from '../src/config.js';
import { Dashboard } from '../src/dashboard.js';
import { DemoMarket } from '../src/demo.js';
import { createHandler } from '../src/http.js';

const PW = 'hosted-test-pw'; // test-only

/** Runs loadConfig with some environment settings, then puts them back. */
async function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) {
    before[k] = process.env[k];
    if (vars[k] == null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('accounts come from the TT_ACCOUNTS_JSON setting (as JSON or base64); everything lives under TT_DATA_DIR', async () => {
  const json = JSON.stringify({ accounts: [{ name: 'One', apiKey: 'ttk_1', username: 'alex' }], timezone: 'Asia/Kolkata' });
  for (const value of [json, Buffer.from(json).toString('base64')]) {
    const c = await withEnv({ TT_ACCOUNTS_JSON: value, TT_DATA_DIR: '/srv/data', TT_CONFIG: null }, () => loadConfig());
    assert.deepEqual([c.setupError, c.accounts.map((a) => a.name), c.users, c.configFromEnv], [undefined, ['One'], ['alex'], true]);
    assert.equal(c.dataDir, path.resolve('/srv/data'));
    assert.equal(c.exportDir, path.resolve('/srv/data/exports'));
    assert.equal(c.cacheDir, path.resolve('/srv/data/.cache'));
  }
  const bad = await withEnv({ TT_ACCOUNTS_JSON: '{ not json' }, () => loadConfig());
  assert.match(bad.setupError, /TT_ACCOUNTS_JSON setting is not valid JSON/);
});

test('passwords come from the TT_PASSWORDS_JSON setting and cannot be changed there', async () => {
  const text = JSON.stringify({ users: { alex: await hashPassword(PW) } });
  const auth = new Auth({ users: ['alex'], passwordsJson: Buffer.from(text).toString('base64'), persist: false });
  await auth.load();
  assert.equal(await auth.checkPassword('alex', PW), true);
  await assert.rejects(auth.setPassword('alex', 'another-pw'), /TT_PASSWORDS_JSON/);
});

test('on a server: HTTPS only, Secure cookie, any host name, no exports folder, longer locks', async (t) => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList({ users: true });
  config.users = ['alex', 'sam'];
  config.hosted = true;
  const dashboard = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const auth = new Auth({ users: config.users, persist: false });
  await auth.setPassword('alex', PW);
  const server = http.createServer(createHandler({ dashboard, config, auth, host: '0.0.0.0', port: 0, launchExplorer: false, publicServer: true }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const site = 'dash.example.app'; // the host's address, as its proxy passes it on
  // http.request, not fetch: fetch won't send another Host header
  const call = (p, { method = 'GET', body, proto = 'https', cookie, origin } = {}) =>
    new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request(base + p, {
        method,
        headers: {
          Host: site,
          'X-Forwarded-Proto': proto,
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(origin ? { Origin: origin } : {}),
        },
      });
      req.on('response', (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          const h = res.headers;
          resolve({ status: res.statusCode, headers: { get: (k) => [].concat(h[k.toLowerCase()] ?? []).join(', ') || null }, json: async () => JSON.parse(text) });
        });
      });
      req.on('error', reject);
      req.end(data);
    });

  const plain = await call('/u/alex/', { proto: 'http' });
  assert.deepEqual([plain.status, plain.headers.get('location')], [301, `https://${site}/u/alex/`]);

  const page = await call('/u/alex/');
  assert.equal(page.status, 200, 'a host name other than localhost is fine on a server');
  assert.match(page.headers.get('strict-transport-security'), /max-age=/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');

  const login = await call('/u/alex/api/login', { method: 'POST', body: { password: PW }, origin: `https://${site}` });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /; Secure/);
  const cookie = setCookie.split(';')[0];
  assert.equal((await call('/u/alex/api/login', { method: 'POST', body: { password: PW }, origin: 'https://evil.example' })).status, 403);

  const state = await (await call('/u/alex/api/state', { cookie })).json();
  assert.equal(state.hosted, true);
  assert.equal((await call('/u/alex/api/exports/open', { method: 'POST', body: {}, cookie })).status, 400);
  assert.equal((await call('/')).status, 404);
  assert.equal((await call('/api/status')).status, 200, 'the health check needs no sign-in');
  for (const p of ['/u/alex/docs/', '/u/alex/docs', '/u/alex/docs/swagger-ui-bundle.js', '/u/alex/api/openapi.json']) {
    assert.equal((await call(p, { cookie })).status, 404, `no Swagger on a server: ${p}`);
  }

  // 5 wrong: locked 1 minute; the next 5 (after the wait) lock 2 minutes, and so on up to 15
  let now = Date.now();
  auth.now = () => now;
  for (let i = 0; i < 5; i++) await auth.checkPassword('sam', 'wrong').catch(() => {});
  assert.ok(Math.abs(auth.lockedFor('sam') - 60_000) < 1000);
  now += 61_000;
  for (let i = 0; i < 5; i++) await auth.checkPassword('sam', 'wrong').catch(() => {});
  assert.ok(Math.abs(auth.lockedFor('sam') - 120_000) < 1000);
});

test('a server without sign-in refuses to start, so no account is ever open to the internet', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-hosted-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOST: '0.0.0.0',
    PORT: '0',
    TT_DATA_DIR: dir,
    TT_ACCOUNTS_JSON: JSON.stringify({ baseUrl: 'http://127.0.0.1:9', accounts: [{ name: 'Open', apiKey: 'ttk_x' }] }),
  };
  delete env.TT_PASSWORDS_JSON;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve('still running');
    }, 15_000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.equal(code, 2, out);
  assert.match(out, /Not starting/);
});
