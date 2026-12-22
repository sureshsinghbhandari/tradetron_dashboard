import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Dashboard, listSlots } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { Auth } from '../src/auth.js';
import { createHandler } from '../src/http.js';

const EVERY_DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

const row = (id, pnl = 10, open = 2, total = 2) => ({ deployment_id: id, name: `S${id}`, deployment_type: 'Live Auto', status: 'Live-Entered', broker: 'X', open_positions: open, total_positions: total, capital: 1000, pnl, all_pnl: 20, currency_code: 'INR', own: true });
const legs = (...pnls) => ({ success: true, data: { positions: pnls.map((p, i) => ({ instrument: `NIFTY 29DEC26 2450${i} CE`, quantity: 50, avg_price: 100, ltp: 90, pnl: p, status: 'Open' })) } });

/** One login. `slot`: a UTC market whose "start + 2 hours" moment was `minutesAgo` minutes ago. Counts the calls. */
async function make({ rows = [row('1'), row('2')], positions = () => legs(5, 7), mode = 'scheduled', minutesAgoSlot = null } = {}) {
  const now = Date.now();
  const start = minutesAgoSlot == null ? '00:00' : hhmm(now - (120 + minutesAgoSlot) * 60_000);
  const marketHours = [{ name: 'Test', timezone: 'UTC', days: EVERY_DAY, start, end: '23:59' }];
  const config = { ...(await loadConfig({ demo: true })), listRefresh: mode, listBeforeOpenMinutes: 30, listAfterOpenMinutes: 120, refreshSeconds: 60, offHoursRefreshSeconds: 60, closedDeploymentRefreshMinutes: 1, marketHours, accounts: [{ id: 'a', name: 'A', apiKey: 'ttk_fake', usernames: ['alex'] }], users: ['alex'] };
  const calls = { list: 0, positions: [] };
  const client = {
    get: async (url) => {
      const p = /^\/me\/deployments\/(\w+)\/positions/.exec(url);
      if (p) return calls.positions.push(p[1]), positions(p[1]);
      if (/deployments\?/.test(url)) return (url.startsWith('/me/') && calls.list++), { success: true, data: { last_page: 1, deployments: rows } };
      return { success: true, data: { last_page: 1, notifications: [] } };
    },
  };
  const dash = new Dashboard(config, { clientFactory: () => client, persist: false, historyIntervalMs: 0 });
  const [w] = dash.workers;
  return { dash, w, calls, config };
}

test('the list is due before each market opens and two hours after, on trading days', () => {
  // Monday 2026-12-21 14:00 UTC; a market in UTC opening at 09:00, Monday to Friday
  const now = new Date('2026-12-21T14:00:00Z');
  const slots = listSlots([{ timezone: 'UTC', days: WEEKDAYS, start: '09:00', end: '16:00' }], now, { before: 30, after: 120 })
    .map((t) => new Date(t).toISOString())
    .sort();
  assert.deepEqual(slots, ['2026-12-21T08:30:00.000Z', '2026-12-21T11:00:00.000Z']); // Sunday (yesterday) has none
  // a market that opens after "now" in its zone still has yesterday's slots, and today's are in the future
  const india = listSlots([{ timezone: 'Asia/Kolkata', days: WEEKDAYS, start: '09:00', end: '15:45' }], new Date('2026-12-22T01:00:00Z'), { before: 30, after: 120 }).sort();
  assert.ok(india.some((t) => t > Date.parse('2026-12-22T01:00:00Z')), 'India opens at 03:30 UTC: 2 hours later is 05:30 UTC');
});

test('scheduled: the list is read on start, on request and at a slot; in between only positions are', async () => {
  const { w, calls } = await make();
  await w.step();
  assert.equal(calls.list, 1, 'on start');
  await w.step();
  await w.step();
  assert.equal(calls.list, 1, 'not with every refresh');
  assert.ok(calls.positions.length >= 4, 'but the positions are');

  w.requestRefresh('1');
  const before = calls.positions.length;
  await w.step();
  assert.equal(calls.list, 1, 'one strategy: no list');
  assert.ok(calls.positions.length > before);

  w.requestRefresh();
  await w.step();
  assert.equal(calls.list, 2, 'the whole account: the list too (a newly deployed strategy)');

  // a slot has passed since the list was read
  const slotted = await make({ minutesAgoSlot: 5 });
  await slotted.w.step();
  slotted.w.listAtMs = Date.now() - 60 * 60_000;
  await slotted.w.step();
  assert.equal(slotted.calls.list, 2);
  slotted.w.listAtMs = Date.now() - 2 * 60_000; // read after the slot
  await slotted.w.step();
  assert.equal(slotted.calls.list, 2);
});

test('"always" reads the list with every refresh, as before', async () => {
  const { w, calls } = await make({ mode: 'always' });
  await w.step();
  await w.step();
  assert.equal(calls.list, 2);
});

test('between lists a strategy P&L is the sum of its legs; a partial answer keeps the listed figure', async () => {
  const rows = [row('1', 10, 2, 2), row('2', 10, 2, 5)];
  const { w, calls } = await make({ rows });
  await w.step();
  assert.equal(w.deployments.get('1').pnl, 10, 'the list was just read: its figure');
  w.requestRefresh('1');
  w.requestRefresh('2');
  await w.step();
  assert.equal(calls.list, 1);
  const one = w.deployments.get('1');
  assert.equal(one.pnl, 12); // 5 + 7
  assert.equal(one.pnlFromLegs, true);
  assert.equal(one.openPositions, 2);
  assert.equal(one.status, 'Live-Entered', 'status stays as listed');
  assert.equal(w.deployments.get('2').pnl, 10, '2 of 5 legs: not added up');
  w.requestRefresh();
  await w.step();
  assert.equal(w.deployments.get('1').pnl, 10, 'the next list is Tradetron\'s figure again');
  assert.equal(w.deployments.get('1').pnlFromLegs, undefined);
});

async function serve(noPasswords = true) {
  const { dash, w, calls, config } = await make();
  config.noPasswords = noPasswords;
  config.onDemand = true;
  await w.step();
  const auth = new Auth({ users: ['alex'], persist: false });
  const server = http.createServer(createHandler({ dashboard: dash, config, auth, host: '127.0.0.1', port: 0, launchExplorer: false }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, method = 'GET') => {
    const res = await fetch(base + p, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {}, body: method === 'POST' ? '{}' : undefined });
    const text = await res.text();
    return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : null };
  };
  return { call, w, calls, close: () => new Promise((r) => server.close(r)) };
}

test('API: one account\'s state, one account\'s refresh, one strategy\'s refresh', async (t) => {
  const s = await serve();
  t.after(s.close);
  const state = await s.call('/u/alex/api/accounts/a/state');
  assert.equal(state.status, 200);
  assert.deepEqual(state.json.accounts.map((a) => a.id), ['a']);
  assert.ok(state.json.accounts[0].listAt, 'says when the list was read');
  assert.equal((await s.call('/u/alex/api/accounts/zzz/state')).status, 404);

  const one = await s.call('/u/alex/api/accounts/a/deployments/1/refresh', 'POST');
  assert.equal(one.status, 202);
  assert.ok(s.w.forced.has('1') && !s.w.forceAll && !s.w.forceList, 'that strategy only');
  assert.equal((await s.call('/u/alex/api/accounts/a/deployments/999/refresh', 'POST')).status, 404);

  s.w.forced.clear();
  const all = await s.call('/u/alex/api/accounts/a/refresh', 'POST');
  assert.equal(all.status, 202);
  assert.ok(s.w.forceAll && s.w.forceList, 'the whole account, with its list');
  assert.equal((await s.call('/u/alex/api/accounts/a/refresh', 'GET')).status, 405);
});

test('a refresh whose list could not be read is asked again, not lost', async () => {
  const { w, calls, dash } = await make();
  await w.step(); // list read on start
  assert.equal(calls.list, 1);

  // Tradetron fails the list once (a rate limit) just after the user clicked Refresh accounts
  const client = w.client;
  const ok = client.get;
  let fail = true;
  client.get = async (url, o) => {
    if (fail && url.startsWith('/me/deployments?')) {
      fail = false;
      throw Object.assign(new Error('HTTP 429'), { status: 429, retryAfter: 1 });
    }
    return ok(url, o);
  };
  dash.requestRefresh(null, null);
  await w.step();
  assert.equal(w.status, 'rate_limited');
  assert.equal(w.forceList, true, 'the request survives the failure');

  w.limiter.pausedUntil = 0;
  await w.step();
  assert.equal(calls.list, 2, 'the list is read at the next cycle, though it is not a scheduled moment');
  assert.equal(w.forceList, false);
});
