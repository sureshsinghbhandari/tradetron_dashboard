import test from 'node:test';
import assert from 'node:assert/strict';
import { KotakProvider, QuoteService, TradierProvider, occSymbol, parseOption } from '../src/quotes.js';

const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('option symbols of several shapes are understood', () => {
  assert.deepEqual(parseOption('NIFTY 29DEC26 24500 CE'), { underlying: 'NIFTY', expiry: '2026-12-29', strike: 24500, type: 'C' });
  assert.deepEqual(parseOption('SPY 2025-08-15 450.5 PUT'), { underlying: 'SPY', expiry: '2025-08-15', strike: 450.5, type: 'P' });
  assert.equal(occSymbol(parseOption('SPY250815C00450000')), 'SPY250815C00450000');
  assert.equal(occSymbol(parseOption('TSLA 08/15/2025 150 C')), 'TSLA250815C00150000');
  assert.equal(parseOption('CRUDEOIL 16DEC26 FUT'), null);
  assert.equal(parseOption('SPY'), null);
});

test('Tradier: prices come back under the symbols asked for, with a bearer token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return json({ quotes: { quote: [{ symbol: 'SPY250815C00450000', last: 2.5, bid: 2.4, ask: 2.6 }, { symbol: 'SPY', last: null, bid: 449, ask: 451 }], unmatched_symbols: {} } });
  };
  const t = new TradierProvider({ token: 'x' }, fetchImpl);
  const got = await t.quote(['SPY 15AUG25 450 CE', 'SPY', 'not a symbol']);
  assert.equal(got.get('SPY 15AUG25 450 CE').price, 2.5);
  assert.equal(got.get('SPY').price, 450); // no last trade: the middle of bid and ask
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer x');
  assert.match(String(calls[0].init.body), /SPY250815C00450000/);
});

test('Tradier: an HTTP error is an error, not a price', async () => {
  const t = new TradierProvider({ token: 'x' }, async () => json({}, false, 401));
  await assert.rejects(t.quote(['SPY']), /Tradier: HTTP 401/);
});

test('Kotak: finds the contract in the scrip master and reads its price', async () => {
  const expiry = Date.UTC(2026, 11, 29) / 1000 - 315_532_800;
  const csv = ['pSymbol,pSymbolName,pOptionType,lExpiryDate,dStrikePrice;', `55001,NIFTY,CE,${expiry},2450000`, `55002,NIFTY,PE,${expiry},2450000`].join('\n');
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    if (url.endsWith('/file-paths')) return json({ data: { baseFolder: 'x', filesPaths: ['https://files/nse_cm.csv', 'https://files/transformed/nse_fo.csv'] } });
    if (url === 'https://files/transformed/nse_fo.csv') return json(csv);
    assert.equal(init.headers.Authorization, 'ck');
    return json([{ exchange_token: '55001', ltp: '120.5' }, { display_symbol: 'Nifty 50', exchange_token: 'Nifty 50', ltp: '24512.3' }]);
  };
  const k = new KotakProvider({ consumerKey: 'ck', baseUrl: 'https://base/' }, fetchImpl);
  const got = await k.quote(['NIFTY 29DEC26 24500 CE', 'NIFTY 29DEC26 25000 CE', 'NIFTY']);
  assert.equal(got.get('NIFTY 29DEC26 24500 CE').price, 120.5);
  assert.equal(got.get('NIFTY').price, 24512.3);
  assert.equal(got.has('NIFTY 29DEC26 25000 CE'), false); // not in the master: no price rather than a wrong one
  assert.ok(urls.some((u) => u.includes('/quotes/neosymbol/')));
});

test('Kotak: the address comes from the trading app, which is never logged in to from here', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url === 'http://127.0.0.1:3000/x') return json({ baseUrl: 'https://e9.example/', loggedInAt: 1 });
    return json([{ exchange_token: 'Nifty 50', ltp: '100' }]);
  };
  const k = new KotakProvider({ consumerKey: 'ck', baseUrlFrom: 'http://127.0.0.1:3000/x' }, fetchImpl);
  assert.equal((await k.quote(['NIFTY'])).get('NIFTY').price, 100);
  assert.ok(urls.some((u) => u.startsWith('https://e9.example/script-details/1.0/quotes/neosymbol/nse_cm|Nifty%2050/ltp')));
  const none = new KotakProvider({ consumerKey: 'ck', baseUrlFrom: 'http://127.0.0.1:3000/x' }, async () => json({ baseUrl: null }));
  await assert.rejects(none.quote(['NIFTY']), /no live Kotak session/);
  const remote = new KotakProvider({ consumerKey: 'ck', baseUrlFrom: 'http://evil.example/x' }, fetchImpl);
  await assert.rejects(remote.quote(['NIFTY']), /local address/);
});

test('Kotak: the typed-in address is the fallback when the trading app cannot say', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url === 'http://127.0.0.1:3000/x') return json({ baseUrl: null });
    return json([{ exchange_token: 'Nifty 50', ltp: '100' }]);
  };
  const k = new KotakProvider({ consumerKey: 'ck', baseUrl: 'https://fixed.example', baseUrlFrom: 'http://127.0.0.1:3000/x' }, fetchImpl);
  assert.equal((await k.quote(['NIFTY'])).get('NIFTY').price, 100);
  assert.ok(urls.some((u) => u.startsWith('https://fixed.example/script-details/')));
});

test('the service reads only what is asked for, at most once per gap, and drops what is no longer asked', async () => {
  let now = 1_000_000;
  let reads = 0;
  const us = { name: 'Tradier', quote: async (s) => { reads += 1; return new Map(s.map((x) => [x, { price: 1 }])); } };
  const svc = new QuoteService({ us, minGapMs: 10_000, keepMs: 30_000, now: () => now });
  assert.equal(svc.want('INR', ['NIFTY']), null); // no India broker
  await svc.want('USD', ['SPY']);
  assert.equal(svc.get('USD', 'SPY').price, 1);
  svc.want('USD', ['QQQ']);
  assert.equal(reads, 1); // too soon
  now += 11_000;
  await svc.want('USD', ['QQQ']);
  assert.equal(reads, 2);
  now += 31_000;
  us.quote = async (s) => { assert.deepEqual(s, ['IWM']); return new Map(); };
  await svc.want('USD', ['IWM']);
  const failing = new QuoteService({ us: { name: 'Tradier', quote: async () => { throw new Error('Tradier: HTTP 500'); } }, now: () => now });
  await failing.want('USD', ['SPY']);
  assert.equal(failing.status().USD.error, 'Tradier: HTTP 500');
});

test("Tradetron's own leg names are understood, and SPX options are asked for under both Tradier roots", async () => {
  assert.deepEqual(parseOption('OPTIDX_SPX_21DEC2026_CE_7345'), { underlying: 'SPX', expiry: '2026-12-21', strike: 7345, type: 'C' });
  assert.deepEqual(parseOption('OPTIDX_NIFTY_29DEC2026_PE_25700'), { underlying: 'NIFTY', expiry: '2026-12-29', strike: 25700, type: 'P' });
  assert.equal(parseOption('OPTIDX_SPX_21DEC2026_XX_7345'), null);
  let asked = '';
  const fetchImpl = async (url, init) => {
    asked = String(init.body);
    return json({ quotes: { quote: { symbol: 'SPXW261221C07345000', last: 10.1, bid: 10, ask: 10.1 }, unmatched_symbols: { symbol: ['SPX261221C07345000'] } } });
  };
  const t = new TradierProvider({ token: 't' }, fetchImpl);
  const got = await t.quote(['OPTIDX_SPX_21DEC2026_CE_7345']);
  assert.equal(got.get('OPTIDX_SPX_21DEC2026_CE_7345').price, 10.1);
  assert.match(asked, /SPX261221C07345000/);
  assert.match(asked, /SPXW261221C07345000/);
});
