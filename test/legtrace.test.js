import { test } from 'node:test';
import assert from 'node:assert/strict';
import { averagePrice, traceLegs } from '../src/legtrace.js';

const open = (o = {}) => ({ symbol: 'X', side: 'BUY', qty: 65, ltp: 1.4, pnl: -65, status: 'open', entryPrice: null, entryTime: null, ...o });

test('average price of an open leg from LTP and P&L', () => {
  assert.equal(averagePrice(open()), 2.4);
  assert.equal(averagePrice(open({ side: 'SELL', ltp: 90, pnl: 650, qty: 65 })), 100);
  assert.equal(averagePrice(open({ ltp: null })), null);
  assert.equal(averagePrice(open({ status: 'closed' })), null);
});

test('entry when first seen open, exit priced from the realised P&L, and the orders are kept between reads', () => {
  let legs = traceLegs([], [open()], 't1');
  assert.deepEqual(legs[0].trace.orders, [{ at: 't1', cond: 'ENTRY', side: 'BUY', qty: 65, price: 2.4 }]);
  legs = traceLegs(legs, [open({ ltp: 3, pnl: 39 })], 't2'); // price moved, same position
  assert.equal(legs[0].trace.orders.length, 1);
  legs = traceLegs(legs, [open({ qty: 0, ltp: 3.4, pnl: 65, status: 'closed', side: null })], 't3');
  assert.deepEqual(legs[0].trace.orders[1], { at: 't3', cond: 'EXIT', side: 'SELL', qty: 65, price: 3.4 });
  // and again after a restart: the saved leg carries the trace
  assert.equal(traceLegs(legs, [open({ qty: 0, pnl: 65, status: 'closed', side: null })], 't4')[0].trace.orders.length, 2);
});

test('more quantity is another entry, priced from the change of the average; less is an exit without a price', () => {
  let legs = traceLegs([], [open({ qty: 10, ltp: 100, pnl: 0 })], 't1'); // avg 100
  legs = traceLegs(legs, [open({ qty: 30, ltp: 110, pnl: 300 })], 't2'); // avg 100 - 300/30... ltp - pnl/qty = 100
  assert.equal(legs[0].trace.orders[1].price, 100);
  legs = traceLegs(legs, [open({ qty: 20, ltp: 110, pnl: 200 })], 't3');
  assert.deepEqual(legs[0].trace.orders[2], { at: 't3', cond: 'EXIT', side: 'SELL', qty: 10, price: null });
});

test('a leg first seen closed has no orders; real values from Tradetron are left alone; legs of one symbol are told apart', () => {
  assert.equal(traceLegs([], [open({ status: 'closed', qty: 0, side: null })], 't')[0].trace, undefined);
  assert.equal(traceLegs([], [open({ entryPrice: 5 })], 't')[0].trace, undefined);
  const two = traceLegs([], [open(), open({ side: 'SELL', ltp: 10, pnl: 5, qty: 5 })], 't');
  assert.equal(two[0].trace.orders[0].price, 2.4);
  assert.equal(two[1].trace.orders[0].price, 11);
});
