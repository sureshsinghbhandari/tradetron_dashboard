import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportName, fileStamp, localTime, NotificationStore, parseTime, safeFileName, toCsv, toUtcIso } from '../src/notifications.js';
import { DemoMarket } from '../src/demo.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

const account = { id: 'acmecc16b', name: 'AcmeCC16b', market: null };
const n = (at, message, extra = {}) => ({ deployment_id: 1000000102, at, at_iso: null, module: 'Status', category: 'Notification', sub_category: 'Status Change', message, ...extra });

test('toUtcIso reads Tradetron times (at is UTC, at_iso has +05:30)', () => {
  assert.equal(toUtcIso({ at: '2026-12-10 19:33:14' }), '2026-12-10T19:33:14.000Z');
  assert.equal(toUtcIso({ at_iso: '2026-12-11T01:03:14+05:30' }), '2026-12-10T19:33:14.000Z');
  assert.equal(toUtcIso({}), null);
});

test('merge keeps overlapping fetches free of duplicates, but keeps genuine repeats', async () => {
  const store = new NotificationStore('unused', { persist: false });
  const first = [n('2026-12-10 19:33:14', 'Live-Entered To Live-Tranching'), n('2026-12-10 19:33:14', 'Live-Tranching To Live-Entered')];
  assert.equal((await store.merge(account, first)).length, 2);
  // the next fetch overlaps: same two plus one new
  const second = [...first, n('2026-12-10 19:40:00', 'Live-Entered To Live-Tranching')];
  assert.equal((await store.merge(account, second)).length, 1);
  // the exact same event twice in one answer is two events
  const twice = [n('2026-12-10 19:45:00', 'Order placed'), n('2026-12-10 19:45:00', 'Order placed')];
  assert.equal((await store.merge(account, twice)).length, 2);
  assert.equal((await store.merge(account, twice)).length, 0);
  const { total } = await store.query({ accountIds: [account.id] });
  assert.equal(total, 5);
});

test('query filters by deployment, time, type and text, newest first, with facets', async () => {
  const store = new NotificationStore('unused', { persist: false });
  await store.merge(
    account,
    [
      n('2026-12-10 18:00:00', 'Status changed'),
      n('2026-12-10 19:00:00', 'Broker rejected the order', { module: 'Execution', category: 'Error', sub_category: 'Order Rejected' }),
      n('2026-12-10 20:00:00', 'Other deployment', { deployment_id: 42 }),
    ],
    (id) => (String(id) === '42' ? { deployment_name: 'QQQ Spread', market: 'US' } : { deployment_name: 'SPX 0DTE', market: 'US' }),
  );
  const all = await store.query({ accountIds: [account.id] });
  assert.deepEqual(all.rows.map((r) => r.at.slice(11, 13)), ['20', '19', '18']);
  assert.equal(all.facets.sub_category['Status Change'], 2);

  const dep = await store.query({ accountIds: [account.id], deploymentIds: new Set(['1000000102']), order: 'asc' });
  assert.deepEqual(dep.rows.map((r) => r.message), ['Status changed', 'Broker rejected the order']);

  const since = await store.query({ accountIds: [account.id], sinceMs: Date.parse('2026-12-10T18:30:00Z'), untilMs: Date.parse('2026-12-10T19:30:00Z') });
  assert.equal(since.total, 1);

  const errors = await store.query({ accountIds: [account.id], subCategories: new Set(['order rejected']) });
  assert.equal(errors.total, 1);
  assert.equal(errors.facets.sub_category['Status Change'], 2, 'facets ignore the type filter');

  const text = await store.query({ accountIds: [account.id], q: 'qqq' });
  assert.equal(text.total, 1, 'text search covers the strategy name');

  const india = await store.query({ accountIds: [account.id], market: 'IN' });
  assert.equal(india.total, 0);
});

test('stored notifications survive a restart (JSON lines per account per day)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-'));
  try {
    const now = new Date();
    const at = now.toISOString().slice(0, 19).replace('T', ' ');
    const a = new NotificationStore(dir);
    await a.merge(account, [n(at, 'one'), n(at, 'two')]);
    const file = path.join(dir, account.id, `${now.toISOString().slice(0, 10)}.jsonl`);
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 2);

    const b = new NotificationStore(dir);
    assert.equal((await b.merge(account, [n(at, 'one'), n(at, 'two'), n(at, 'three')])).length, 1);
    assert.equal((await b.query({ accountIds: [account.id] })).total, 3);
    assert.equal(await b.latest(account.id), toUtcIso({ at }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTime understands relative, dates and ISO', () => {
  const now = Date.parse('2026-12-10T19:00:00Z');
  assert.equal(parseTime('6h', { now }), now - 6 * 3600_000);
  assert.equal(parseTime('7d', { now }), now - 7 * 86_400_000);
  assert.equal(parseTime('2026-12-10T09:15:00+05:30'), Date.parse('2026-12-10T03:45:00Z'));
  assert.equal(parseTime('2026-12-10'), new Date(2026, 11, 10).getTime());
  assert.equal(parseTime('2026-12-10', { end: true }), new Date(2026, 11, 10, 23, 59, 59, 999).getTime());
  assert.equal(parseTime(''), null);
  assert.throws(() => parseTime('yesterdayish'), /Can't read the time/);
});

test('CSV keeps negative numbers as numbers but still guards formulas that start with -', () => {
  const csv = toCsv([{ a: -100, b: '-2.5', c: '-1+1', d: '-x' }], ['a', 'b', 'c', 'd']);
  assert.equal(csv.split('\r\n')[1], `-100,-2.5,"'-1+1","'-x"`);
});

test('CSV escapes quotes, commas and spreadsheet formulas', () => {
  const csv = toCsv([{ a: 'plain', b: 'say "hi", ok' }, { a: '=HYPERLINK("x")', b: null }], ['a', 'b']);
  assert.equal(csv, 'a,b\r\nplain,"say ""hi"", ok"\r\n"\'=HYPERLINK(""x"")",\r\n');
});

test('file names keep the script name readable and safe', () => {
  assert.equal(safeFileName('Nifty 9:20 Short Straddle'), 'Nifty 9-20 Short Straddle');
  assert.equal(safeFileName('Sample SPX 0DTE ITM2 Buying V11'), 'Sample SPX 0DTE ITM2 Buying V11');
  assert.equal(safeFileName('a/b\\c?*'), 'a b c');
  assert.equal(safeFileName('CON'), 'notifications');
  assert.equal(safeFileName(''), 'notifications');
});

test('localTime formats in a given zone', () => {
  assert.equal(localTime('2026-12-10T19:33:14Z', 'America/New_York'), '2026-12-10 14:33:14');
  assert.equal(localTime('2026-12-10T19:33:14Z', 'Asia/Kolkata'), '2026-12-11 01:03:14');
});

test('demo notifications answer like Tradetron: 24h window, newest first, cursor pages', async () => {
  const market = new DemoMarket();
  const list = market.accountList();
  const client = market.clientFor(list.find((a) => a.market === 'US'));
  const first = await client.get('/me/notifications?limit=5&since=2000-01-01');
  assert.equal(first.data.since_clamped, true);
  assert.equal(first.data.notifications.length, 5);
  assert.ok(first.data.truncated && first.data.next_cursor);
  const ats = first.data.notifications.map((x) => x.at);
  assert.deepEqual([...ats].sort().reverse(), ats);
  const next = await client.get(`/me/notifications?limit=5&since=2000-01-01&cursor=${first.data.next_cursor}`);
  assert.ok(next.data.notifications[0].at <= ats.at(-1));
  await assert.rejects(market.clientFor(list[1]).get('/me/notifications'), /events:read/);
});

test('dashboard query: by deployment id or name, default file name is the script name', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const us = dash.workers.find((w) => w.account.market === 'US');
  await us.cycle();
  const dep = [...us.deployments.values()][0];
  const byId = await dash.queryNotifications(new URLSearchParams({ deployment: dep.id }));
  assert.ok(byId.total > 0);
  assert.match(byId.default_filename, new RegExp(`^Demo · US \\(Tradier\\)_${dep.name}_\\d{8}-\\d{4}_\\d{8}-\\d{4}$`));
  assert.ok(byId.notifications.every((r) => String(r.deployment_id) === dep.id && r.deployment_name === dep.name && r.market === 'US'));
  const byName = await dash.queryNotifications(new URLSearchParams({ deployment: dep.name }));
  assert.equal(byName.total, byId.total);
  await assert.rejects(dash.queryNotifications(new URLSearchParams({ deployment: 'No such strategy' })), /No deployment named/);
  const csvAccount = await dash.queryNotifications(new URLSearchParams({ account: us.account.name }));
  assert.match(csvAccount.default_filename, /^Demo · US \(Tradier\)_All strategies_\d{8}-\d{4}_\d{8}-\d{4}$/);
  const lastHour = await dash.queryNotifications(new URLSearchParams({ market: 'US', since: '2026-12-10T13:00:00Z', until: '2026-12-10T14:30:00Z' }));
  assert.equal(lastHour.default_filename, `All US accounts_All strategies_${fileStamp(Date.parse('2026-12-10T13:00:00Z'), config.timezone)}_${fileStamp(Date.parse('2026-12-10T14:30:00Z'), config.timezone)}`);
});

test('dashboard query: deployment_type keeps Live Auto or Live Offline strategies only', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  await Promise.allSettled(dash.workers.map((w) => w.cycle()));
  const kindOf = (r) => {
    const d = dash.findDeployment(r.deployment_id)?.d;
    return d.isPaper ? 'paper' : /offline/i.test(d.type) ? 'offline' : 'auto';
  };
  const ask = (extra) => dash.queryNotifications(new URLSearchParams({ market: 'IN', ...extra }));
  const all = await ask({});
  const auto = await ask({ deployment_type: 'auto' });
  const offline = await ask({ deployment_type: 'Live Offline' });
  const paper = await ask({ deployment_type: 'paper' });
  assert.ok(auto.total > 0 && offline.total > 0, `auto ${auto.total}, offline ${offline.total}`);
  assert.equal(auto.total + offline.total + paper.total, all.total);
  assert.ok(auto.notifications.every((r) => kindOf(r) === 'auto'));
  assert.ok(offline.notifications.every((r) => kindOf(r) === 'offline'));
  assert.deepEqual(offline.filters.deployment_type, ['offline']);
  assert.match(offline.default_filename, /^All India accounts_All Live Offline strategies_\d{8}-\d{4}_\d{8}-\d{4}$/);
  const both = await ask({ deployment_type: 'auto,offline' });
  assert.equal(both.total, auto.total + offline.total);
  await assert.rejects(ask({ deployment_type: 'swing' }), (err) => err.status === 400 && /auto, offline or paper/.test(err.message));
});

test('export name is Account_Strategy_from_to', () => {
  const name = exportName({
    account: 'AcmeCC10',
    strategy: 'Sample SPX 0DTE ITM2 Buying V11',
    fromMs: Date.parse('2026-12-09T19:58:00Z'),
    toMs: Date.parse('2026-12-10T19:58:00Z'),
    timeZone: 'America/New_York',
  });
  assert.equal(name, 'AcmeCC10_Sample SPX 0DTE ITM2 Buying V11_20261209-1458_20261210-1458');
  assert.equal(fileStamp(Date.parse('2026-12-10T19:58:00Z'), 'Asia/Kolkata'), '20261211-0128');
  // underscores inside names would blur the parts, and very long names keep both times
  const long = exportName({ account: 'My_Account', strategy: 'x'.repeat(300), fromMs: 0, toMs: 0, timeZone: 'UTC' });
  assert.ok(long.startsWith('My Account_x'));
  assert.ok(long.endsWith('_19700101-0000_19700101-0000'));
  assert.ok(long.length <= 150);
});

test('export all: one file per strategy in a new folder, named Account_Strategy_from_to', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  for (const w of dash.workers.filter((x) => x.account.name.includes('Personal') || x.account.market === 'US')) await w.cycle();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-export-'));
  try {
    const since = Date.now() - 6 * 3600_000;
    const params = new URLSearchParams({ market: 'IN', since: new Date(since).toISOString(), deployment: 'ignored-by-export-all' });
    const out = await dash.exportAll(params, { format: 'csv', dir });
    assert.ok(out.files.length > 1, 'several strategies');
    assert.match(path.basename(out.folder), /^All India accounts_\d{8}-\d{4}_\d{8}-\d{4}$/);
    const stamps = path.basename(out.folder).replace('All India accounts_', '');
    let rows = 0;
    for (const f of out.files) {
      assert.ok(f.file.startsWith(`${f.account}_${f.strategy.replace(/:/g, '-')}_`), f.file);
      assert.ok(f.file.endsWith(`_${stamps}.csv`), f.file);
      const text = await readFile(path.join(out.folder, f.file), 'utf8');
      const lines = text.trim().split('\r\n');
      assert.equal(lines.length - 1, f.rows);
      assert.ok(lines.slice(1).every((l) => l.includes(`,${f.deployment_id},`)), 'only that strategy in its file');
      rows += f.rows;
    }
    assert.equal(rows, out.total);
    // a second export of the same minute goes to "… (2)", never over the first
    const again = await dash.exportAll(params, { format: 'json', dir });
    assert.notEqual(again.folder, out.folder);
    assert.ok(Array.isArray(JSON.parse(await readFile(path.join(again.folder, again.files[0].file), 'utf8'))));
    const none = await dash.exportAll(new URLSearchParams({ market: 'IN', since: '2000-01-01', until: '2000-01-02' }), { format: 'csv', dir });
    assert.equal(none.files.length, 0);
    assert.equal(none.folder, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
