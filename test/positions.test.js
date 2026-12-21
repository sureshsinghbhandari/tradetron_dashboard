import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dateIn, isTradingDay, PositionStore } from '../src/positions.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { DemoMarket } from '../src/demo.js';
import { TradetronError } from '../src/tradetron.js';

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'ttdash-positions-'));
const dep = (id, pnl, extra = {}) => ({ id, name: `S${id}`, currency: 'INR', capital: 1000, pnl, allPnl: null, openPositions: 1, ...extra });
const day = (date, id, pnl, extra = {}) => ({ date, trading: true, dep: dep(id, pnl, extra) });

test('dates are read in the zone of the market, and only trading days count', () => {
  const t = Date.parse('2026-12-16T20:00:00Z'); // 01:30 on the 17th in India, 15:00 on the 16th in New York
  assert.equal(dateIn('Asia/Kolkata', t), '2026-12-17');
  assert.equal(dateIn('America/New_York', t), '2026-12-16');
  assert.equal(dateIn('Not/AZone', t), '2026-12-16', 'a zone nobody knows: UTC');
  const mf = [{ days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] }];
  assert.equal(isTradingDay(mf, '2026-12-18'), true); // Friday
  assert.equal(isTradingDay(mf, '2026-12-19'), false); // Saturday
  assert.equal(isTradingDay([], '2026-12-19'), true, 'no sessions to go by: counts');
});

test("a month's P&L adds up the last Today's P&L of each trading day", async () => {
  const store = new PositionStore('unused', { persist: false });
  await store.save('a', [day('2026-11-30', '1', 900)]);
  await store.save('a', [day('2026-12-01', '1', 100)]);
  await store.save('a', [day('2026-12-02', '1', -40)]);
  await store.save('a', [{ ...day('2026-12-05', '1', 777), trading: false }]); // a Saturday
  await store.save('a', [day('2026-12-04', '1', -40)]); // the same as the last day: Tradetron showing it again
  await store.save('a', [day('2026-12-07', '1', 0)]);
  await store.save('a', [day('2026-12-08', '1', 25.5)]);
  await store.save('a', [day('2026-12-08', '2', 10)]);

  assert.deepEqual(store.month('a', '1', '2026-12'), { key: '2026-12', pnl: 85.5, days: 4, since: '2026-12-01' });
  assert.equal(store.month('a', '1', '2026-11').pnl, 900);
  assert.deepEqual(store.month('a', '2', '2026-12'), { key: '2026-12', pnl: 10, days: 1, since: '2026-12-08' });
  assert.equal(store.month('a', '3', '2026-12'), null, 'nothing saved for it');
  assert.equal(store.month('b', '1', '2026-12'), null, 'another account');

  // the day goes on being updated: the last value of the day is what counts
  await store.save('a', [day('2026-12-08', '1', 60)]);
  assert.equal(store.month('a', '1', '2026-12').pnl, 120);
});

test('what was saved comes back after a restart, and only the newest days keep their positions', async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const legs = [{ symbol: 'NIFTY 26000 CE', side: 'SELL', qty: 75, entryPrice: 120, ltp: 100, pnl: 1500, status: 'open' }];
  const withLegs = (id, pnl) => ({ ...dep(id, pnl), positions: { fetchedAt: '2026-12-10T10:00:00.000Z', legs, recognised: true } });
  const store = new PositionStore(dir);
  const dates = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
  for (const [i, date] of dates.entries()) await store.save('a', [{ date, trading: true, dep: withLegs('1', 10 + i) }], Date.parse(`${date}T12:00:00Z`));
  await store.save('a', [{ date: '2026-12-11', trading: true, dep: withLegs('2', 5) }], Date.parse('2026-12-11T13:00:00Z'));
  await store.flush();
  assert.deepEqual((await readdir(path.join(dir, 'a'))).sort(), dates.map((d) => `${d}.json`));

  const again = new PositionStore(dir);
  await again.load(['a', 'nobody']);
  const latest = again.latest('a');
  assert.equal(latest.savedAt, '2026-12-11T13:00:00.000Z');
  assert.deepEqual(latest.deployments.map((d) => d.id).sort(), ['1', '2']);
  assert.deepEqual(latest.deployments.find((d) => d.id === '1').positions.legs, legs);
  assert.equal(again.latest('nobody'), null);
  assert.equal(again.days('a').get('2026-12-07').deployments['1'].positions, undefined, 'an old day keeps only its P&L');
  assert.equal(again.month('a', '1', '2026-12').days, 5);

  // a damaged file is left out, the rest is read
  await writeFile(path.join(dir, 'a', '2026-12-12.json'), '{"deployments": {"1": ', 'utf8');
  const damaged = new PositionStore(dir);
  await damaged.load(['a']);
  assert.equal(damaged.days('a').has('2026-12-12'), false);
  assert.equal(damaged.latest('a').savedAt, '2026-12-11T13:00:00.000Z');
  assert.match(await readFile(path.join(dir, 'a', '2026-12-11.json'), 'utf8'), /"firstPnl":14/);
});

/** A dashboard on this folder with demo data, or with a Tradetron that can't be reached. */
async function dashboard(dir, { down = false } = {}) {
  const market = new DemoMarket();
  const config = { ...(await loadConfig({ demo: true })), dataDir: path.join(dir, 'data'), cacheDir: path.join(dir, 'cache') };
  config.accounts = market.accountList().filter((a) => a.market === 'US');
  const unreachable = { get: async () => { throw new TradetronError('Could not reach Tradetron (offline).', { kind: 'network' }); } };
  const dash = new Dashboard(config, { clientFactory: (a) => (down ? unreachable : market.clientFor(a)), persist: true, historyIntervalMs: 0 });
  await dash.start();
  return dash;
}

test('when Tradetron can not be reached, the saved copy shows, and live data replaces it', async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  // a first run reads everything and saves it
  const first = await dashboard(dir);
  const w1 = first.workers[0];
  await w1.step();
  await first.positions.flush();
  const live = first.getState().accounts[0];
  assert.equal(live.fromSaved, false);
  const withLegs = live.deployments.filter((d) => d.positions?.legs?.length);
  assert.ok(withLegs.length > 0, 'the demo account has positions');
  const fileOf = async () => {
    const folder = path.join(dir, 'data', 'positions', w1.account.id);
    return readFile(path.join(folder, (await readdir(folder))[0]), 'utf8');
  };
  const savedAt = (await fileOf()).match(/"updatedAt":"([^"]+)"/)[1];

  // the next run starts with Tradetron down: the saved copy is there at once
  const second = await dashboard(dir, { down: true });
  const w2 = second.workers[0];
  const before = second.getState().accounts[0];
  assert.equal(before.fromSaved, true);
  assert.equal(before.lastUpdated, savedAt, 'it says when the copy was made');
  assert.deepEqual(before.deployments.map((d) => d.id).sort(), live.deployments.map((d) => d.id).sort());
  const legsOf = (s) => Object.fromEntries(s.deployments.map((d) => [d.id, d.positions?.legs]));
  assert.deepEqual(legsOf(before), legsOf(live));
  assert.ok(before.deployments.every((d) => d.positions === null || d.positions.saved === true));

  await w2.step(); // tries, and can't
  const after = second.getState().accounts[0];
  assert.equal(after.status, 'error');
  assert.equal(after.offline, true);
  assert.match(after.error, /Could not reach Tradetron/);
  assert.equal(after.fromSaved, true, 'still the saved copy');
  assert.equal(after.deployments.length, live.deployments.length, 'nothing is lost');
  assert.deepEqual(legsOf(after), legsOf(live));
  await second.positions.flush();
  assert.match(await fileOf(), new RegExp(`"updatedAt":"${savedAt}"`), 'a failed try does not overwrite the saved copy');

  // Tradetron is back: live data, no longer marked as saved
  const third = await dashboard(dir);
  assert.equal(third.getState().accounts[0].fromSaved, true, 'saved until it answers');
  await third.workers[0].step();
  const now = third.getState().accounts[0];
  assert.equal(now.fromSaved, false);
  assert.equal(now.offline, false);
  assert.equal(now.status, 'ok');
  assert.ok(now.deployments.every((d) => !d.positions?.saved));
});

test("the page gets each deployment's month so far", async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const dash = await dashboard(dir);
  const w = dash.workers[0];
  await w.step();
  const d = [...w.deployments.values()][0];
  const today = dateIn(w.zoneOf(d));
  const key = today.slice(0, 7);
  // days of this month saved (the later save of a date wins, so today's is 55 whichever day it is)
  const byDate = new Map([[`${key}-01`, 100], [`${key}-02`, -30]]);
  await dash.positions.save(w.account.id, [...byDate].map(([date, pnl]) => ({ date, trading: true, dep: { ...d, pnl } })));
  await dash.positions.save(w.account.id, [{ date: today, trading: true, dep: { ...d, pnl: 55 } }]);
  byDate.set(today, 55);
  const month = dash.getState().accounts[0].deployments.find((x) => x.id === d.id).month;
  assert.equal(month.key, key);
  assert.equal(month.pnl, [...byDate.values()].reduce((n, v) => n + v, 0));
  assert.equal(month.days, byDate.size);
});

test('days older than the newest three are backed up with their positions, once, and the originals stay', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, readdir } = await import('node:fs/promises');
  const { gunzipSync } = await import('node:zlib');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(os.tmpdir(), 'tt-backup-'));
  const dir = path.join(root, 'positions');
  await mkdir(path.join(dir, 'alex'), { recursive: true });
  const dates = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
  for (const d of dates) await writeFile(path.join(dir, 'alex', d + '.json'), JSON.stringify({ date: d, deployments: { 1: { id: '1', pnl: 5, positions: { legs: [{ symbol: 'X' }] } } } }));
  await writeFile(path.join(dir, 'alex', '2026-12-13.json'), '{"half":');
  const store = new PositionStore(dir);
  assert.equal(await store.backupOld(), 2); // 12-13 is damaged and skipped; 12-14 and 12-15 are copied
  assert.equal(await store.backupOld(), 0);
  const names = (await readdir(path.join(root, 'positions-backup', 'alex'))).sort();
  assert.deepEqual(names, ['2026-12-14.json.gz', '2026-12-15.json.gz']);
  const back = JSON.parse(gunzipSync(await readFile(path.join(root, 'positions-backup', 'alex', '2026-12-14.json.gz'))).toString());
  assert.equal(back.deployments[1].positions.legs[0].symbol, 'X');
  assert.equal((await readdir(path.join(dir, 'alex'))).length, 6); // nothing removed
  const off = new PositionStore(dir, { persist: false });
  assert.equal(await off.backupOld(), 0);
});
