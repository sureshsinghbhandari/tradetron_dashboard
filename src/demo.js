/**
 * Made-up accounts, strategies and option legs for `npm run demo`. Prices drift every few
 * seconds so the dashboard can be tried without any Tradetron keys. Each demo account answers
 * in a slightly different JSON shape to exercise the positions parser.
 */
import { TradetronError } from './tradetron.js';
import { dateIn, isTradingDay } from './positions.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ACCOUNTS = [
  {
    name: 'Demo · Personal (Zerodha)',
    shape: 'tradetron',
    broker: 'Zerodha',
    perPage: 3,
    deployments: [
      { name: 'Nifty 9:20 Short Straddle', type: 'Live Auto', status: 'Live-Entered', capital: 250000, legs: [
        ['NIFTY 15DEC26 24500 CE', 'NFO', 'SELL', 130, 142.5, 'open'],
        ['NIFTY 15DEC26 24500 PE', 'NFO', 'SELL', 130, 131.2, 'open'],
        ['NIFTY 15DEC26 24800 CE', 'NFO', 'BUY', 130, 38.4, 'open'],
        ['NIFTY 15DEC26 24200 PE', 'NFO', 'BUY', 130, 35.9, 'open'],
      ] },
      { name: 'BankNifty Iron Condor', type: 'Live Auto', status: 'Live-Entered', capital: 300000, legs: [
        ['BANKNIFTY 29DEC26 54500 CE', 'NFO', 'SELL', 60, 310.0, 'open'],
        ['BANKNIFTY 29DEC26 53000 PE', 'NFO', 'SELL', 60, 288.5, 'open'],
        ['BANKNIFTY 29DEC26 55500 CE', 'NFO', 'BUY', 60, 120.0, 'open'],
        ['BANKNIFTY 29DEC26 52000 PE', 'NFO', 'BUY', 60, 109.7, 'open'],
      ] },
      { name: 'Sensex Expiry Scalper', type: 'Live Auto', status: 'Exited', capital: 150000, legs: [
        ['SENSEX 10DEC26 81000 CE', 'BFO', 'BUY', 100, 210.0, 'closed', 246.5],
        ['SENSEX 10DEC26 80500 PE', 'BFO', 'BUY', 100, 185.0, 'closed', 151.0],
      ] },
      { name: 'Nifty Trend Futures', type: 'Live Auto', status: 'Active', capital: 200000, legs: [] },
      { name: 'FinNifty Ratio Spread (paper)', type: 'Paper Trading', status: 'Live-Entered', capital: 100000, legs: [
        ['FINNIFTY 29DEC26 25500 CE', 'NFO', 'BUY', 60, 95.0, 'open'],
        ['FINNIFTY 29DEC26 25800 CE', 'NFO', 'SELL', 120, 41.3, 'open'],
      ] },
    ],
  },
  {
    name: 'Demo · Family (Dhan)',
    shape: 'camel',
    broker: 'Dhan',
    noEventsScope: true,
    perPage: 10,
    deployments: [
      { name: 'Nifty Positional Strangle', type: 'Live Offline', status: 'Live-Entered', capital: 400000, legs: [
        ['NIFTY 29DEC26 25500 CE', 'NFO', 'SELL', 195, 118.0, 'open'],
        ['NIFTY 29DEC26 23500 PE', 'NFO', 'SELL', 195, 102.4, 'open'],
        ['NIFTY 22DEC26 24000 PE', 'NFO', 'SELL', 65, 60.0, 'closed', 21.5],
      ] },
      { name: 'MCX Crude Momentum', type: 'Live Auto', status: 'Paused', capital: 120000, legs: [
        ['CRUDEOIL 16DEC26 FUT', 'MCX', 'BUY', 100, 5895, 'closed', 5862],
      ] },
    ],
  },
  {
    name: 'Demo · HUF (Angel One)',
    shape: 'grouped',
    broker: 'Angel One',
    perPage: 10,
    deployments: [
      { name: 'BankNifty Directional Buyer', type: 'Live Auto', status: 'Live-Entered', capital: 180000, legs: [
        ['BANKNIFTY 29DEC26 54000 CE', 'NFO', 'BUY', 90, 402.0, 'open'],
      ] },
      { name: 'Nifty Calendar Spread', type: 'Live Auto', status: 'Live-Entered', capital: 220000, legs: [
        ['NIFTY 15DEC26 24600 CE', 'NFO', 'SELL', 65, 98.0, 'open'],
        ['NIFTY 29DEC26 24600 CE', 'NFO', 'BUY', 65, 232.0, 'open'],
      ] },
      { name: 'Midcap Select Weekly', type: 'Live Offline', status: 'Error-Execution', capital: 90000, legs: [] },
    ],
    // strategies of the region this login is not set to: only in the creator list
    otherRegion: [
      { name: 'SPX Weekly Call Buyer', type: 'Live Auto', status: 'Live-Entered', capital: 8000, currency: 'USD', broker: 'Tradier', legs: [
        ['OPTIDX_SPX_18DEC2026_CE_6100', 'CBOE', 'BUY', 100, 21.5, 'open'],
      ] },
    ],
  },
  {
    name: 'Demo · US (Tradier)',
    shape: 'tradetron',
    broker: 'Tradier',
    currency: 'USD',
    market: 'US',
    perPage: 10,
    deployments: [
      { name: 'SPX 0DTE Iron Fly', type: 'Live Offline', status: 'Live-Entered', capital: 25000, legs: [
        ['OPTIDX_SPX_10DEC2026_CE_6050', 'CBOE', 'SELL', 100, 18.4, 'open'],
        ['OPTIDX_SPX_10DEC2026_PE_6050', 'CBOE', 'SELL', 100, 17.1, 'open'],
        ['OPTIDX_SPX_10DEC2026_CE_6100', 'CBOE', 'BUY', 100, 3.2, 'open'],
        ['OPTIDX_SPX_10DEC2026_PE_6000', 'CBOE', 'BUY', 100, 2.9, 'open'],
      ] },
      { name: 'QQQ Weekly Put Spread', type: 'Live Auto', status: 'Exited', capital: 10000, legs: [
        ['OPTSTK_QQQ_11DEC2026_PE_520', 'NASDAQ', 'SELL', 300, 4.1, 'closed', 2.35],
        ['OPTSTK_QQQ_11DEC2026_PE_515', 'NASDAQ', 'BUY', 300, 2.6, 'closed', 1.4],
      ] },
      { name: 'SPX 0DTE Buying (paper)', type: 'Paper Trading', status: 'Live-Entered', capital: 10000, legs: [
        ['OPTIDX_SPX_10DEC2026_CE_6075', 'CBOE', 'BUY', 100, 6.5, 'open'],
      ] },
    ],
    otherRegion: [
      { name: 'Nifty Monthly Strangle', type: 'Live Auto', status: 'Live-Entered', capital: 150000, currency: 'INR', broker: 'Zerodha', legs: [
        ['NIFTY 29DEC26 25200 CE', 'NFO', 'SELL', 65, 88.0, 'open'],
        ['NIFTY 29DEC26 23800 PE', 'NFO', 'SELL', 65, 92.5, 'open'],
      ] },
    ],
  },
  { name: 'Demo · Old account (expired key)', expired: true, deployments: [] },
];

// The demo's sign-in password for alex and sam (npm run demo -- --users). Demo data only.
export const DEMO_PASSWORD = 'demo-password';

export class DemoMarket {
  constructor(seed = 7) {
    this.rand = rng(seed);
    this.lastTick = Date.now();
    let nextId = 4100231;
    const deploy = (a, d, otherRegion = false) => ({
      currency: a.currency || 'INR',
      ...d,
      otherRegion,
      id: nextId++,
      pastPnl: Math.round((this.rand() - 0.35) * 60000),
      legs: d.legs.map(([symbol, exchange, side, qty, entry, status, exit]) => ({
        symbol, exchange, side, qty, entry, status, exit: exit ?? null,
        ltp: status === 'open' ? round(entry * (0.85 + this.rand() * 0.3)) : exit,
      })),
    });
    this.accounts = ACCOUNTS.map((a) => ({ ...a, deployments: a.deployments.map((d) => deploy(a, d)) }));
    ACCOUNTS.forEach((a, i) => this.accounts[i].deployments.push(...(a.otherRegion || []).map((d) => deploy(a, d, true))));
    // Engine notifications over the last 24 hours, newest last; tick() adds more.
    for (const a of this.accounts) {
      a.notifications = [];
      for (const d of a.deployments) {
        let t = Date.now() - 23 * 3600_000 + Math.floor(this.rand() * 3600_000);
        while (t < Date.now() - 60_000) {
          a.notifications.push(this.makeNotification(a, d, t));
          t += Math.floor((20 + this.rand() * 160) * 60_000);
        }
      }
      a.notifications.sort((x, y) => x.t - y.t);
    }
    this.lastNotificationAt = Date.now();
  }

  makeNotification(a, d, t) {
    const r = this.rand();
    const leg = d.legs[Math.floor(this.rand() * Math.max(1, d.legs.length))];
    let kind;
    if (r < 0.55) kind = ['Status', 'Notification', 'Status Change', r < 0.28 ? 'Status changed from Live-Entered To Live-Tranching' : 'Status changed from Live-Tranching To Live-Entered'];
    else if (r < 0.85 && leg) kind = ['Execution', 'Order', 'Placed', `${leg.side} ${leg.qty} ${leg.symbol} at ${leg.entry.toFixed(2)}`];
    else if (r < 0.95) kind = ['Condition', 'Notification', 'Entry', `Entry condition met for ${d.name}`];
    else kind = ['Execution', 'Error', 'Order Rejected', 'Broker rejected the order: insufficient funds'];
    return { t, deployment_id: d.id, module: kind[0], category: kind[1], sub_category: kind[2], message: kind[3] };
  }

  tick() {
    if (Date.now() - this.lastNotificationAt > 20_000) {
      this.lastNotificationAt = Date.now();
      for (const a of this.accounts) {
        const live = a.deployments.filter((d) => /live/i.test(d.status));
        if (live.length && this.rand() < 0.5) a.notifications.push(this.makeNotification(a, live[Math.floor(this.rand() * live.length)], Date.now()));
      }
    }
    const steps = Math.min(30, Math.floor((Date.now() - this.lastTick) / 3000));
    if (steps <= 0) return;
    this.lastTick = Date.now();
    for (let i = 0; i < steps; i++) {
      for (const a of this.accounts) {
        for (const d of a.deployments) {
          for (const l of d.legs) {
            if (l.status !== 'open') continue;
            const drift = (this.rand() - 0.5) * 0.03;
            l.ltp = Math.max(0.05, round(l.ltp * (1 + drift)));
          }
        }
      }
    }
  }

  static legPnl(l) {
    const px = l.status === 'open' ? l.ltp : l.exit;
    return round((px - l.entry) * l.qty * (l.side === 'BUY' ? 1 : -1));
  }

  static deploymentPnl(d) {
    return round(d.legs.reduce((s, l) => s + DemoMarket.legPnl(l), 0));
  }

  /** Today's P&L per bucket and currency: { paper: { INR, USD }, auto: {...}, offline: {...} } */
  totals() {
    const out = { paper: {}, auto: {}, offline: {} };
    for (const a of this.accounts) {
      for (const d of a.deployments) {
        const cur = d.currency;
        const bucket = /paper/i.test(d.type) ? 'paper' : /offline/i.test(d.type) ? 'offline' : 'auto';
        out[bucket][cur] = (out[bucket][cur] || 0) + DemoMarket.deploymentPnl(d);
      }
    }
    return out;
  }

  /** A made-up curve covering the last few hours that ends at the current totals. */
  seedHistory(accountIds) {
    const r = rng(99);
    const end = Date.now() - 10_000;
    const open = end - 4 * 3600_000;
    const n = Math.floor((end - open) / 120_000) + 1;
    const target = this.totals();
    const scale = { INR: 2600, USD: 90 };
    const points = Array.from({ length: n }, (_, i) => ({ t: open + i * 120_000, live: {}, paper: {}, auto: {}, offline: {}, byAccount: Object.fromEntries(accountIds.map((id) => [id, {}])) }));
    for (const bucket of ['auto', 'offline', 'paper']) {
      for (const [cur, end] of Object.entries(target[bucket])) {
        let walk = 0;
        const raw = [];
        for (let i = 0; i < n; i++) {
          walk += (r() - (bucket === 'paper' ? 0.5 : 0.48)) * (scale[cur] || 1000) * (bucket === 'paper' ? 0.2 : 0.7);
          raw.push(walk);
        }
        raw.forEach((v, i) => {
          points[i][bucket][cur] = round(v + (end - raw[n - 1]) * (i / (n - 1)));
        });
      }
    }
    for (const p of points) for (const [cur, v] of Object.entries(p.auto)) p.live[cur] = round(v + (p.offline[cur] || 0));
    for (const p of points) for (const [cur, v] of Object.entries(p.offline)) p.live[cur] ??= v;
    return points;
  }

  /** Made-up daily P&L for the months before this one, so the reports have something to show. */
  seedReports(ledger, accounts) {
    const r = rng(777);
    for (const acc of accounts) {
      for (const d of this.accounts[acc.demoIndex].deployments) {
        const today = dateIn(d.currency === 'USD' ? 'America/New_York' : 'Asia/Kolkata');
        const thisMonth = `${today.slice(0, 7)}-01`;
        const end = Date.parse(`${thisMonth}T12:00:00Z`);
        for (let t = end - 420 * 86_400_000; t < end; t += 86_400_000) {
          const date = new Date(t).toISOString().slice(0, 10);
          if (!isTradingDay([{}], date)) continue;
          ledger.put(acc.id, date, { ...d, id: String(d.id), pnl: round((r() - 0.46) * (d.capital || 100000) * 0.014), isPaper: /paper/i.test(d.type) }, true);
        }
      }
    }
  }

  /** Made-up P&L for the earlier trading days of this month, so that the month's ROI has something to show. */
  seedMonth(store, accounts) {
    const r = rng(321);
    for (const acc of accounts) {
      for (const d of this.accounts[acc.demoIndex].deployments) {
        const today = dateIn(d.currency === 'USD' ? 'America/New_York' : 'Asia/Kolkata');
        const key = today.slice(0, 7);
        const entries = [];
        for (let n = 1; `${key}-${String(n).padStart(2, '0')}` < today; n++) {
          const date = `${key}-${String(n).padStart(2, '0')}`;
          if (!isTradingDay([{}], date)) continue; // weekends
          entries.push({ date, trading: true, dep: { id: String(d.id), pnl: round((r() - 0.42) * (d.capital || 100000) * 0.012) } });
        }
        // the last few days also have positions, so the All positions date picker has something to show
        for (const e of entries.slice(-4)) {
          const legs = (d.legs || []).map(({ symbol, exchange, side, qty, entry, exit }) => {
            const out = Math.round(entry * (0.55 + r() * 0.7) * 100) / 100;
            const pnl = Math.round((side === 'SELL' ? entry - out : out - entry) * qty * 100) / 100;
            const px = exit ?? out;
            const orders = [
              { at: `${e.date}T09:20:${String(Math.floor(r() * 59)).padStart(2, '0')}.000Z`, cond: 'ENTRY', side, qty, price: entry },
              { at: `${e.date}T15:10:${String(Math.floor(r() * 59)).padStart(2, '0')}.000Z`, cond: 'EXIT', side: side === 'BUY' ? 'SELL' : 'BUY', qty, price: px },
            ];
            return { symbol, exchange, side, qty, lots: null, entryPrice: null, exitPrice: px, ltp: null, pnl, status: 'closed', entryTime: null, exitTime: null, trace: { orders, qty: 0, avg: entry, side } };
          });
          e.dep = { ...e.dep, name: d.name, type: d.type, status: 'Exited', currency: d.currency, capital: d.capital, broker: d.broker || null, positions: { fetchedAt: `${e.date}T10:00:00.000Z`, error: null, legs, recognised: true, hidden: false, locked: false, asOf: null } };
        }
        store.seed(acc.id, entries);
      }
    }
  }

  /** users: give the accounts to two people (alex and sam), to try sign-in with `npm run demo -- --users`. */
  accountList({ users = false } = {}) {
    const owner = ['alex', 'sam', 'sam', 'alex', 'alex'];
    return this.accounts.map((a, i) => ({
      id: `demo-${i + 1}`,
      name: a.name,
      apiKey: 'ttk_demo',
      demoIndex: i,
      market: a.market || null,
      order: null,
      usernames: users ? [owner[i % owner.length]] : [],
    }));
  }

  clientFor(account) {
    const a = this.accounts[account.demoIndex];
    return {
      get: async (pathAndQuery, { us = false } = {}) => {
        await new Promise((r) => setTimeout(r, 80 + this.rand() * 200));
        if (a.expired) {
          throw new TradetronError(
            'HTTP 401: Invalid or expired API key. The key is wrong, expired or revoked. Create a new one in Tradetron (Creator Hub → Developer API).',
            { status: 401 },
          );
        }
        this.tick();
        const url = new URL(pathAndQuery, 'http://demo');
        const m = /^\/me\/deployments\/([^/]+)\/positions$/.exec(url.pathname);
        if (m) return this.positionsAnswer(a, Number(m[1]), us);
        const page = Number(url.searchParams.get('page') || 1);
        if (url.pathname === '/me/deployments') return this.deploymentsAnswer(a, a.deployments.filter((d) => !d.otherRegion), page);
        if (url.pathname === '/creator/deployments') return this.deploymentsAnswer(a, a.deployments, page);
        if (url.pathname === '/me/notifications') return this.notificationsAnswer(a, url.searchParams);
        throw new TradetronError('HTTP 404: Not found.', { status: 404 });
      },
    };
  }

  deploymentsAnswer(a, list, page) {
    const lastPage = Math.max(1, Math.ceil(list.length / a.perPage));
    const slice = list.slice((page - 1) * a.perPage, page * a.perPage);
    return {
      success: true,
      data: {
        current_page: page,
        last_page: lastPage,
        deployments: slice.map((d) => ({
          deployment_id: d.id,
          name: d.name,
          deployment_type: d.type,
          status: d.status,
          broker: d.broker || a.broker || null,
          own: true,
          open_positions: d.legs.filter((l) => l.status === 'open').length,
          total_positions: d.legs.length,
          capital: d.capital,
          pnl: DemoMarket.deploymentPnl(d),
          all_pnl: round(DemoMarket.deploymentPnl(d) + (d.pastPnl || 0)),
          currency_code: d.currency,
        })),
      },
    };
  }

  /** Same envelope as Tradetron's GET /me/notifications: 24h window, newest first, cursor paging. */
  notificationsAnswer(a, params) {
    if (a.noEventsScope) {
      throw new TradetronError('HTTP 403: This key lacks the events:read scope. Add it to a key in Creator Hub → Developer API.', { status: 403 });
    }
    const floor = Date.now() - 24 * 3600_000;
    const asked = params.get('since') ? Date.parse(params.get('since')) : new Date().setUTCHours(0, 0, 0, 0);
    const since = Math.max(floor, Number.isNaN(asked) ? floor : asked);
    const limit = Math.min(500, Number(params.get('limit')) || 100);
    const ids = params.get('ids') ? new Set(params.get('ids').split(',').map(Number)) : null;
    const before = params.get('cursor') ? Number(params.get('cursor')) : Infinity;
    const rows = a.notifications
      .filter((n) => n.t >= since && n.t < before && (!ids || ids.has(n.deployment_id)))
      .sort((x, y) => y.t - x.t);
    const page = rows.slice(0, limit);
    const truncated = rows.length > limit;
    const utc = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
    const ist = (t) => new Date(t + 19_800_000).toISOString().slice(0, 19) + '+05:30';
    return {
      success: true,
      data: {
        since: utc(since),
        since_iso: ist(since),
        since_clamped: !Number.isNaN(asked) && asked < floor,
        window_hours: 24,
        count: page.length,
        limit,
        truncated,
        next_cursor: truncated ? String(page[page.length - 1].t) : null,
        notifications: page.map((n) => ({ deployment_id: n.deployment_id, at: utc(n.t), at_iso: ist(n.t), module: n.module, category: n.category, sub_category: n.sub_category, message: n.message })),
      },
    };
  }

  /** Like Tradetron: those of the region the login is set to; the US site (us) has the US ones. */
  positionsAnswer(a, id, us) {
    const d = a.deployments.find((x) => x.id === id && (us ? x.currency === 'USD' : !x.otherRegion));
    if (!d) throw new TradetronError('HTTP 404: Deployment not found.', { status: 404 });
    if (a.shape === 'camel') {
      return {
        success: true,
        data: d.legs.map((l) => ({
          tradingSymbol: l.symbol,
          exchange: l.exchange,
          netQty: l.status === 'open' ? (l.side === 'BUY' ? l.qty : -l.qty) : 0,
          averagePrice: l.entry,
          lastPrice: l.status === 'open' ? l.ltp : null,
          avgExitPrice: l.exit,
          m2m: DemoMarket.legPnl(l),
        })),
      };
    }
    if (a.shape === 'grouped') {
      const row = (l) => ({ instrument: { symbol: l.symbol, exchange: l.exchange }, buy_sell: l.side === 'BUY' ? 'B' : 'S', qty: l.qty, entry_price: l.entry, ltp: l.ltp, exit_price: l.exit, realised_pnl: l.status === 'closed' ? DemoMarket.legPnl(l) : 0, unrealised_pnl: l.status === 'open' ? DemoMarket.legPnl(l) : 0 });
      return {
        success: true,
        data: { open: d.legs.filter((l) => l.status === 'open').map(row), closed: d.legs.filter((l) => l.status === 'closed').map(row) },
      };
    }
    // the shape Tradetron's real API returns
    return {
      success: true,
      data: {
        deployment_id: d.id,
        as_of: new Date().toISOString(),
        positions_hidden: false,
        positions: d.legs.map((l) => ({
          instrument: l.symbol,
          quantity: l.side === 'BUY' ? l.qty : -l.qty,
          pnl: DemoMarket.legPnl(l),
          ltp: l.status === 'open' ? l.ltp : l.exit,
          open: l.status === 'open',
        })),
      },
    };
  }
}

const round = (n) => Math.round(n * 100) / 100;
