import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dashboard, marketSessions, nextOpening } from '../src/dashboard.js';
import { DEFAULTS, loadConfig } from '../src/config.js';

const EVERY_DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const india = (open) => ({ name: 'India (NSE)', timezone: 'Asia/Kolkata', days: open ? EVERY_DAY : [], start: '00:00', end: '23:59' });
const us = (open) => ({ name: 'US (NYSE)', timezone: 'America/New_York', days: open ? EVERY_DAY : [], start: '00:00', end: '23:59' });
const row = (id, currency) => ({ deployment_id: id, name: `S${id}`, deployment_type: 'Live Auto', status: 'Live-Entered', broker: 'X', open_positions: 2, total_positions: 2, capital: 1000, pnl: 10, all_pnl: 20, currency_code: currency, own: true });

/** One login with the given strategies; records which positions are read. */
async function make(rows, marketHours, settings = {}) {
  const config = { ...(await loadConfig({ demo: true })), refreshSeconds: 60, offHoursRefreshSeconds: 900, closedDeploymentRefreshMinutes: 1, marketHours, accounts: [{ id: 'a', name: 'A', apiKey: 'ttk_fake' }], ...settings };
  const read = [];
  const client = {
    get: async (url) => {
      const positions = /^\/me\/deployments\/(\w+)\/positions/.exec(url);
      if (positions) return read.push(positions[1]), { success: true, data: [] };
      if (/deployments\?/.test(url)) return { success: true, data: { last_page: 1, deployments: rows } };
      return { success: true, data: { last_page: 1, notifications: [] } };
    },
  };
  const dash = new Dashboard(config, { clientFactory: () => client, persist: false, historyIntervalMs: 0 });
  const [w] = dash.workers;
  /** The next refresh, as if everything was read `minutes` ago. Returns the positions it read. */
  const after = async (minutes) => {
    read.length = 0;
    for (const p of w.positions.values()) p.fetchedAtMs = Date.now() - minutes * 60_000;
    await w.step();
    return [...read].sort();
  };
  const waitSeconds = () => Math.round((Date.parse(w.nextRefreshAt) - Date.now()) / 1000);
  return { w, after, waitSeconds };
}

test('every minute while the market is open, every 15 minutes while it is closed', async () => {
  const both = [row('1', 'INR'), row('2', 'USD')];
  const cases = [
    ['both closed', both, [india(false), us(false)], 900],
    ['only the US is open, and it has US strategies', both, [india(false), us(true)], 60],
    ['only the US is open, with India strategies only', [row('1', 'INR')], [india(false), us(true)], 900],
    ['India is open', [row('1', 'INR')], [india(true), us(false)], 60],
    ['no currency with this key: any open market counts', [row('1', null)], [india(false), us(true)], 60, 'deployment_id,name'],
  ];
  for (const [name, rows, hours, seconds, fields] of cases) {
    const { w, waitSeconds } = await make(rows, hours);
    if (fields) w.fields = fields;
    await w.step();
    assert.ok(Math.abs(waitSeconds() - seconds) <= 2, `${name}: ${waitSeconds()}s`);
  }
});

test('while only one market is open, strategies of the other are read every 15 minutes', async () => {
  const rows = [row('1', 'INR'), row('2', 'USD')];
  const { w, after } = await make(rows, [india(false), us(true)]);
  assert.deepEqual(await after(0), ['1', '2'], 'the first time, everything');
  assert.deepEqual(await after(1), ['2']);
  assert.deepEqual(await after(13), ['2']);
  assert.deepEqual(await after(14.9), ['1', '2']);

  rows[0] = { ...rows[0], pnl: 55 };
  assert.deepEqual(await after(1), ['1', '2'], 'its P&L moved after all');
  assert.deepEqual(await after(1), ['2']);

  w.requestRefresh();
  assert.deepEqual(await after(1), ['1', '2'], '"Refresh now" reads everything');
});

test('with every market closed, each refresh reads all positions', async () => {
  const { after } = await make([row('1', 'INR'), row('2', 'USD')], [india(false), us(false)]);
  await after(0);
  assert.deepEqual(await after(14.9), ['1', '2']);
});

test('with a 30-second refresh, "every minute" is every minute, not every 90 seconds', async () => {
  const closed = { ...row('1', 'INR'), open_positions: 0 };
  const { w, after } = await make([closed], [india(true), us(false)], { refreshSeconds: 30, notificationsRefreshSeconds: 60 });
  await after(0);
  assert.deepEqual(await after(0.5), [], 'half a minute ago: not yet');
  assert.deepEqual(await after(58 / 60), ['1'], 'just under a minute ago: on this refresh, not the next one');
  const now = Date.now();
  w.notif.lastFetchedMs = now - 31_000;
  assert.equal(w.notificationsDue(now, false), false);
  w.notif.lastFetchedMs = now - 58_000;
  assert.equal(w.notificationsDue(now, false), true);
});

test('a long wait ends when the market opens', async () => {
  const at = (iso, hours = DEFAULTS.marketHours) => new Date(nextOpening(hours, new Date(iso))).toISOString();
  assert.equal(at('2026-12-10T14:20:40Z'), '2026-12-10T14:30:00.000Z'); // Thu 09:20 New York: 09:30
  assert.equal(at('2026-12-10T14:30:00Z'), '2026-12-11T03:30:00.000Z'); // just opened: the next is India, Fri 09:00
  assert.equal(at('2026-12-11T22:00:00Z'), '2026-12-14T03:30:00.000Z'); // Friday evening: Monday in India
  assert.equal(nextOpening([]), Infinity);
  assert.equal(nextOpening([us(false), { timezone: 'Not/AZone', days: EVERY_DAY, start: '09:00' }, { ...us(true), start: 'nine' }]), Infinity);

  // an India session that opens within the next 2 to 3 minutes
  const soon = new Date(Date.now() + 3 * 60_000);
  const start = soon.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
  const { w, waitSeconds } = await make([row('1', 'INR')], [{ ...india(true), start }, us(false)]);
  await w.step();
  assert.ok(waitSeconds() > 60 && waitSeconds() <= 180, `${waitSeconds()}s`);
});

test('the page is told which market each session is for', () => {
  const of = (s) => marketSessions([{ ...us(true), ...s }])[0].market;
  assert.deepEqual(marketSessions(DEFAULTS.marketHours).map((s) => s.market), ['IN', 'US']);
  assert.equal(of({ name: 'MCX', timezone: 'Asia/Kolkata' }), 'IN');
  assert.equal(of({ name: 'NYSE', timezone: 'Europe/London' }), 'US');
  assert.equal(of({ name: undefined, timezone: 'Europe/London' }), null);
});
