import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Auth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { Dashboard } from '../src/dashboard.js';
import { createHandler } from '../src/http.js';
import { PositionStore } from '../src/positions.js';

const leg = (symbol, pnl, status = 'closed') => ({ symbol, qty: status === 'closed' ? 0 : 50, pnl, status });
const day = (date, depId, pnl, legs) => ({ date, updatedAt: `${date}T20:00:00.000Z`, deployments: { [depId]: { id: depId, name: `Strategy ${depId}`, type: 'LIVE AUTO', status: 'Exited', currency: 'INR', capital: 1000, pnl, trading: true, firstPnl: 0, positions: { fetchedAt: `${date}T19:59:00.000Z`, error: null, legs, recognised: true, hidden: false, locked: false, asOf: null } } } });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tt-history-'));
  const dir = path.join(root, 'data', 'positions');
  const put = async (id, date, rec, gz = false) => {
    const folder = gz ? path.join(root, 'data', 'positions-backup', id) : path.join(dir, id);
    await mkdir(folder, { recursive: true });
    const text = JSON.stringify(rec);
    await writeFile(path.join(folder, gz ? `${date}.json.gz` : `${date}.json`), gz ? gzipSync(text) : text);
  };
  await put('alex-1', '2026-12-10', day('2026-12-10', '1', 120, [leg('NIFTY 10DEC26 24500 CE', 120)]));
  await put('alex-1', '2026-12-11', day('2026-12-11', '1', -40, [leg('NIFTY 11DEC26 24500 CE', -40)]));
  await put('alex-1', '2026-12-09', day('2026-12-09', '1', 7, [leg('OLD 09DEC26 100 CE', 7)]), true); // only in the backup
  await put('sam-1', '2026-12-10', day('2026-12-10', '9', 5, [leg('SAM 10DEC26 1 CE', 5)]));
  await writeFile(path.join(dir, 'alex-1', '2026-12-08.json'), '{"half":'); // damaged
  return { root, dir };
}

test('saved days: listed from disk and the backup, read back with their closed positions', async (t) => {
  const { root, dir } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new PositionStore(dir);
  assert.deepEqual(await store.dates(['alex-1', 'sam-1']), ['2026-12-11', '2026-12-10', '2026-12-09', '2026-12-08']);
  assert.deepEqual(await store.dates(['sam-1']), ['2026-12-10']);
  const d = await store.day('alex-1', '2026-12-10');
  assert.equal(d.deployments['1'].positions.legs[0].symbol, 'NIFTY 10DEC26 24500 CE');
  assert.equal(d.deployments['1'].positions.legs[0].status, 'closed');
  assert.equal((await store.day('alex-1', '2026-12-09')).deployments['1'].pnl, 7, 'from the compressed backup');
  assert.equal(await store.day('alex-1', '2026-12-08'), null, 'a damaged file is left out');
  assert.equal(await store.day('alex-1', '2026-12-01'), null);
  assert.equal(await store.day('alex-1', '../../x'), null, 'only dates');
  assert.equal(await store.day('sam-1', '2026-12-11'), null, 'nothing is borrowed from another account');
});

async function serve(t) {
  const { root } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    ...(await loadConfig({ demo: true })),
    demo: false,
    dataDir: path.join(root, 'data'),
    cacheDir: path.join(root, 'cache'),
    noPasswords: true,
    onDemand: true,
    accounts: [
      { id: 'alex-1', name: 'Alex main', apiKey: 'ttk_fake', usernames: ['alex'] },
      { id: 'sam-1', name: 'Sam main', apiKey: 'ttk_fake', usernames: ['sam'] },
    ],
    users: ['alex', 'sam'],
  };
  let tradetron = 0;
  const dash = new Dashboard(config, { clientFactory: () => ({ get: async () => (tradetron++, { success: true, data: { last_page: 1, deployments: [] } }) }), persist: true, historyIntervalMs: 0 });
  await dash.start?.();
  const auth = new Auth({ users: ['alex', 'sam'], persist: false });
  const server = http.createServer(createHandler({ dashboard: dash, config, auth, host: '127.0.0.1', port: 0, launchExplorer: false }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(r)));
  return { base, calls: () => tradetron };
}

test('API: saved dates and positions of a day, for that person\'s accounts only, without asking Tradetron', async (t) => {
  const s = await serve(t);
  const get = async (p) => {
    const res = await fetch(s.base + p);
    return { status: res.status, json: await res.json() };
  };
  const dates = await get('/u/alex/api/positions/dates');
  assert.deepEqual(dates.json.dates, ['2026-12-11', '2026-12-10', '2026-12-09', '2026-12-08']);
  assert.deepEqual((await get('/u/sam/api/positions/dates')).json.dates, ['2026-12-10']);

  const day = (await get('/u/alex/api/positions?date=2026-12-10')).json;
  assert.equal(day.date, '2026-12-10');
  assert.deepEqual(day.accounts.map((a) => a.id), ['alex-1']);
  const d = day.accounts[0].deployments[0];
  assert.equal(d.pnl, 120);
  assert.equal(d.positions.legs[0].status, 'closed');
  assert.equal(d.trading, undefined, 'no internal fields');

  assert.deepEqual((await get('/u/sam/api/positions?date=2026-12-10')).json.accounts.map((a) => a.id), ['sam-1']);
  assert.deepEqual((await get('/u/sam/api/positions?date=2026-12-11')).json.accounts, [], 'sam has nothing that day, alex does');
  assert.equal((await get('/u/alex/api/positions?date=nope')).status, 400);
  assert.equal((await get('/u/alex/api/positions')).status, 400);
  assert.equal((await get('/api/positions?date=2026-12-10')).status, 401, 'no username, no data');
  assert.equal(s.calls(), 0, 'reading the past asks Tradetron for nothing');
});
