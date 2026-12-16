import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PnlHistory, liveKind } from '../src/history.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

test('Tradetron types: Live Auto and Live Offline, however they are written', () => {
  assert.equal(liveKind('LIVE AUTO'), 'auto');
  assert.equal(liveKind('Live Offline'), 'offline');
  assert.equal(liveKind('Paper Trading'), null);
  assert.equal(liveKind(undefined), null);
});

test('the P&L curve keeps Live Auto and Live Offline apart, also per person', async () => {
  const h = new PnlHistory('unused', 'UTC', { persist: false, minIntervalMs: 0 });
  const dep = (type, pnl, currency = 'INR') => ({ type, pnl, currency, isPaper: /paper/i.test(type) });
  h.sample([
    { id: 'a', deployments: [dep('LIVE AUTO', 100), dep('LIVE OFFLINE', 40), dep('Paper Trading', 7)] },
    { id: 'b', deployments: [dep('LIVE OFFLINE', -10), dep('Live Manual', 5), dep('LIVE AUTO', 3, 'USD')] },
  ]);
  const [p] = h.get().points;
  assert.deepEqual([p.live, p.auto, p.offline, p.paper], [{ INR: 135, USD: 3 }, { INR: 100, USD: 3 }, { INR: 30 }, { INR: 7 }]);
  assert.deepEqual(p.byAccount.b, { live: { INR: -5, USD: 3 }, paper: {}, auto: { USD: 3 }, offline: { INR: -10 } });

  const config = { ...(await loadConfig({ demo: true })), accounts: [{ id: 'b', name: 'B', apiKey: 'ttk_x' }, { id: 'a', name: 'A', apiKey: 'ttk_y' }] };
  const dash = new Dashboard(config, { clientFactory: () => ({}), persist: false });
  dash.history = h;
  const view = Object.create(dash, { username: { value: 'sam' }, workers: { value: dash.workers.filter((w) => w.account.id === 'b') } });
  const [q] = view.getHistory().points;
  assert.deepEqual([q.live, q.auto, q.offline], [{ INR: -5, USD: 3 }, { USD: 3 }, { INR: -10 }]);
});
