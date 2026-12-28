/**
 * Past daily P&L brought in from a sheet or CSV, for the days before this dashboard saved any.
 * The first row names the columns: Date and P&L, and as many of Account, Strategy, Deployment ID,
 * Capital and Currency as there are. One row per strategy per day.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const COLUMNS = {
  date: /^(trade|trading)?date$/,
  account: /^(account|accountname|accountid)$/,
  strategy: /^(strategy|strategyname|deploymentname)$/,
  id: /^(deploymentid|deployment|id)$/,
  pnl: /^(pnl|pl|daypnl|dailypnl|profitloss|profit|mtm)$/,
  capital: /^(capital|capitaldeployed|margin)$/,
  currency: /^(currency|ccy)$/,
};

const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** Rows of cells from CSV, or from cells copied out of a spreadsheet (tab-separated). */
export function parseTable(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const head = src.slice(0, src.indexOf('\n') + 1 || src.length);
  const sep = head.includes('\t') ? '\t' : head.includes(';') && !head.includes(',') ? ';' : ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') cell += src[++i];
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell.replace(/\r$/, '')]);
  return rows.map((r) => r.map((v) => v.trim()));
}

/** "₹1,23,456.50", "-$120", "(1,200)" → a number; null when it is not one. */
export function parseAmount(value) {
  let s = String(value ?? '').replace(/[₹$,\s]|Rs\.?|INR|USD/gi, '').replace(/−/g, '-');
  const negative = /^\(.*\)$/.test(s);
  if (negative) s = s.slice(1, -1);
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  return Math.round((negative ? -Number(s) : Number(s)) * 100) / 100;
}

/** 2026-12-24, 24-12-2026, 24/12/26, 24 Dec 2026 → "2026-12-24"; null when it is not a date. */
export function parseDate(value, monthFirst = false) {
  const s = String(value ?? '').trim();
  let y;
  let m;
  let d;
  let hit;
  if ((hit = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s))) [, y, m, d] = hit.map(Number);
  else if ((hit = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s))) {
    const [a, b] = [Number(hit[1]), Number(hit[2])];
    [d, m, y] = monthFirst ? [b, a, Number(hit[3])] : [a, b, Number(hit[3])];
  } else if ((hit = /^(?:[a-z]{3,9},?\s+)?(\d{1,2})[-\s]([a-z]{3,9})[-,\s]+(\d{2}|\d{4})$/i.exec(s))) {
    d = Number(hit[1]);
    m = MONTHS.indexOf(hit[2].slice(0, 3).toLowerCase()) + 1;
    y = Number(hit[3]);
  } else return null;
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** 12/24/2026 among the dates means the month comes first; otherwise day first, as written in India. */
function monthComesFirst(values) {
  let first = false;
  for (const v of values) {
    const hit = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}$/.exec(String(v).trim());
    if (!hit) continue;
    if (Number(hit[1]) > 12) return false;
    if (Number(hit[2]) > 12) first = true;
  }
  return first;
}

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/**
 * Matches the rows of a sheet to accounts and their deployments.
 * accounts: [{ id, name, market, deployments: [{ id, name, currency, type, isPaper, current }] }]
 * defaultAccount: the account for rows that name none.
 * Returns { rows: [{ accountId, date, pnl, capital, dep }], errors: [{ line, message }], newNames, monthFirst }.
 * A strategy no deployment is known by (one no longer deployed) gets an id of its own, "imp-…".
 */
export function planImport(text, accounts, { defaultAccount = '', today }) {
  const table = parseTable(text);
  const header = (table[0] || []).map((h) => h.toLowerCase().replace(/&/g, 'n').replace(/[^a-z]/g, '').replace(/^pnl$|^pandl$|^pnl$/, 'pnl'));
  const col = {};
  for (const [key, re] of Object.entries(COLUMNS)) {
    const i = header.findIndex((h) => re.test(h));
    if (i >= 0) col[key] = i;
  }
  if (col.date == null || col.pnl == null) throw bad('The first row must name the columns, with at least "Date" and "P&L".');
  if (col.strategy == null && col.id == null) throw bad('There must be a "Strategy" or a "Deployment ID" column.');

  const body = table.slice(1).map((cells, i) => ({ cells, line: i + 2 })).filter((r) => r.cells.some(Boolean));
  if (!body.length) throw bad('There are no rows under the column names.');
  const monthFirst = monthComesFirst(body.map((r) => r.cells[col.date]));
  const get = (cells, key) => (col[key] == null ? '' : cells[col[key]] || '');

  const rows = new Map(); // one per account, day and deployment
  const errors = [];
  const newNames = new Map();
  for (const { cells, line } of body) {
    const fail = (message) => errors.push({ line, message });
    const date = parseDate(get(cells, 'date'), monthFirst);
    if (!date) { fail(`"${get(cells, 'date')}" is not a date`); continue; }
    if (date >= today) { fail(`${date} is not in the past: only earlier days are imported`); continue; }
    const pnl = parseAmount(get(cells, 'pnl'));
    if (pnl == null) { fail(`"${get(cells, 'pnl')}" is not an amount`); continue; }
    const capitalText = get(cells, 'capital');
    const capital = capitalText ? parseAmount(capitalText) : null;
    if (capitalText && capital == null) { fail(`"${capitalText}" is not an amount of capital`); continue; }

    const who = get(cells, 'account') || defaultAccount;
    const account = accounts.find((a) => same(a.id, who)) || accounts.find((a) => same(a.name, who)) || (!who && accounts.length === 1 ? accounts[0] : null);
    if (!account) { fail(who ? `No account "${who}"` : 'No account: add an Account column or choose one above'); continue; }

    const id = get(cells, 'id');
    const name = get(cells, 'strategy');
    if (!id && !name) { fail('No strategy'); continue; }
    let found = id ? account.deployments.find((d) => String(d.id) === id) : null;
    if (!found && name) {
      const named = account.deployments.filter((d) => same(d.name, name));
      const current = named.filter((d) => d.current);
      if (named.length > 1 && current.length !== 1) { fail(`${account.name} has ${named.length} deployments named "${name}": add a Deployment ID column`); continue; }
      found = current[0] || named[0] || null;
    }
    if (!found) {
      const slug = (id || name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'strategy';
      found = { id: id || `imp-${slug}`, name: name || id, type: null, isPaper: false };
      newNames.set(`${account.id}|${found.id}`, `${account.name}: ${found.name}`);
    }
    const stated = get(cells, 'currency').toUpperCase().replace('₹', 'INR').replace('$', 'USD');
    if (stated && !['INR', 'USD'].includes(stated)) { fail(`Currency "${stated}" is not INR or USD`); continue; }
    const currency =
      found.currency || stated || (/\$|USD/i.test(get(cells, 'pnl')) || account.market === 'US' ? 'USD' : null) ||
      (/₹|INR|Rs/i.test(get(cells, 'pnl')) || account.market === 'IN' ? 'INR' : null) ||
      [...new Set(account.deployments.map((d) => d.currency).filter(Boolean))].reduce((only, c, _, all) => (all.length === 1 ? c : only), null);
    if (!currency) { fail('Add a Currency column (INR or USD)'); continue; }
    rows.set(`${account.id}|${date}|${found.id}`, { accountId: account.id, date, pnl, capital, dep: { ...found, currency } });
  }
  return { rows: [...rows.values()], errors, newNames: [...newNames.values()], monthFirst };
}
