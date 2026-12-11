import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemoMarket } from '../src/demo.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

test('seen_before keeps other-region strategies and leaves out deleted ones', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const us = dash.workers.find((w) => w.account.market === 'US');
  await us.cycle();
  assert.ok(us.deployments.size > 0, 'the US account lists US strategies now');

  // seen before under this account: one US strategy that is gone (deleted) and one India strategy
  dash.registry.remember(us.account.id, { id: '9000000001', name: 'Deleted SPX strategy', currency: 'USD' });
  dash.registry.remember(us.account.id, { id: '9000000002', name: 'Nifty strategy (India region)', currency: 'INR' });

  const seen = dash.listAccounts().find((a) => a.id === us.account.id).seen_before;
  assert.deepEqual(seen.map((d) => [d.name, d.market]), [['Nifty strategy (India region)', 'IN']]);
});

test('with nothing listed now, every remembered strategy is kept (no telling deleted from other region)', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const w = dash.workers[0]; // not fetched yet: nothing listed
  dash.registry.remember(w.account.id, { id: '9000000003', name: 'A', currency: 'USD' });
  dash.registry.remember(w.account.id, { id: '9000000004', name: 'B', currency: 'INR' });
  const seen = dash.listAccounts().find((a) => a.id === w.account.id).seen_before;
  assert.deepEqual(seen.map((d) => d.name).sort(), ['A', 'B']);
});
