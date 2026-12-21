import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Auth, hashPassword, parseBasicAuth, verifyPassword } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { Dashboard } from '../src/dashboard.js';
import { DemoMarket } from '../src/demo.js';
import { createHandler } from '../src/http.js';

// test-only passwords
const PW = { alex: 'alex-test-pw', sam: 'sam-test-pw' };

/**
 * A demo dashboard where alex has Personal, US and Old account, sam has Family and HUF, served on a
 * free port. Returns helpers that call it like a browser would.
 */
async function start({ users = true, localNoAuth = false, noPasswords = false, hosted = false, publicServer = false } = {}) {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.localNoAuth = localNoAuth;
  config.noPasswords = noPasswords;
  config.hosted = hosted;
  config.accounts = market.accountList({ users });
  config.users = [...new Set(config.accounts.flatMap((a) => a.usernames))].sort();
  config.exportDir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-exports-'));
  const calls = new Map(); // account id -> calls to Tradetron with its key
  const clientFactory = (a) => {
    const client = market.clientFor(a);
    const get = client.get.bind(client);
    client.get = (...args) => (calls.set(a.id, (calls.get(a.id) || 0) + 1), get(...args));
    return client;
  };
  const dashboard = new Dashboard(config, { clientFactory, persist: false });
  dashboard.history.seed([
    { t: 1, live: { INR: 600, USD: 5 }, paper: {}, byAccount: { 'demo-1': { live: { INR: 100 }, paper: {} }, 'demo-2': { live: { INR: 500 }, paper: {} }, 'demo-4': { live: { USD: 5 }, paper: {} } } },
  ]);
  await Promise.all(dashboard.workers.map((w) => w.cycle().catch(() => {})));
  const auth = new Auth({ users: config.users, persist: false });
  for (const [u, p] of Object.entries(PW)) if (config.users.includes(u)) await auth.setPassword(u, p);
  const server = http.createServer(createHandler({ dashboard, config, auth, host: '127.0.0.1', port: 0, launchExplorer: false, publicServer }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (p, { method = 'GET', body, cookie, basic, headers = {} } = {}) => {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookie) h.Cookie = cookie;
    if (basic) h.Authorization = `Basic ${Buffer.from(basic).toString('base64')}`;
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a page
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const signIn = async (u, password = PW[u], extra = {}) => {
    const r = await call(`/u/${u}/api/login`, { method: 'POST', body: { password, ...extra } });
    const set = r.headers.get('set-cookie') || '';
    return { ...r, cookie: set.split(';')[0], setCookie: set };
  };
  const close = async () => {
    await new Promise((r) => server.close(r));
    await rm(config.exportDir, { recursive: true, force: true });
  };
  return { call, signIn, close, config, auth, dashboard, calls };
}

const names = (state) => state.accounts.map((a) => a.name).sort();

test('passwords are stored as scrypt hashes and checked in constant time', async () => {
  const h = await hashPassword('correct horse');
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.ok(!h.includes('correct horse'));
  assert.equal(await verifyPassword('correct horse', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
  assert.deepEqual(parseBasicAuth(`Basic ${Buffer.from('sam:a:b').toString('base64')}`), { username: 'sam', password: 'a:b' });
  assert.equal(parseBasicAuth('Bearer x'), null);
});

test('usernames in accounts.json: read, checked, and an account without one is shown to nobody', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-users-'));
  const file = path.join(dir, 'accounts.json');
  await writeFile(file, JSON.stringify({ accounts: [
    { name: 'Mine', apiKey: 'ttk_1', username: 'Alex' },
    { name: 'Hers', apiKey: 'ttk_2', username: 'sam' },
    { name: 'Shared', apiKey: 'ttk_3', username: ['alex', 'sam'] },
    { name: 'Nobody', apiKey: 'ttk_4' },
    { name: 'Bad', apiKey: 'ttk_5', username: 'no spaces please' },
  ] }));
  process.env.TT_CONFIG = file;
  try {
    const c = await loadConfig();
    assert.deepEqual(c.users, ['alex', 'sam']);
    assert.deepEqual(Object.fromEntries(c.accounts.map((a) => [a.name, a.usernames])), { Mine: ['alex'], Hers: ['sam'], Shared: ['alex', 'sam'], Nobody: [], Bad: [] });
    const w = c.configWarnings.join('\n');
    assert.match(w, /"Nobody": no "username", so nobody sees it/);
    assert.match(w, /"Bad": username "no spaces please" can only use/);
  } finally {
    delete process.env.TT_CONFIG;
    await rm(dir, { recursive: true, force: true });
  }
});

test('each person sees only their own accounts, history and notifications', async (t) => {
  const s = await start();
  t.after(s.close);
  const alex = await s.signIn('alex');
  const sam = await s.signIn('sam');
  assert.equal(alex.status, 200);
  assert.match(alex.setCookie, /Path=\/u\/alex\/; HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(alex.setCookie, /Max-Age/, 'not "stay signed in": ends with the browser');

  const a = (await s.call('/u/alex/api/state', { cookie: alex.cookie })).json;
  const b = (await s.call('/u/sam/api/state', { cookie: sam.cookie })).json;
  assert.equal(a.user, 'alex');
  assert.deepEqual(names(a), ['Demo · Old account (expired key)', 'Demo · Personal (Zerodha)', 'Demo · US (Tradier)']);
  assert.deepEqual(names(b), ['Demo · Family (Dhan)', 'Demo · HUF (Angel One)']);

  // the P&L curve is added up again from each person's own accounts
  const ha = (await s.call('/u/alex/api/history', { cookie: alex.cookie })).json.points[0];
  const hb = (await s.call('/u/sam/api/history', { cookie: sam.cookie })).json.points[0];
  assert.deepEqual([ha.live, Object.keys(ha.byAccount).sort()], [{ INR: 100, USD: 5 }, ['demo-1', 'demo-4']]);
  assert.deepEqual([hb.live, Object.keys(hb.byAccount)], [{ INR: 500 }, ['demo-2']]);

  const acc = (await s.call('/u/sam/api/accounts', { cookie: sam.cookie })).json.data.accounts.map((x) => x.id);
  assert.deepEqual(acc.sort(), ['demo-2', 'demo-3']);

  // asking for the other person's account or deployment finds nothing
  assert.equal((await s.call('/u/sam/api/notifications?account=demo-1', { cookie: sam.cookie })).status, 404);
  assert.equal((await s.call('/u/sam/api/raw?account=demo-1', { cookie: sam.cookie })).status, 404);
  const alexDep = a.accounts.find((x) => x.id === 'demo-1').deployments[0].id;
  const q = (await s.call(`/u/sam/api/notifications?deployment=${alexDep}`, { cookie: sam.cookie })).json.data;
  assert.equal(q.total, 0);
  const imp = await s.call('/u/sam/api/notifications/import', { method: 'POST', cookie: sam.cookie, body: { deployment: String(alexDep), data: '[]' } });
  assert.equal(imp.status, 404);
  assert.equal((await s.call('/u/sam/api/refresh', { method: 'POST', cookie: sam.cookie, body: { accountId: 'demo-1' } })).json.queued, 0);
});

test("a signed-in page refreshes only that person's accounts: nobody else's keys are used", async (t) => {
  const s = await start();
  t.after(s.close);
  const settled = async () => {
    while (s.dashboard.workers.some((w) => w.inflight)) await new Promise((r) => setTimeout(r, 50));
  };
  const usedBy = async (u) => {
    const { cookie } = await s.signIn(u);
    s.calls.clear();
    await s.call(`/u/${u}/api/state`, { cookie }); // the page opens: its accounts are due
    await s.call(`/u/${u}/api/notifications?refresh=1`, { cookie });
    await s.call(`/u/${u}/api/refresh`, { method: 'POST', cookie, body: {} }); // Refresh now
    await s.call(`/u/${u}/api/state`, { cookie });
    await settled();
    return [...s.calls.keys()].sort();
  };
  for (const w of s.dashboard.workers) w.nextRefreshAt = null; // every account due, as after a break
  assert.deepEqual(await usedBy('alex'), ['demo-1', 'demo-4', 'demo-5']);
  for (const w of s.dashboard.workers) w.nextRefreshAt = null;
  assert.deepEqual(await usedBy('sam'), ['demo-2', 'demo-3']);
});

test('a cookie only opens its own page; no cookie, a wrong one or a signed-out one opens nothing', async (t) => {
  const s = await start();
  t.after(s.close);
  const alex = await s.signIn('alex');
  // alex's cookie sent to sam's page (a browser wouldn't even send it there)
  assert.equal((await s.call('/u/sam/api/state', { cookie: alex.cookie.replace('ttdash_alex', 'ttdash_sam') })).status, 401);
  assert.equal((await s.call('/u/sam/api/state', { cookie: alex.cookie })).status, 401);
  assert.equal((await s.call('/u/alex/api/state')).status, 401);
  assert.equal((await s.call('/u/alex/api/state', { cookie: 'ttdash_alex=forged' })).status, 401);
  // the whole dashboard is not open at / any more
  assert.equal((await s.call('/api/state')).status, 401);
  assert.equal((await s.call('/api/accounts')).status, 401);

  // the page itself: the sign-in form until signed in
  assert.match((await s.call('/u/alex/')).text, /id="password"/);
  assert.match((await s.call('/u/alex/', { cookie: alex.cookie })).text, /src="app\.js"/);
  // no page at / and nothing that names who uses the dashboard
  for (const p of ['/', '/index.html', '/login.html']) {
    const r = await s.call(p);
    assert.deepEqual([p, r.status, r.text], [p, 404, 'Not found']);
  }
  // the Swagger page needs no sign-in on this PC (it names nobody); the calls it makes still do
  assert.equal((await s.call('/docs')).headers.get('location'), '/docs/');
  const docs = await s.call('/docs/');
  assert.equal(docs.status, 200);
  assert.match(docs.text, /swagger-ui/);
  assert.equal((await s.call('/docs/swagger-ui-bundle.js')).status, 200);
  assert.equal((await s.call('/api/openapi.json')).status, 200);
  const spec = (await s.call('/api/openapi.json')).text;
  for (const w of s.dashboard.workers) {
    assert.ok(!spec.includes(w.account.name) && !spec.includes(w.account.id), `the open description names no account: ${w.account.id}`);
  }
  assert.equal((await s.call('/api/accounts')).status, 401, 'the docs are open, the data is not');
  assert.equal((await s.call('/u/alex')).headers.get('location'), '/u/alex/');
  assert.equal((await s.call('/u/Alex/docs')).headers.get('location'), '/u/alex/docs');

  const out = await s.call('/u/alex/api/logout', { method: 'POST', cookie: alex.cookie, body: {} });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await s.call('/u/alex/api/state', { cookie: alex.cookie })).status, 401, 'the old cookie is dead after sign-out');
});

test('wrong passwords are refused, then locked for a minute; "stay signed in" keeps the cookie 30 days', async (t) => {
  const s = await start();
  t.after(s.close);
  const wrong = await s.signIn('alex', 'nope');
  assert.deepEqual([wrong.status, wrong.json.error], [401, 'Wrong password.'], 'the address says whose page it is: only the password can be wrong');
  assert.equal((await s.signIn('nobody', 'whatever')).status, 401);
  assert.equal((await s.call('/u/alex/api/login', { method: 'POST', body: { password: PW.alex }, headers: { Origin: 'http://evil.example' } })).status, 403);
  for (let i = 0; i < 4; i++) await s.signIn('alex', 'nope'); // 5 wrong in a row: locked
  const locked = await s.signIn('alex', 'nope');
  assert.equal(locked.status, 429);
  assert.equal((await s.signIn('alex')).status, 429, 'even the right password waits out the lock');
  assert.equal((await s.signIn('sam', PW.sam, { remember: true })).setCookie.includes(`Max-Age=${30 * 86400}`), true);
});

test('scripts sign in with HTTP Basic and see only their own accounts', async (t) => {
  const s = await start();
  t.after(s.close);
  const r = await s.call('/api/accounts', { basic: `sam:${PW.sam}` });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data.accounts.map((x) => x.id).sort(), ['demo-2', 'demo-3']);
  assert.equal((await s.call('/api/accounts', { basic: `sam:${PW.alex}` })).status, 401);
  assert.equal((await s.call('/u/alex/api/accounts', { basic: `sam:${PW.sam}` })).status, 401, "sam's password doesn't open alex's page");
  // open to all, and without names or amounts
  const st = (await s.call('/api/status')).json;
  assert.deepEqual([st.signIn, st.accounts.length], [true, 5]);
  assert.doesNotMatch(JSON.stringify(st), /alex|sam|Zerodha|pnl/i);
  assert.doesNotMatch((await s.call('/api/accounts')).text, /alex|sam/, 'the refusal names nobody');
  assert.equal((await s.call('/u/alex/api/openapi.json')).json.servers[0].url.endsWith('/u/alex'), true);
});

test('localNoAuth: on this PC the API answers without a sign-in, for every account; off, on a server, or with credentials it does not', async (t) => {
  // off (the default): nothing without a sign-in
  const off = await start();
  t.after(off.close);
  assert.equal((await off.call('/api/accounts')).status, 401);
  assert.doesNotMatch((await off.call('/api/openapi.json')).json.info.description, /localNoAuth/);

  const s = await start({ localNoAuth: true });
  t.after(s.close);
  const all = s.dashboard.workers.map((w) => w.account.id).sort();
  // every account, with no username or password
  const accounts = await s.call('/api/accounts');
  assert.equal(accounts.status, 200);
  assert.deepEqual(accounts.json.data.accounts.map((a) => a.id).sort(), all);
  assert.deepEqual(names((await s.call('/api/state')).json), s.dashboard.workers.map((w) => w.account.name).sort());
  assert.equal((await s.call('/api/history')).status, 200);
  assert.equal((await s.call('/api/notifications?limit=1')).status, 200);
  // what it writes goes to the exports folder itself, not to a person's folder
  const saved = await s.call('/api/notifications/save', { method: 'POST', body: { filters: {}, format: 'json', filename: 'no-auth' } });
  assert.equal(saved.status, 201);
  assert.equal(path.dirname(saved.json.data.path), s.config.exportDir);
  // the description says so
  assert.match((await s.call('/api/openapi.json')).json.info.description, /localNoAuth/);

  // credentials still count: sam sees sam's accounts only, a wrong password is refused, not waved through
  const sam = await s.call('/api/accounts', { basic: `sam:${PW.sam}` });
  assert.deepEqual(sam.json.data.accounts.map((a) => a.id).sort(), ['demo-2', 'demo-3']);
  assert.equal((await s.call('/api/accounts', { basic: 'sam:wrong' })).status, 401);
  // a person's own page and its API are still theirs alone, and there is still no page at /
  assert.equal((await s.call('/u/alex/api/accounts')).status, 401);
  assert.equal((await s.call('/u/alex/api/state', { cookie: 'ttdash_alex=forged' })).status, 401);
  assert.equal((await s.call('/')).status, 404);
  assert.doesNotMatch((await s.call('/u/alex/api/openapi.json')).json.info.description, /localNoAuth/, "alex's own page does not claim it");

  // a server ignores it, whichever way it knows it is one
  for (const opts of [{ hosted: true }, { publicServer: true }]) {
    const srv = await start({ localNoAuth: true, ...opts });
    t.after(srv.close);
    assert.equal((await srv.call('/api/accounts')).status, 401, `ignored on a server: ${JSON.stringify(opts)}`);
    assert.equal((await srv.call('/api/state')).status, 401);
  }
});

test('localNoAuth in accounts.json: only a real true turns it on', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-noauth-'));
  const file = path.join(dir, 'accounts.json');
  const read = async (value) => {
    await writeFile(file, JSON.stringify({ accounts: [{ name: 'Mine', apiKey: 'ttk_1', username: 'alex' }], ...(value === undefined ? {} : { localNoAuth: value }) }));
    return loadConfig();
  };
  process.env.TT_CONFIG = file;
  try {
    assert.equal((await read()).localNoAuth, false, 'off unless asked for');
    assert.equal((await read(true)).localNoAuth, true);
    assert.equal((await read(false)).localNoAuth, false);
    for (const slip of ['true', 'yes', 1]) {
      const c = await read(slip);
      assert.equal(c.localNoAuth, false, `${JSON.stringify(slip)} is not a true`);
      assert.match(c.configWarnings.join('\n'), /localNoAuth .* must be true or false/);
    }
  } finally {
    delete process.env.TT_CONFIG;
    await rm(dir, { recursive: true, force: true });
  }
});

test("each person's exports go to their own folder", async (t) => {
  const s = await start();
  t.after(s.close);
  const sam = await s.signIn('sam');
  const r = await s.call('/u/sam/api/notifications/save', { method: 'POST', cookie: sam.cookie, body: { filters: {}, format: 'csv', filename: 'x' } });
  assert.equal(r.status, 201);
  assert.equal(path.dirname(r.json.data.path), path.join(s.config.exportDir, 'sam'));
  const opened = await s.call('/u/sam/api/exports/open', { method: 'POST', cookie: sam.cookie, body: { path: '../alex/secret.csv' } });
  assert.equal(opened.status, 400, "can't reach into the other person's folder");
});

test('without any username, nothing changes: no sign-in, everything at /', async (t) => {
  const s = await start({ users: false });
  t.after(s.close);
  assert.equal((await s.call('/api/state')).json.accounts.length, 5);
  assert.match((await s.call('/')).text, /src="app\.js"/);
  assert.equal((await s.call('/u/alex/')).headers.get('location'), '/');
  assert.equal((await s.call('/api/status')).json.signIn, false);
});

test('a password set while the dashboard runs works at once and signs that person out', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = { passwordsFile: path.join(dir, 'passwords.json'), sessionsFile: path.join(dir, 'data', 'sessions.json') };
  const server = new Auth({ users: ['alex'], ...files });
  await server.load();
  const script = new Auth({ users: ['alex'], ...files });
  await script.setPassword('alex', 'first-pw');
  assert.equal(await server.checkPassword('alex', 'first-pw'), true);
  const token = await server.createSession('alex');
  assert.equal(server.sessionUser(token), 'alex');
  assert.doesNotMatch(await readFile(files.sessionsFile, 'utf8'), new RegExp(token), 'only a hash of the token is saved');

  await new Promise((r) => setTimeout(r, 20)); // a new file time
  await script.setPassword('alex', 'second-pw');
  await server.reloadPasswords();
  assert.equal(server.sessionUser(token), null);
  assert.equal(await server.checkPassword('alex', 'first-pw'), false);
  assert.equal(await server.checkPassword('alex', 'second-pw'), true);
  assert.doesNotMatch(await readFile(files.passwordsFile, 'utf8'), /second-pw/);
});

test('noPasswords: /u/<username>/ opens with no password, on any host, and / still shows nothing', async (t) => {
  const off = await start();
  t.after(off.close);
  assert.equal((await off.call('/u/alex/api/accounts')).status, 401, 'the default: a password is needed');

  // on this PC, through a proxy or tunnel, and as a server: all the same
  for (const opts of [{}, { hosted: true }, { publicServer: true }]) {
    const s = await start({ noPasswords: true, ...opts });
    t.after(s.close);
    for (const h of [{}, { 'X-Forwarded-For': '203.0.113.9' }]) {
      assert.equal((await s.call('/u/alex/', { headers: h })).status, 200);
      assert.doesNotMatch((await s.call('/u/alex/', { headers: h })).text, /id="loginForm"|login\.js/);
      assert.deepEqual((await s.call('/u/alex/api/accounts', { headers: h })).json.data.accounts.map((a) => a.id).sort(), ['demo-1', 'demo-4', 'demo-5']);
      assert.deepEqual((await s.call('/u/sam/api/accounts', { headers: h })).json.data.accounts.map((a) => a.id).sort(), ['demo-2', 'demo-3']);
    }
    assert.equal((await s.call('/u/sam/api/state')).json.accounts.length, 2);
    // the username in the address is a must: nothing at /, nothing for the API without it
    assert.equal((await s.call('/')).status, 404);
    assert.equal((await s.call('/index.html')).status, 404);
    assert.equal((await s.call('/api/accounts')).status, 401);
    assert.equal((await s.call('/api/state')).status, 401);
    // a name that is not a user is no page; one person cannot reach another's account
    assert.equal((await s.call('/u/nobody/')).status, 404);
    assert.equal((await s.call('/u/nobody/api/accounts')).status, 404);
    assert.equal((await s.call('/u/sam/api/accounts/demo-1/state')).status, 404);
  }
});
