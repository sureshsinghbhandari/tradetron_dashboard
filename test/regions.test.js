import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';
import { createTradetronClient } from '../src/tradetron.js';

const IN = (id, name, extra) => ({ deployment_id: id, name, status: 'Active', currency_code: 'INR', pnl: 1, capital: 100, open_positions: 1, total_positions: 1, own: true, ...extra });
const US = (id, name, extra) => IN(id, name, { currency_code: 'USD', ...extra });
const fail = (status) => {
  throw Object.assign(new Error(`HTTP ${status}`), { status });
};

/** One login, answering as Tradetron does: /me follows `t.region`, the US site is always US. */
async function login(t) {
  const calls = [];
  const inRegion = (d, us) => d.currency_code === (us || t.region === 'US' ? 'USD' : 'INR');
  const all = () => [...t.created, ...(t.subscribed || [])];
  const client = {
    get: async (url, { us = false } = {}) => {
      const path = url.split('?')[0];
      calls.push(`${us ? 'us ' : ''}${path}`);
      const page = (deployments) => ({ success: true, data: { last_page: 1, deployments } });
      if (path === '/me/deployments') return page(all().filter((d) => inRegion(d, us)).map(({ own, ...d }) => d));
      if (path === '/creator/deployments') return t.creator ? fail(t.creator) : page(t.created);
      const id = /^\/me\/deployments\/(\d+)\/positions$/.exec(path)?.[1];
      if (id) {
        if (!all().some((d) => String(d.deployment_id) === id && d.own !== false && inRegion(d, us))) fail(404);
        return { success: true, data: { positions: [{ symbol: `LEG ${id}`, qty: 1, side: 'BUY', status: 'open', pnl: 1 }] } };
      }
      return { success: true, data: { notifications: [] } };
    },
  };
  const config = await loadConfig({ demo: true });
  config.accounts = [{ id: 'a', name: 'A', apiKey: 'ttk_test', usernames: [] }];
  const dash = new Dashboard(config, { clientFactory: () => client, persist: false });
  const w = dash.workers[0];
  const refresh = async () => {
    calls.length = 0;
    w.positions.clear();
    await w.cycle();
    return dash.getState().accounts[0].deployments;
  };
  return { dash, w, calls, refresh, grey: () => dash.listAccounts()[0].seen_before.map((d) => d.name) };
}
const brief = (list) => list.map((d) => [d.name, d.currency, d.positions?.legs.length, Boolean(d.positions?.locked)]);

test('a login set to India shows its US strategies too, positions included', async () => {
  const { refresh, calls, grey } = await login({ region: 'IN', created: [IN(1, 'Nifty'), US(2, 'SPX')] });
  assert.deepEqual(brief(await refresh()), [['Nifty', 'INR', 1, false], ['SPX', 'USD', 1, false]]);
  assert.ok(calls.includes('/me/deployments/1/positions') && calls.includes('us /me/deployments/2/positions'));
  assert.ok(!calls.includes('us /me/deployments'), "never ask the US site for the list: Tradetron would then answer the login's own list from that answer");
  assert.deepEqual(grey(), []);
});

test('a login set to US: India strategies have P&L, but positions are marked as not readable', async () => {
  const { refresh, calls } = await login({ region: 'US', created: [IN(1, 'Nifty'), US(2, 'SPX')] });
  const list = await refresh();
  assert.deepEqual(brief(list), [['SPX', 'USD', 1, false], ['Nifty', 'INR', 0, true]]);
  assert.equal(list[1].pnl, 1);
  assert.equal(list[1].positions.error, null);
  assert.ok(!calls.some((c) => c.includes('/1/positions')), 'and no call is wasted on them');
});

test('a strategy deleted in either region is gone at the next refresh', async () => {
  const t = { region: 'IN', created: [IN(1, 'Nifty'), US(2, 'SPX old'), US(3, 'SPX new')] };
  const { refresh, grey, dash } = await login(t);
  await refresh();
  t.created = [IN(1, 'Nifty'), US(3, 'SPX new')];
  assert.deepEqual((await refresh()).map((d) => d.name), ['Nifty', 'SPX new']);
  assert.deepEqual(grey(), []);
  t.created = [IN(1, 'Nifty')]; // the only one of its region
  assert.deepEqual((await refresh()).map((d) => d.name), ['Nifty']);
  assert.deepEqual(grey(), []);
  assert.equal(dash.registry.get('3').gone, true);
});

test('strategies made by someone else: listed for the region the login is set to, then remembered', async () => {
  const t = { region: 'US', created: [IN(1, 'Nifty'), US(8, "a subscriber's copy", { own: false })], subscribed: [US(5, 'Bought SPX')] };
  const { refresh, grey } = await login(t);
  t.created[1].currency_code = 'INR'; // not in this login's own list
  assert.deepEqual((await refresh()).map((d) => d.name), ['Bought SPX', 'Nifty'], "subscribers' deployments are left out");
  t.region = 'IN';
  t.created.pop();
  assert.deepEqual((await refresh()).map((d) => d.name), ['Nifty']);
  assert.deepEqual(grey(), ['Bought SPX'], 'still there, under the other region');
});

test('a key without creator:read works as before: one region, asked once', async () => {
  const t = { region: 'IN', created: [IN(1, 'Nifty'), US(2, 'SPX')], creator: 403 };
  const { refresh, calls, grey, w } = await login(t);
  assert.deepEqual(brief(await refresh()), [['Nifty', 'INR', 1, false]]);
  assert.ok(calls.includes('/creator/deployments'));
  await refresh();
  assert.ok(!calls.includes('/creator/deployments'));
  t.region = 'US';
  assert.deepEqual((await refresh()).map((d) => d.name), ['SPX']);
  assert.deepEqual(grey(), ['Nifty']);
  assert.equal(w.warning, null);
});

test('if the list of both regions fails for a moment, what is shown stays', async () => {
  const t = { region: 'IN', created: [IN(1, 'Nifty'), US(2, 'SPX')] };
  const { refresh, w, grey } = await login(t);
  await refresh();
  t.creator = 500;
  await assert.rejects(refresh());
  assert.deepEqual([...w.deployments.values()].map((d) => d.name), ['Nifty', 'SPX']);
  t.creator = null;
  assert.equal((await refresh()).length, 2);
  assert.deepEqual(grey(), []);
});

test("the US site is asked only in place of Tradetron's own address", async (t) => {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    asked.push(url);
    return new Response('{"success":true,"data":{}}');
  });
  const normal = createTradetronClient({ baseUrl: 'https://tradetron.tech/api/v1', apiKey: 'ttk_test' });
  await normal.get('/x');
  await normal.get('/x', { us: true });
  await createTradetronClient({ baseUrl: 'http://127.0.0.1:9/api/v1/', apiKey: 'ttk_test' }).get('/x', { us: true });
  assert.deepEqual(asked, ['https://tradetron.tech/api/v1/x', 'https://tradetron.us/api/v1/x', 'http://127.0.0.1:9/api/v1/x']);
});
