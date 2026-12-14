import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDeploymentsPage, normalizePositions, num } from '../src/normalize.js';
import { DemoMarket } from '../src/demo.js';
import { isMarketOpen } from '../src/dashboard.js';

test('num parses numbers and formatted strings, rejects junk', () => {
  assert.equal(num(12.5), 12.5);
  assert.equal(num('1,23,456.75'), 123456.75);
  assert.equal(num('₹ -2,500'), -2500);
  assert.equal(num('(150)'), -150);
  assert.equal(num('abc'), null);
  assert.equal(num(''), null);
  assert.equal(num(null), null);
  assert.equal(num(NaN), null);
});

test('deployments page uses the documented field names', () => {
  const page = normalizeDeploymentsPage({
    success: true,
    data: {
      last_page: 3,
      deployments: [
        { deployment_id: 42, name: 'Straddle', deployment_type: 'Paper Trading', status: 'Live-Entered', open_positions: 2, capital: '100000', pnl: '-1,250.5', currency_code: 'INR' },
      ],
    },
  });
  assert.equal(page.lastPage, 3);
  const [d] = page.deployments;
  assert.equal(d.id, '42');
  assert.equal(d.isPaper, true);
  assert.equal(d.openPositions, 2);
  assert.equal(d.capital, 100000);
  assert.equal(d.pnl, -1250.5);
});

test('missing P&L stays null instead of zero', () => {
  const [d] = normalizeDeploymentsPage({ data: { deployments: [{ deployment_id: 1, name: 'x', status: 'Active' }] } }).deployments;
  assert.equal(d.pnl, null);
  assert.equal(d.capital, null);
  assert.equal(d.openPositions, null);
});

test('positions: snake_case list under data.positions', () => {
  const { legs, recognised } = normalizePositions({
    success: true,
    data: { positions: [{ instrument: 'NIFTY 15DEC26 24500 CE', exchange: 'NFO', transaction_type: 'SELL', quantity: 130, avg_price: 142.5, ltp: 118, pnl: 3185, status: 'Open' }] },
  });
  assert.equal(recognised, true);
  assert.deepEqual(
    { symbol: legs[0].symbol, side: legs[0].side, qty: legs[0].qty, entry: legs[0].entryPrice, ltp: legs[0].ltp, pnl: legs[0].pnl, status: legs[0].status },
    { symbol: 'NIFTY 15DEC26 24500 CE', side: 'SELL', qty: 130, entry: 142.5, ltp: 118, pnl: 3185, status: 'open' },
  );
});

test('positions: camelCase array with signed quantities', () => {
  const { legs } = normalizePositions({ data: [{ tradingSymbol: 'X', netQty: -65, averagePrice: 10, lastPrice: 8, m2m: 130 }, { tradingSymbol: 'Y', netQty: 0, averagePrice: 5, avgExitPrice: 6, m2m: 65 }] });
  assert.equal(legs[0].side, 'SELL');
  assert.equal(legs[0].qty, 65);
  assert.equal(legs[0].status, 'open');
  assert.equal(legs[1].status, 'closed');
  assert.equal(legs[1].exitPrice, 6);
});

test('positions: open/closed groups, nested instrument, realised + unrealised', () => {
  const { legs } = normalizePositions({
    data: {
      open: [{ instrument: { symbol: 'A', exchange: 'NFO' }, buy_sell: 'B', qty: 30, entry_price: 100, ltp: 110, realised_pnl: 0, unrealised_pnl: 300 }],
      closed: [{ instrument: { symbol: 'B' }, buy_sell: 'S', qty: 30, entry_price: 50, exit_price: 40, realised_pnl: 300 }],
    },
  });
  assert.equal(legs.length, 2);
  assert.equal(legs[0].symbol, 'A');
  assert.equal(legs[0].exchange, 'NFO');
  assert.equal(legs[0].side, 'BUY');
  assert.equal(legs[0].pnl, 300);
  assert.equal(legs[1].status, 'closed');
  assert.equal(legs[1].side, 'SELL');
});

test('positions: the real Tradetron shape (open flag, signed qty, hidden flag)', () => {
  const r = normalizePositions({
    success: true,
    data: {
      deployment_id: 1000000103,
      as_of: '2026-12-10T18:50:00Z',
      positions_hidden: true,
      positions: [
        { instrument: 'SPY 260116C600', quantity: -2, pnl: 120.5, ltp: 3.1, open: true },
        { instrument: 'SPY 260116P550', quantity: 2, pnl: -40, ltp: 1.2, open: false },
      ],
    },
  });
  assert.equal(r.hidden, true);
  assert.equal(r.asOf, '2026-12-10T18:50:00Z');
  assert.equal(r.legs[0].status, 'open');
  assert.equal(r.legs[0].side, 'SELL');
  assert.equal(r.legs[0].qty, 2);
  assert.equal(r.legs[1].status, 'closed');
  assert.equal(r.legs[1].side, 'BUY');
  assert.equal(r.legs[1].entryPrice, null);
});

test('deployments: overall P&L and total positions from the real API', () => {
  const [d] = normalizeDeploymentsPage({
    data: { last_page: 1, deployments: [{ deployment_id: 7, name: 'x', deployment_type: 'Live Auto', status: 'Active', broker: 'IBKR', pnl: 10, all_pnl: -250, open_positions: 3, total_positions: 8, currency_code: 'USD' }] },
  }).deployments;
  assert.equal(d.allPnl, -250);
  assert.equal(d.totalPositions, 8);
  assert.equal(d.broker, 'IBKR');
  assert.equal(d.currency, 'USD');
});

test('market hours: a list of sessions is open when any one is', () => {
  const sessions = [
    { timezone: 'Asia/Kolkata', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:00', end: '15:45' },
    { timezone: 'America/New_York', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:30', end: '16:15' },
  ];
  // Thu 10 Dec 2026, 18:50 UTC = 13:50 New York, 00:20 IST (Fri)
  assert.equal(isMarketOpen(sessions, new Date('2026-12-10T18:50:00Z')), true);
  assert.equal(isMarketOpen(sessions[0], new Date('2026-12-10T18:50:00Z')), false);
  // Sat 12 Dec 2026, 15:00 UTC: both closed
  assert.equal(isMarketOpen(sessions, new Date('2026-12-12T15:00:00Z')), false);
  // a mistyped zone does not throw
  assert.equal(isMarketOpen([{ ...sessions[0], timezone: 'Not/AZone' }], new Date()), false);
});

test('positions: unknown shape is reported as not recognised', () => {
  assert.equal(normalizePositions({ success: true, data: { message: 'nothing here' } }).recognised, false);
  assert.equal(normalizePositions({ success: true, data: [] }).legs.length, 0);
});

test('demo deployment P&L equals the sum of its legs after parsing', async () => {
  const market = new DemoMarket(1);
  market.lastTick = Infinity; // prices stand still: a move between the two reads would break the sum
  for (const account of market.accountList().slice(0, 3)) {
    const client = market.clientFor(account);
    const page = normalizeDeploymentsPage(await client.get('/me/deployments?page=1'));
    for (const d of page.deployments) {
      const { legs } = normalizePositions(await client.get(`/me/deployments/${d.id}/positions`));
      const sum = Math.round(legs.reduce((s, l) => s + (l.pnl || 0), 0) * 100) / 100;
      assert.ok(Math.abs(sum - d.pnl) < 1, `${account.name} / ${d.name}: legs ${sum} vs deployment ${d.pnl}`);
    }
  }
});

test('market hours use the configured time zone', () => {
  const mh = { timezone: 'Asia/Kolkata', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:00', end: '15:45' };
  assert.equal(isMarketOpen(mh, new Date('2026-12-10T04:30:00Z')), true); // Thu 10:00 IST
  assert.equal(isMarketOpen(mh, new Date('2026-12-10T11:00:00Z')), false); // Thu 16:30 IST
  assert.equal(isMarketOpen(mh, new Date('2026-12-12T05:00:00Z')), false); // Sat
});
