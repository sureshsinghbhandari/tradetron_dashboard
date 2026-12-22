/**
 * Tradetron's positions answer has no orders: only instrument, quantity, P&L, LTP and open or closed. So the orders of a
 * position are worked out here from what each read shows, and kept with the leg (it is saved with the day):
 *
 *  - an open position's average price is LTP -/+ P&L / qty (a buy: ltp - pnl/qty; a sell: ltp + pnl/qty);
 *  - the first read that finds it open is its ENTRY; more quantity later is another ENTRY (its price follows from the
 *    change of the average); less quantity is an EXIT without a price; the read that finds it closed is its EXIT, priced
 *    from the realised P&L.
 *
 * Times are when this dashboard first read the change, so they can be late by a refresh (or by the time the dashboard was
 * not running); prices are as exact as Tradetron's P&L and LTP. Both are worked out, not reported: the page says so.
 */

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** The average price of an open leg, or null when its LTP, P&L, side or quantity is missing. */
export function averagePrice(l) {
  if (l.status !== 'open' || !l.qty || l.ltp == null || l.pnl == null || !l.side) return null;
  return round(l.side === 'BUY' ? l.ltp - l.pnl / l.qty : l.ltp + l.pnl / l.qty, 4);
}

/** One leg's orders after a read: prev is the trace it had before ({ orders, qty, avg } or undefined). */
export function traceLeg(l, prev, at) {
  // real values from Tradetron are never replaced
  if (l.entryPrice != null || l.entryTime != null) return prev;
  const t = prev ? { orders: [...prev.orders], qty: prev.qty, avg: prev.avg, side: prev.side } : { orders: [], qty: 0, avg: null, side: null };
  const avg = averagePrice(l);

  if (l.status === 'open' && avg != null) {
    if (t.qty === 0) {
      t.orders.push({ at, cond: 'ENTRY', side: l.side, qty: l.qty, price: round(avg) });
      t.side = l.side;
    } else if (l.qty > t.qty && t.avg != null) {
      const delta = l.qty - t.qty;
      t.orders.push({ at, cond: 'ENTRY', side: l.side, qty: delta, price: round((avg * l.qty - t.avg * t.qty) / delta) });
    } else if (l.qty < t.qty) {
      t.orders.push({ at, cond: 'EXIT', side: l.side === 'BUY' ? 'SELL' : 'BUY', qty: t.qty - l.qty, price: null });
    }
    t.qty = l.qty;
    t.avg = avg;
  } else if (l.status === 'closed' && t.qty > 0 && t.avg != null && l.pnl != null) {
    // realised P&L of the whole position (the legs of a leg that was cut earlier are inside it)
    const price = round(t.side === 'BUY' ? t.avg + l.pnl / t.qty : t.avg - l.pnl / t.qty);
    t.orders.push({ at, cond: 'EXIT', side: t.side === 'BUY' ? 'SELL' : 'BUY', qty: t.qty, price });
    t.qty = 0;
  } else if (!prev) {
    return undefined; // first seen closed: nothing is known of its orders
  }
  return t.orders.length ? t : undefined;
}

/** The legs of a read with their traces: `before` are the legs of the read before (same deployment). */
export function traceLegs(before, legs, at = new Date().toISOString()) {
  const used = new Map();
  const old = new Map();
  for (const l of before || []) {
    old.set(l.symbol, [...(old.get(l.symbol) || []), l.trace]);
  }
  return legs.map((l) => {
    const i = used.get(l.symbol) || 0;
    used.set(l.symbol, i + 1);
    const trace = traceLeg(l, old.get(l.symbol)?.[i], at);
    return trace ? { ...l, trace } : l;
  });
}
