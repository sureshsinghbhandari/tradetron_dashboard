/**
 * Turns Tradetron Developer API answers into the shapes the dashboard uses.
 *
 * The deployments list is documented (deployment_id, name, deployment_type, status,
 * open_positions, capital, pnl, currency_code). The positions answer is not, so the leg
 * parser looks for the usual field names (snake_case or camelCase) and keeps the raw row.
 * Values that are missing stay null: nothing is estimated.
 */

const canon = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

function indexKeys(obj) {
  const map = new Map();
  for (const k of Object.keys(obj)) {
    const c = canon(k);
    if (!map.has(c)) map.set(c, k);
  }
  return map;
}

const present = (v) => v !== undefined && v !== null && v !== '';

/** First present value among the candidate keys (compared case- and underscore-insensitively). */
export function pick(obj, candidates) {
  if (!obj || typeof obj !== 'object') return undefined;
  const keys = indexKeys(obj);
  for (const c of candidates) {
    const real = keys.get(canon(c));
    if (real !== undefined && present(obj[real])) return obj[real];
  }
  return undefined;
}

export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const cleaned = v.replace(/[,\s₹$]/g, '').replace(/^\((.*)\)$/, '-$1');
    if (!cleaned || !/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(cleaned)) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function text(v) {
  if (!present(v)) return null;
  if (typeof v === 'object') {
    const inner = pick(v, ['name', 'symbol', 'tradingsymbol', 'display_name', 'title', 'label']);
    return inner == null ? null : String(inner);
  }
  return String(v);
}

/* ---------------------------------------------------------------- deployments */

export function normalizeDeployment(row) {
  const type = text(pick(row, ['deployment_type', 'execution_type', 'execution', 'mode', 'type']));
  const broker = text(pick(row, ['broker', 'broker_name', 'broker_account']));
  const openRaw = pick(row, ['open_positions', 'open_positions_count', 'open_legs', 'open_position_count']);
  const inlineLegs = Array.isArray(openRaw) ? openRaw.map((r) => normalizeLeg(r, 'open')) : null;
  const strategy = pick(row, ['strategy']);

  return {
    id: String(pick(row, ['deployment_id', 'deployed_strategy_id', 'id']) ?? ''),
    name:
      text(pick(row, ['name', 'deployment_name', 'strategy_name', 'title'])) ||
      text(strategy) ||
      'Unnamed deployment',
    type,
    isPaper: /paper/i.test(type || '') || /paper/i.test(broker || ''),
    status: text(pick(row, ['status', 'state'])),
    broker,
    openPositions: inlineLegs ? inlineLegs.length : num(openRaw),
    totalPositions: num(pick(row, ['total_positions', 'total_positions_count'])),
    capital: num(pick(row, ['capital', 'deployed_capital', 'capital_required', 'margin'])),
    // Tradetron: pnl = today's live P&L, all_pnl = overall P&L of the deployment
    pnl: num(pick(row, ['pnl', 'live_pnl', 'total_pnl', 'm2m', 'mtm'])),
    allPnl: num(pick(row, ['all_pnl', 'overall_pnl'])),
    currency: text(pick(row, ['currency_code', 'currency'])) || 'INR',
    own: pick(row, ['own']) ?? null, // creator list only: false when a subscriber deployed it
    inlineLegs,
  };
}

export function normalizeDeploymentsPage(body) {
  const data = body?.data ?? body;
  let rows = [];
  if (Array.isArray(data)) rows = data;
  else if (data && typeof data === 'object') {
    const list = pick(data, ['deployments', 'data', 'items', 'rows']);
    if (Array.isArray(list)) rows = list;
  }
  const lastPage = Math.max(1, Math.trunc(num(pick(data, ['last_page', 'total_pages', 'pages'])) || 1));
  return {
    deployments: rows.filter((r) => r && typeof r === 'object').map(normalizeDeployment),
    lastPage,
  };
}

/* ---------------------------------------------------------------- positions */

const GROUPS = {
  open: 'open',
  openpositions: 'open',
  openlegs: 'open',
  active: 'open',
  closed: 'closed',
  closedpositions: 'closed',
  closedlegs: 'closed',
  exited: 'closed',
  squaredoff: 'closed',
};
const LIST_KEYS = ['positions', 'legs', 'data', 'items', 'rows', 'list', 'records', 'trades'];

const isRowArray = (v) => Array.isArray(v) && v.every((r) => r && typeof r === 'object');

function findLegArrays(data, depth = 0) {
  if (isRowArray(data)) return [{ rows: data, hint: null }];
  if (!data || typeof data !== 'object' || depth > 3) return [];

  const keys = indexKeys(data);
  const grouped = [];
  for (const [c, real] of keys) {
    if (GROUPS[c] && isRowArray(data[real])) grouped.push({ rows: data[real], hint: GROUPS[c] });
  }
  if (grouped.length) return grouped;

  for (const k of LIST_KEYS) {
    const real = keys.get(canon(k));
    if (real !== undefined) {
      const found = findLegArrays(data[real], depth + 1);
      if (found.length) return found;
    }
  }
  for (const real of keys.values()) {
    if (isRowArray(data[real]) && data[real].length) return [{ rows: data[real], hint: null }];
  }
  return [];
}

function normalizeSide(raw, qty) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (/^(b|buy|long|l|bought)$/.test(s)) return 'BUY';
  if (/^(s|sell|short|sold)$/.test(s)) return 'SELL';
  if (qty != null && qty < 0) return 'SELL';
  if (qty != null && qty > 0) return 'BUY';
  return null;
}

function normalizeStatus(raw, hint, qty, exitPrice, openFlag) {
  if (typeof openFlag === 'boolean') return openFlag ? 'open' : 'closed';
  if (hint) return hint;
  const s = String(raw ?? '').toLowerCase();
  if (/(clos|exit|squar|complete|settled)/.test(s)) return 'closed';
  if (/(open|active|live|running|entered)/.test(s)) return 'open';
  if (qty === 0) return 'closed';
  if (exitPrice != null) return 'closed';
  if (qty != null) return 'open';
  return 'unknown';
}

function nestedExchange(row) {
  const inst = pick(row, ['instrument', 'contract', 'scrip']);
  return inst && typeof inst === 'object' ? text(pick(inst, ['exchange', 'exch', 'segment'])) : null;
}

export function normalizeLeg(row, hint = null) {
  let symbol = text(
    pick(row, [
      'symbol', 'trading_symbol', 'tradingsymbol', 'instrument_name', 'instrument', 'scrip',
      'contract', 'ticker', 'display_name', 'name',
    ]),
  );
  if (!symbol) {
    const parts = [
      pick(row, ['underlying', 'underlying_symbol']),
      pick(row, ['expiry', 'expiry_date']),
      pick(row, ['strike', 'strike_price']),
      pick(row, ['option_type', 'opt_type', 'right']),
    ].filter(present);
    symbol = parts.length ? parts.join(' ') : null;
  }

  const qtyRaw = num(pick(row, ['quantity', 'qty', 'net_qty', 'net_quantity', 'open_qty', 'filled_qty']));
  const side = normalizeSide(pick(row, ['side', 'transaction_type', 'buy_sell', 'direction', 'position_type', 'action', 'type']), qtyRaw);
  const qty = qtyRaw == null ? null : Math.abs(qtyRaw);
  const exitPrice = num(pick(row, ['exit_price', 'avg_exit_price', 'average_exit_price', 'close_price']));

  let pnl = num(pick(row, ['pnl', 'm2m', 'mtm', 'profit_loss', 'profit', 'net_pnl', 'total_pnl']));
  if (pnl == null) {
    const realised = num(pick(row, ['realised_pnl', 'realized_pnl', 'booked_pnl']));
    const unrealised = num(pick(row, ['unrealised_pnl', 'unrealized_pnl']));
    if (realised != null || unrealised != null) pnl = (realised || 0) + (unrealised || 0);
  }

  return {
    symbol: symbol || '—',
    exchange: text(pick(row, ['exchange', 'exch', 'segment'])) || nestedExchange(row),
    side,
    qty,
    lots: num(pick(row, ['lots', 'lot', 'lot_qty'])),
    entryPrice: num(pick(row, [
      'entry_price', 'avg_price', 'average_price', 'avg_entry_price', 'average_entry_price',
      'buy_avg', 'traded_price', 'fill_price', 'entry', 'price',
    ])),
    exitPrice,
    ltp: num(pick(row, ['ltp', 'last_price', 'last_traded_price', 'mark_price', 'current_price', 'cmp', 'market_price'])),
    pnl,
    status: normalizeStatus(pick(row, ['status', 'state', 'position_status']), hint, qtyRaw, exitPrice, pick(row, ['open', 'is_open'])),
    entryTime: text(pick(row, ['entry_time', 'entry_date', 'opened_at', 'created_at', 'time'])),
    exitTime: text(pick(row, ['exit_time', 'exit_date', 'closed_at'])),
  };
}

export function normalizePositions(body) {
  const data = body?.data ?? body;
  const groups = findLegArrays(data);
  const legs = groups.flatMap(({ rows, hint }) => rows.map((r) => normalizeLeg(r, hint)));
  const meta = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return {
    legs,
    recognised: groups.length > 0,
    hidden: pick(meta, ['positions_hidden', 'hidden']) === true,
    asOf: text(pick(meta, ['as_of', 'asof', 'updated_at'])),
  };
}
