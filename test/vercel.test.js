import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Auth, hashPassword } from '../src/auth.js';
import { DemoMarket } from '../src/demo.js';

const PW = 'vercel-test-password'; // test-only

test('signed sign-ins: work with no storage, and refuse tampering, expiry and an old password', async () => {
  let now = Date.now();
  const make = async (hash) => {
    const auth = new Auth({
      users: ['alex', 'sam'],
      passwordsJson: JSON.stringify({ users: { alex: hash, sam: await hashPassword('sam-password') } }),
      persist: false,
      sessionSecret: 'test-secret',
      now: () => now,
    });
    await auth.load();
    return auth;
  };
  const hash = await hashPassword(PW);
  const auth = await make(hash);
  const token = await auth.createSession('alex');
  assert.equal(auth.sessionUser(token), 'alex');
  assert.equal((await make(hash)).sessionUser(token), 'alex', 'a fresh copy (cold start) still knows the sign-in');

  const [body, sig] = token.split('.');
  const asSam = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), u: 'sam' })).toString('base64url');
  assert.equal(auth.sessionUser(`${asSam}.${sig}`), null, 'cannot turn into someone else');
  assert.equal(auth.sessionUser(`${body}.${sig.slice(1)}x`), null);
  assert.equal(auth.sessionUser('nonsense'), null);
  assert.equal((await make(await hashPassword('a-new-password'))).sessionUser(token), null, 'a new password ends old sign-ins');
  now += 13 * 3_600_000;
  assert.equal(auth.sessionUser(token), null, 'a short sign-in ends after 12 hours');
});

test('on Vercel: one function, signed cookies, and only the accounts someone looks at are refreshed', async (t) => {
  // a stand-in for Tradetron's API, answering with demo data per key
  const market = new DemoMarket();
  const accounts = market.accountList();
  const calls = [];
  const fake = http.createServer(async (req, res) => {
    const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
    calls.push({ key, url: req.url });
    const i = Number(/^ttk_fake_(\d)$/.exec(key)?.[1]);
    try {
      const body = await market.clientFor(accounts[i]).get(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    } catch (err) {
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: false, message: err.message }));
    }
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-vercel-'));
  const saved = { ...process.env };
  t.after(async () => {
    for (const k of ['TT_ACCOUNTS_JSON', 'TT_PASSWORDS_JSON', 'TT_DATA_DIR', 'TT_CONFIG', 'TT_SESSION_SECRET']) {
      if (saved[k] == null) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await new Promise((r) => fake.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    TT_DATA_DIR: dir,
    TT_ACCOUNTS_JSON: JSON.stringify({
      baseUrl: `http://127.0.0.1:${fake.address().port}`,
      callsPerMinute: 600, // the stand-in has no limit; keeps the test quick
      accounts: [
        { name: 'Test A', apiKey: 'ttk_fake_0', username: 'alex' },
        { name: 'Test B', apiKey: 'ttk_fake_1', username: 'sam' },
      ],
    }),
    TT_PASSWORDS_JSON: Buffer.from(JSON.stringify({ users: { alex: await hashPassword(PW) } })).toString('base64'),
  });
  delete process.env.TT_SESSION_SECRET;

  // each import with a new query is a new copy of the function, like a Vercel cold start
  const serve = async (copy) => {
    const { default: handler } = await import(`../api/index.js?copy=${copy}`);
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    return (p, { method = 'GET', body, cookie } = {}) =>
      new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request(`http://127.0.0.1:${server.address().port}${p}`, {
          method,
          headers: {
            Host: 'dash-test.vercel.app',
            'X-Forwarded-Proto': 'https',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Origin: 'https://dash-test.vercel.app' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
          },
        });
        req.on('response', (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(data);
      });
  };

  const call = await serve(1);
  assert.equal((await call('/')).status, 404);
  const page = await call('/u/alex/');
  assert.equal(page.status, 200);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  const login = await call('/u/alex/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /; Secure/);
  const cookie = login.headers['set-cookie'][0].split(';')[0];

  const state = (await call('/u/alex/api/state', { cookie })).json();
  assert.deepEqual(state.accounts.map((a) => [a.name, a.status]), [['Test A', 'ok']], 'the first look waits for the data');
  assert.ok(state.accounts[0].deployments.length > 0);
  assert.equal(state.hosted, true);
  assert.equal((await call('/u/alex/docs/', { cookie })).status, 404, 'no Swagger on Vercel');
  assert.equal((await call('/u/alex/api/openapi.json', { cookie })).status, 404);
  assert.ok(calls.length > 0 && calls.every((c) => c.key === 'ttk_fake_0'), "sam's key is not used while nobody looks at sam's page");

  // the first refresh goes on fetching positions after the page has its list: let it finish
  for (let n = -1; n !== calls.length; ) {
    n = calls.length;
    await new Promise((r) => setTimeout(r, 700));
  }
  const before = calls.length;
  await call('/u/alex/api/state', { cookie });
  assert.equal(calls.length, before, 'not again before refreshSeconds');

  assert.equal((await call('/u/alex/api/refresh', { method: 'POST', body: {}, cookie })).status, 202);
  await call('/u/alex/api/state', { cookie }); // starts the asked-for refresh, answers at once
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(calls.length > before, 'Refresh fetches again');

  const fresh = await serve(2);
  assert.equal((await fresh('/u/alex/api/state', { cookie })).status, 200, 'still signed in on a fresh copy');
  assert.equal((await fresh('/u/alex/api/state', { cookie: cookie.slice(0, -2) + 'xx' })).status, 401);
  assert.match((await fresh('/u/sam/api/login', { method: 'POST', body: { password: 'x' } })).text, /TT_PASSWORDS_JSON/);

  delete process.env.TT_ACCOUNTS_JSON;
  const unset = await (await serve(3))('/u/alex/');
  assert.deepEqual([unset.status, /TT_ACCOUNTS_JSON/.test(unset.text)], [503, true]);
});
