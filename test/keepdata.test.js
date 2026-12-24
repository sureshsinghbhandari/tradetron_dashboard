import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

const dep = (id, extra) => ({ deployment_id: id, name: `Strategy ${id}`, status: 'Active', currency_code: 'INR', pnl: 1, capital: 100, open_positions: 1, total_positions: 1, own: true, ...extra });

/** One account; `t.answer` is what the positions call returns, `t.region` the login's region. */
async function setup(t) {
  const client = {
    get: async (url) => {
      const path = url.split('?')[0];
      const page = (deployments) => ({ success: true, data: { last_page: 1, deployments } });
      if (path === '/me/deployments') return page(t.region === 'IN' ? t.created.map(({ own, ...d }) => d) : []);
      if (path === '/creator/deployments') return page(t.created);
      if (/\/positions$/.test(path)) return { success: true, data: { positions: t.answer } };
      return { success: true, data: { notifications: [] } };
    },
  };
  const config = await loadConfig({ demo: true });
  config.accounts = [{ id: 'a', name: 'A', apiKey: 'ttk_test', usernames: [] }];
  const dash = new Dashboard(config, { clientFactory: () => client, persist: false });
  const w = dash.workers[0];
  const again = async () => {
    for (const p of w.positions.values()) p.fetchedAtMs = 0; // due again, without forgetting what is held
    await w.cycle();
    return dash.getState().accounts[0].deployments[0].positions;
  };
  return { again, w };
}
const leg = { symbol: 'NIFTY 24000 CE', qty: 50, side: 'BUY', status: 'open', pnl: 5 };

test('an empty answer after positions were read today keeps those positions, and new ones replace them', async () => {
  const t = { region: 'IN', created: [dep(1)], answer: [leg] };
  const { again } = await setup(t);
  let p = await again();
  assert.equal(p.legs.length, 1);
  assert.equal(p.kept, false);

  t.answer = []; // Tradetron says nothing now
  p = await again();
  assert.equal(p.legs.length, 1, 'the earlier positions are still shown');
  assert.equal(p.kept, true);

  t.answer = [{ ...leg, pnl: 9 }, { ...leg, symbol: 'NIFTY 24100 CE', pnl: 2 }]; // new data: it wins
  p = await again();
  assert.deepEqual(p.legs.map((l) => l.pnl), [9, 2]);
  assert.equal(p.kept, false);
});

test("positions that cannot be read because the login is set to the other region keep today's earlier ones", async () => {
  const t = { region: 'IN', created: [dep(1, { })], answer: [leg] };
  const { again } = await setup(t);
  assert.equal((await again()).legs.length, 1);
  t.region = 'US'; // the login is switched to US on Tradetron: its India strategies are only in the creator list now
  const p = await again();
  assert.equal(p.locked, true);
  assert.equal(p.legs.length, 1);
  assert.equal(p.kept, true);
});

test("today's P&L: a list that says 0 is corrected by the positions once today's session has begun, not before (yesterday's legs)", async () => {
  const legs = [{ ...leg, pnl: 5 }, { ...leg, symbol: 'NIFTY 24100 CE', status: 'closed', qty: 0, pnl: -2 }];
  const run = async (started) => {
    const { w } = await setup({ region: 'IN', created: [dep(1, { pnl: 0, open_positions: 0, total_positions: 0 })], answer: legs });
    w.sessionStartedToday = () => started;
    await w.cycle(); // the first cycle reads the list and the positions together
    return w.deployments.get('1').pnl;
  };
  assert.equal(await run(true), 3);
  assert.equal(await run(false), 0);
});

test('locked positions: the list is read again every few minutes while their market is open, so a login put back to India is noticed', async () => {
  const t = { region: 'US', created: [dep(1)], answer: [leg] }; // India strategy, login set to US: locked
  const { w } = await setup(t);
  w.config.listRefresh = 'scheduled';
  await w.cycle();
  assert.equal(w.positionsLocked(w.deployments.get('1')), true);
  const allDay = [{ timezone: 'Asia/Kolkata', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], start: '00:00', end: '23:59' }];
  w.sessionsFor = () => allDay;
  assert.equal(w.listDue(Date.now()), false, 'just read');
  w.listAtMs = Date.now() - 4 * 60_000;
  assert.equal(w.listDue(Date.now()), true, 'four minutes later, while locked and open');
  w.sessionsFor = () => [{ ...allDay[0], days: [] }]; // market closed
  assert.equal(w.listDue(Date.now()), false, 'not while the market is closed');
  t.region = 'IN'; // the login goes back to India
  w.sessionsFor = () => allDay;
  await w.cycle();
  assert.equal(w.positionsLocked(w.deployments.get('1')), false);
  assert.equal(w.positions.get('1').legs.length, 1, 'and its positions are read');
});
