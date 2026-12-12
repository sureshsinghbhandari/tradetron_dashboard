import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemoMarket } from '../src/demo.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { DeploymentRegistry } from '../src/notifications.js';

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

test('a deleted strategy stays away after the login is set to the other region', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const w = dash.workers[0];
  const usd = (id, name) => ({ id, name, currency: 'USD', openPositions: 0 });
  const inr = (id, name) => ({ id, name, currency: 'INR', openPositions: 0 });
  let list = [usd('1', 'Old SPX'), usd('2', 'Kept SPX')];
  w.fetchDeployments = async () => list;
  w.call = async () => ({ success: true, data: [] });
  const seen = () => dash.listAccounts().find((a) => a.id === w.account.id).seen_before.map((d) => d.name);

  await w.cycle();
  list = [usd('2', 'Kept SPX')]; // deleted in Tradetron
  await w.cycle();
  assert.deepEqual([...w.deployments.keys()], ['2'], 'gone at the next refresh');
  list = [inr('3', 'Nifty')]; // login set to India
  await w.cycle();
  assert.deepEqual(seen(), ['Kept SPX'], 'only the one that still exists in the other region');
  assert.equal(dash.registry.get('1').name, 'Old SPX', 'its name is still known, for saved notifications');

  list = []; // nothing listed: no telling, so nothing more is marked
  await w.cycle();
  assert.deepEqual(seen().sort(), ['Kept SPX', 'Nifty']);

  list = [usd('1', 'Old SPX')]; // listed again after all
  await w.cycle();
  list = [inr('3', 'Nifty')];
  await w.cycle();
  assert.deepEqual(seen(), ['Old SPX']);
});

test('a saved list from before deletions were marked: replaced strategies are left out', () => {
  const reg = new DeploymentRegistry('unused', { persist: false });
  const entry = (name, currency, last_seen, account_id = 'a') => ({ name, currency, last_seen, account_id });
  reg.map = {
    1: entry('replaced', 'USD', '2026-12-10'),
    2: entry('new', 'USD', '2026-12-11'),
    3: entry('only one of its region', 'INR', '2026-12-10'),
    4: entry('other account', 'USD', '2026-12-10', 'b'),
  };
  reg.markReplaced();
  assert.deepEqual(Object.values(reg.map).filter((v) => v.gone).map((v) => v.name), ['replaced']);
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
