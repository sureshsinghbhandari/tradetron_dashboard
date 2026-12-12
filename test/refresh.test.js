import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DemoMarket } from '../src/demo.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

/** A dashboard with demo data that records every call to "Tradetron". */
async function make() {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  const all = market.accountList();
  config.accounts = [];
  for (const a of all) {
    // leave out the demo account whose key has expired
    if (await market.clientFor(a).get('/me/deployments?page=1').then(() => true, () => false)) config.accounts.push(a);
  }
  const calls = [];
  const clientFactory = (a) => {
    const client = market.clientFor(a);
    return { get: (url) => (calls.push({ account: a.id, url }), client.get(url)) };
  };
  const dash = new Dashboard(config, { clientFactory, persist: false, historyIntervalMs: 0 });
  const settle = () => Promise.all(dash.workers.map((w) => w.inflight));
  /** As if the last refresh was this long ago. */
  const age = (ms) => {
    const at = new Date(Date.now() - ms);
    for (const w of dash.workers) {
      w.lastUpdated = at.toISOString();
      w.nextRefreshAt = new Date(at.getTime() + 10_000).toISOString();
      w.notif.lastFetchedMs = at.getTime();
      w.askedAt = at.getTime();
    }
  };
  return { dash, calls, settle, age };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('nothing is fetched while no page is open', async () => {
  const { dash, calls, settle, age } = await make();
  await dash.start();
  await pause(300);
  assert.equal(calls.length, 0, 'starting the dashboard fetches nothing');

  await dash.refreshDue(); // a page opens
  assert.ok(dash.workers.every((w) => w.deployments.size > 0), 'the first answer has the lists');
  await settle();
  const n = calls.length;
  await dash.refreshDue(); // the page asks again 5 seconds later
  assert.equal(calls.length, n, 'not again before refreshSeconds');

  age(11_000); // refreshSeconds (10 here) have passed
  await pause(300);
  assert.equal(calls.length, n, 'due, but the page is closed');
  await dash.refreshDue();
  await settle();
  assert.ok(calls.length > n, 'the open page refreshes it');
});

test('opening the page after a break shows current data, not what was there before', async () => {
  const { dash, settle, age } = await make();
  await dash.refreshDue();
  await settle();
  const points = dash.history.get().points.length;

  age(3 * 3_600_000);
  const before = dash.workers.map((w) => w.lastUpdated);
  await dash.refreshDue();
  dash.workers.forEach((w, i) => assert.ok(Date.parse(w.lastUpdated) > Date.parse(before[i]) + 3_600_000, `${w.account.id} is read again before the answer`));
  await settle();
  const added = dash.history.get().points.slice(points);
  assert.ok(added.length > 0);
  for (const p of added) assert.equal(Object.keys(p.byAccount).length, dash.workers.length, 'the curve never mixes old and new');
});

test('an account that fails after a break does not hold up the page', async () => {
  const { dash, settle, age } = await make();
  await dash.refreshDue();
  await settle();
  age(3 * 3_600_000);
  dash.workers[0].client = { get: async () => { throw Object.assign(new Error('HTTP 429'), { status: 429, retryAfter: 600 }); } };
  await dash.refreshDue();
  await settle();
  assert.equal(dash.workers[0].status, 'rate_limited');
  const started = Date.now();
  await dash.refreshDue();
  assert.ok(Date.now() - started < 200);
});

test('a script reading notifications after a break gets the newest ones', async () => {
  const { dash, calls, settle, age } = await make();
  await dash.refreshDue();
  await settle();
  const reads = () => calls.filter((c) => c.url.startsWith('/me/notifications')).length;
  const n = reads();
  await dash.queryNotifications(new URLSearchParams());
  assert.equal(reads(), n, 'just read: no new call');
  age(3 * 3_600_000);
  await dash.queryNotifications(new URLSearchParams());
  assert.ok(reads() > n, 'read again before answering');
});

test('"refreshWhenClosed": true refreshes all the time, as before', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-refresh-'));
  const saved = process.env.TT_CONFIG;
  t.after(async () => {
    if (saved == null) delete process.env.TT_CONFIG;
    else process.env.TT_CONFIG = saved;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.TT_CONFIG = path.join(dir, 'accounts.json');
  const load = async (extra) => {
    await writeFile(process.env.TT_CONFIG, JSON.stringify({ accounts: [{ name: 'Test', apiKey: 'ttk_fake' }], ...extra }));
    const dash = new Dashboard(await loadConfig(), { clientFactory: () => ({}), persist: false });
    let loops = 0;
    for (const w of dash.workers) w.run = async () => void loops++;
    await dash.start();
    return loops;
  };
  assert.equal(await load({}), 0);
  assert.equal(await load({ refreshWhenClosed: true }), 1);
});
