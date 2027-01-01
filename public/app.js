/* Tradetron multi-account P&L dashboard: browser side. Polls the local server every 5s. */

import { createBrokerTab } from './broker.js';
import { createReports } from './reports.js';

const $ = (sel) => document.querySelector(sel);
const POLL_MS = 5000;
// one set of view settings per page, so two people on one browser don't change each other's
const PAGE_USER = (/^\/u\/([^/]+)\//.exec(location.pathname) || [])[1] || '';
const STORE = PAGE_USER ? `ttdash.ui.v1.${PAGE_USER}` : 'ttdash.ui.v1';

/* ------------------------------------------------------------------ UI state */

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(STORE) || '{}');
  } catch {
    return {};
  }
})();

// The sections above the tabs, and whether each is open until the user clicks it.
// the P&L by account chart starts collapsed on every load; the top figure keeps what you chose
const SECTION_DEFAULTS = { today: true, accounts: false };
// Only what differs from the defaults is saved. Before, all were ("sections"), and "accounts" started
// closed: a saved "closed" for it may be just that old default, so it is left out.
const savedSections = saved.sectionChoices ?? { ...saved.sections, accounts: undefined };

const ui = {
  // 'auto' shows paper deployments only when there are no live ones; 'on' / 'off' once the user picks
  paperMode: ['on', 'off'].includes(saved.paperMode) ? saved.paperMode : 'auto',
  // 'IN' or 'US' once the user picks; until then the market with more deployments
  marketMode: ['IN', 'US'].includes(saved.marketMode) ? saved.marketMode : 'auto',
  // the switch next to it: every strategy, or only Live Auto or Live Offline ones
  typeMode: ['auto', 'offline', 'shared'].includes(saved.typeMode) ? saved.typeMode : 'all',
  privacy: saved.privacy ?? false,
  openOnly: saved.openOnly ?? false,
  setFilter: typeof saved.setFilter === 'string' ? saved.setFilter : '',
  favOnly: saved.favOnly === true || PAGE_USER === 'favorites',
  favAccounts: new Set(Array.isArray(saved.favAccounts) ? saved.favAccounts : []),
  favDeps: new Set(Array.isArray(saved.favDeps) ? saved.favDeps : []),
  view: ['positions', 'notifications', 'strategies', 'reports', 'broker'].includes(saved.view) ? saved.view : 'accounts',
  report: { tab: 'daily', group: 'strategy', account: '', strategy: '', ...(saved.report || {}) },
  stratSort: saved.stratSort?.key ? saved.stratSort : { key: 'account', dir: 1 },
  legOpen: new Set(), // positions whose orders are shown
  stratAccount: '', // '' = every account; else the account's id, or text matched against account names
  stratMarket: ['IN', 'US'].includes(saved.stratMarket) ? saved.stratMarket : 'all',
  notif: { account: '', deployment: '', range: '24h', type: '', ...(saved.notif || {}) },
  notifFormat: saved.notifFormat === 'json' ? 'json' : 'csv',
  notifFilename: null, // the user's own file name; null means the script name
  sort: saved.sort || { key: 'pnl', dir: -1 },
  // the order of the accounts, in By account and All positions: as in accounts.json, or by P&L, month ROI or name
  accountSort: ['pnl', 'roi', 'name'].includes(saved.accountSort) ? saved.accountSort : 'order',
  // All positions: the accounts whose group is folded
  // All positions starts folded: the accounts and, inside them, the strategies the user has opened
  posOpen: new Set(saved.posOpen || []),
  posStratOpen: new Set(saved.posStratOpen || []),
  // By account: every page load starts with all tiles (and the strategies in them) collapsed; these are the ones opened since (by a click or Expand all)
  openAccounts: new Set(),
  // while a filter is typed, matches start folded too: what the user opens then, apart from the sets above
  searchOpen: new Set(),
  searchPosOpen: new Set(),
  searchStratOpen: new Set(),
  expanded: new Set(),
  search: '',
  sections: Object.fromEntries(Object.entries(SECTION_DEFAULTS).map(([k, open]) => [k, k === 'accounts' ? open : savedSections[k] ?? open])),
};

function persistUi() {
  localStorage.setItem(
    STORE,
    JSON.stringify({
      paperMode: ui.paperMode,
      marketMode: ui.marketMode,
      typeMode: ui.typeMode,
      privacy: ui.privacy,
      openOnly: ui.openOnly,
      setFilter: ui.setFilter,
      favOnly: ui.favOnly,
      favAccounts: [...ui.favAccounts],
      favDeps: [...ui.favDeps],
      view: ui.view,
      notif: ui.notif,
      notifFormat: ui.notifFormat,
      sort: ui.sort,
      accountSort: ui.accountSort,
      posOpen: [...ui.posOpen],
      posStratOpen: [...ui.posStratOpen],
      stratSort: ui.stratSort,
      report: ui.report,
      stratMarket: ui.stratMarket,
      sectionChoices: Object.fromEntries(Object.entries(ui.sections).filter(([k, open]) => open !== SECTION_DEFAULTS[k])),
    }),
  );
}

let state = null;
let autoPaper = false;
let autoMarket = 'US';

/* ---------- External / shared strategy SIDs per account ---------- */
// accountId -> { sids, hasCookie, addOpen, cookieOpen, loadedAt }
const extSidState = new Map();
let extSidPollTimer = null;

async function loadExtSids(accountId, quiet = false) {
  try {
    const r = await fetch(`api/accounts/${encodeURIComponent(accountId)}/external-sids`);
    if (!r.ok) return; // not supported (hosted or no sidFetcher)
    const data = await r.json();
    const prev = extSidState.get(accountId) || { addOpen: false, cookieOpen: false };
    extSidState.set(accountId, { ...prev, sids: data.data?.sids || [], hasCookie: Boolean(data.data?.hasCookie), loadedAt: Date.now() });
    scheduleExtSidPoll();
    if (!quiet) render();
  } catch { /* ignore */ }
}

/** If any SID is currently fetching, poll frequently; otherwise cancel. */
function scheduleExtSidPoll() {
  const anyFetching = [...extSidState.values()].some((s) => s.sids?.some((x) => x.fetching));
  if (anyFetching && !extSidPollTimer) {
    extSidPollTimer = setInterval(async () => {
      for (const [id, s] of extSidState) {
        if (s.sids?.some((x) => x.fetching)) await loadExtSids(id);
      }
    }, 2000);
  } else if (!anyFetching && extSidPollTimer) {
    clearInterval(extSidPollTimer);
    extSidPollTimer = null;
  }
}

/** <tr> rows for fetched external SIDs, appended inside the same deployments table. */
/* Orders view of a shared SID: pick a counter, see its saved orders (fetched by the server into data/sid-data). */
const IST_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const extSideCls = (side) => (/^b/i.test(side || '') ? 'side-buy' : /^s/i.test(side || '') ? 'side-sell' : '');

function extPickerHtml(a, x, s) {
  const sel = s.ordersSel?.[x.sid];
  const pnlOf = new Map((x.runCounters || []).map((r) => [Number(r.run_counter), r.pnl]));
  const options = [...(s.counterList?.[x.sid] || [])].sort((p, q) => q - p).map((n) => {
    const p = pnlOf.get(n);
    return `<option value="${n}" ${n === sel ? 'selected' : ''}>Counter ${n}${p != null ? ` · ${money(p, 'INR', { sign: true })}` : ''}</option>`;
  }).join('');
  return `<select class="ext-orders-pick" data-action="ext-orders-pick" data-account="${esc(a.id)}" data-sid="${esc(x.sid)}">${options}</select>`;
}

function extOrdersHtml(a, x, s) {
  const sel = s.ordersSel?.[x.sid];
  const list = s.counterList?.[x.sid];
  if (!list) return '<div class="dim" style="padding:8px">Loading…</div>';
  if (!list.length) return '<div class="dim" style="padding:8px">No orders saved yet. Press ↻ to fetch them.</div>';
  const picker = extPickerHtml(a, x, s);
  const data = s.ordersCache?.[`${x.sid}/${sel}`];
  let body;
  if (data === 'loading' || data === undefined) body = '<div class="dim" style="padding:8px">Loading…</div>';
  else if (data === 'error') body = '<div class="dim" style="padding:8px">Could not load this counter.</div>';
  else {
    // The same grouped format as any strategy: a row per symbol, open it for its ENTRY / EXIT orders.
    const failed = Object.entries(data.instruments || {}).filter(([, v]) => v?.error).map(([k, v]) => `<div class="neg" style="padding:2px 8px">${esc(k)}: ${esc(v.error)}</div>`).join('');
    const legs = legsFromRows(counterToRows(data));
    if (!legs.length) body = `${failed}<div class="dim" style="padding:8px">No positions in this counter.</div>`;
    else {
      const cols = legColumns(legs);
      const legSum = legs.reduce((t, l) => t + l.pnl, 0);
      const sort = legSort();
      const rows = legs.sort(legOrder(sort)).map((l) => legRowsHtml(l, 'INR', cols, `${a.id}:${x.sid}:${sel}:${l.symbol}`, colsBeforePnl(cols) + 2)).join('');
      body = `${failed}<div class="table-wrap"><table class="grid legs-table cards"><thead><tr>${legHeadCells(cols, sortableTh(sort))}</tr></thead><tbody>${rows}</tbody><tfoot><tr><td colspan="${colsBeforePnl(cols)}">Sum of legs shown</td><td class="num amt ${tone(legSum)}">${money(legSum, 'INR', { sign: true, decimals: 2 })}</td><td></td></tr></tfoot></table></div>`;
    }
  }
  return `<div class="ext-orders-box"><div style="margin-bottom:6px">${picker}</div>${body}</div>`;
}

async function loadExtCounter(id, sid, n) {
  const s = extSidState.get(id);
  if (!s) return;
  s.ordersCache = s.ordersCache || {};
  const key = `${sid}/${n}`;
  if (s.ordersCache[key] && s.ordersCache[key] !== 'error') return;
  s.ordersCache[key] = 'loading';
  render();
  try {
    const r = await fetch(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(sid)}/counter/${n}`);
    const j = await r.json();
    s.ordersCache[key] = r.ok && j.data ? j.data : 'error';
  } catch { s.ordersCache[key] = 'error'; }
  render();
}

async function toggleExtOrders(id, sid) {
  const s = extSidState.get(id);
  if (!s) return;
  s.ordersOpen = { ...(s.ordersOpen || {}), [sid]: !s.ordersOpen?.[sid] };
  render();
  if (!s.ordersOpen[sid]) return;
  try {
    const r = await fetch(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(sid)}/counters`);
    const j = await r.json();
    const list = j.data?.counters || [];
    s.counterList = { ...(s.counterList || {}), [sid]: list };
    s.ordersSel = { ...(s.ordersSel || {}) };
    if (list.length && !list.includes(s.ordersSel[sid])) s.ordersSel[sid] = list[list.length - 1];
  } catch { s.counterList = { ...(s.counterList || {}), [sid]: [] }; }
  render();
  const n = s.ordersSel?.[sid];
  if (n != null) loadExtCounter(id, sid, n);
}

/** The shared strategies of an account that the header switches keep: India only, and not under Live Auto / Live Offline. */
const extSidsOf = (a) => (state?.hosted || currentMarket() !== 'IN' || ['auto', 'offline'].includes(ui.typeMode) ? [] : extSidState.get(a.id)?.sids || []);

/** In All positions on an earlier day, only the shared strategies that traded that day. */
const extSidsShown = (a) => {
  const list = extSidsOf(a);
  if (!(ui.view === 'positions' && posDate)) return list;
  const dates = extSidState.get(a.id)?.datesCache || {};
  return list.filter((x) => (dates[x.sid] || []).includes(posDate));
};

/** The India days each shared strategy has orders for: read once, and added to the dates the day picker knows. */
async function loadExtDates() {
  const extra = new Set();
  await Promise.all([...extSidState].flatMap(([id, s]) => (s.sids || []).map(async (x) => {
    try {
      const r = await fetch(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(x.sid)}/dates`);
      const body = (await r.json()).data;
      const list = body?.dates || [];
      s.datesCache = { ...(s.datesCache || {}), [x.sid]: list };
      s.dayCounters = { ...(s.dayCounters || {}), [x.sid]: body?.byDay || {} };
      list.forEach((d) => extra.add(d));
    } catch { /* skip */ }
  })));
  extDays = extra;
  mergeExtDays();
}
let extDays = new Set();
function mergeExtDays() {
  if (!extDays.size) return;
  const all = new Set([...posDates, ...extDays]);
  if (all.size === posDates.length) return;
  posDates = [...all].sort().reverse();
  memo.delete('view');
  render();
}

async function loadExtDay(id, sid, day) {
  const s = extSidState.get(id);
  if (!s) return;
  s.dayCache = s.dayCache || {};
  const key = `${sid}/${day}`;
  if (s.dayCache[key]) return;
  s.dayCache[key] = 'loading';
  try {
    const r = await fetch(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(sid)}/date/${day}`);
    const j = await r.json();
    s.dayCache[key] = r.ok && j.data ? j.data.rows : 'error';
  } catch { s.dayCache[key] = 'error'; }
  render();
}

/** One India day's orders of a shared strategy, across its counters. */
function extDayHtml(s, sid, day, id) {
  const rows = s.dayCache?.[`${sid}/${day}`];
  if (rows === undefined) { loadExtDay(id, sid, day); return '<div class="dim" style="padding:8px">Loading…</div>'; }
  if (rows === 'loading') return '<div class="dim" style="padding:8px">Loading…</div>';
  if (rows === 'error') return '<div class="dim" style="padding:8px">Could not load this day.</div>';
  if (!rows.length) return '<div class="dim" style="padding:8px">No orders on this day.</div>';
  const body = rows.map((p) => {
    const sell = /^s/i.test(p.side || '');
    const qty = Math.abs(Number(p.quantity) || 0);
    return `<tr><td>${esc(p.instrument)}</td><td>${esc(p.condition)}</td><td class="${extSideCls(p.side)}">${sell ? 'SELL' : /^b/i.test(p.side || '') ? 'BUY' : esc(p.side || '')}</td><td class="num">${int(sell ? -qty : qty)}</td><td class="num">${esc(String(p.price ?? ''))}</td><td class="num">${p.amount != null ? money(p.amount, 'INR', { decimals: 2 }) : '—'}</td><td>${esc(p.at ? IST_TIME.format(new Date(p.at)) : '—')} IST</td><td>${esc((p.status || []).join(', ') || '—')}</td><td class="num">${p.counter}</td></tr>`;
  }).join('');
  return `<div class="ext-orders-box"><div class="table-wrap"><table class="ext-orders"><thead><tr><th>Instrument</th><th>Condition</th><th>Side</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th><th>Time</th><th>Status</th><th class="num">Counter</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
}

/** Reads every account's shared strategies once, so the Shared switch and the counts know them. */
let extSidsAsked = false;
function ensureExtSids() {
  if (extSidsAsked || state?.hosted || !state?.accounts?.length) return;
  extSidsAsked = true;
  Promise.all(state.accounts.map((a) => {
    if (extSidState.has(a.id)) return null;
    extSidState.set(a.id, { addOpen: false, cookieOpen: false, loadedAt: Date.now() });
    return loadExtSids(a.id, true);
  })).then(() => { render(); loadExtDates(); });
}

function extSidTableRowsHtml(a) {
  const s = extSidState.get(a.id);
  const sids = extSidsOf(a);
  if (!s || !sids.length) return '';
  const dash = '<span class="dim">—</span>';
  return sids.map((x) => {
    const displayName = x.name || `SID ${x.sid}`;
    const fetchBtn = `<button class="btn small ghost" type="button" data-action="ext-sid-fetch" data-account="${esc(a.id)}" data-sid="${esc(x.sid)}" title="Re-fetch" ${x.fetching ? 'disabled' : ''} style="padding:1px 6px;font-size:11px">${x.fetching ? '…' : '↻'}</button>`;
    const ordersOpen = Boolean(s.ordersOpen?.[x.sid]);
    const caret = `<span class="caret ${ordersOpen ? 'open' : ''}" aria-hidden="true">▸</span> `;
    const removeBtn = `<button class="btn ghost" type="button" data-action="ext-sid-remove" data-account="${esc(a.id)}" data-sid="${esc(x.sid)}" title="Remove SID ${esc(x.sid)}" style="padding:1px 5px;font-size:12px">×</button>`;
    const progress = x.fetching && x.progress ? ` · <span style="color:var(--ink-2)">${esc(x.progress)}</span>` : '';
    const err = x.error ? ` · <span class="neg" title="${esc(x.error)}">Error</span>` : '';
    const counterLine = x.maxCounter != null
      ? `<div class="dim" style="font-size:11px">SID ${esc(x.sid)} · ${x.maxCounter} counter${x.maxCounter !== 1 ? 's' : ''}${progress}${err}</div>`
      : `<div class="dim" style="font-size:11px">SID ${esc(x.sid)}${progress}${err}</div>`;
    const statusCell = x.fetching ? pill('neutral', 'Fetching') : x.error ? pill('warning', 'Error') : x.fetchedAt ? pill('good', 'Fetched') : dash;
    const allPnl = x.totalPnl != null ? money(x.totalPnl, 'INR', { sign: true }) : dash;
    const allTone = tone(x.totalPnl);
    return `<tr class="dep-row ext-sid-dep" data-action="ext-sid-orders" data-account="${esc(a.id)}" data-sid="${esc(x.sid)}" tabindex="0" role="button" aria-expanded="${ordersOpen}" title="Show the saved orders">
        <td class="d-caret">${removeBtn}</td>
        <td class="d-name">${caret}${esc(displayName)}<span class="badge">Shared</span>${fetchBtn}${counterLine}</td>
        <td class="d-status">${statusCell}</td>
        <td class="num d-legs">${x.maxCounter != null ? int(x.maxCounter) : dash}</td>
        <td class="num amt d-pnl">${dash}</td>
        <td class="num amt d-mpnl">${dash}</td>
        <td class="num amt d-all ${allTone}">${allPnl}</td>
        <td class="num amt d-cap">${dash}</td>
        <td class="num d-roi">${dash}</td>
        <td class="num d-mroi">${dash}</td>
        <td class="num d-aroi">${dash}</td>
      </tr>${ordersOpen ? `<tr class="ext-orders-row"><td></td><td colspan="10">${extOrdersHtml(a, x, s)}</td></tr>` : ''}`;
  }).join('');
}

/** Cookie management + add-SID UI (the data rows are now in the deployments table). */
function externalSidsHtml(a) {
  if (state?.hosted) return '';
  const s = extSidState.get(a.id);
  if (!s || (Date.now() - (s.loadedAt || 0) > 60_000 && !s.sids?.some((x) => x.fetching))) {
    extSidState.set(a.id, { addOpen: false, cookieOpen: false, ...s, loadedAt: Date.now() });
    loadExtSids(a.id);
    if (!s) return '';
  }
  const { hasCookie, addOpen, cookieOpen } = s;

  const cookieStatus = hasCookie
    ? `<span class="dim" style="font-size:11px">Cookie saved</span>`
    : `<span class="dim" style="font-size:11px;color:var(--warning)">No cookie — paste to enable Fetch</span>`;
  const cookieToggle = `<button class="btn small ghost" type="button" data-action="ext-sid-cookie-toggle" data-account="${esc(a.id)}">${hasCookie ? 'Update cookie' : 'Paste cookie'}</button>`;
  const cookieForm = cookieOpen
    ? `<form class="ext-sid-cookie-form" data-action="ext-sid-cookie-save" data-account="${esc(a.id)}">
        <div class="ext-sid-cookie-hint">DevTools → Network → any tradetron.tech request → Headers → Cookie. Paste the full string:</div>
        <textarea class="ext-sid-cookie-input" name="cookie" rows="3" placeholder="theme=eyJ...; tradetron_session=eyJ..." required></textarea>
        <div style="display:flex;gap:6px;margin-top:4px">
          <button class="btn small" type="submit">Save</button>
          <button class="btn small ghost" type="button" data-action="ext-sid-cookie-cancel" data-account="${esc(a.id)}">Cancel</button>
        </div>
      </form>`
    : '';
  const addForm = addOpen
    ? `<form class="ext-sid-add-form" data-action="ext-sid-submit" data-account="${esc(a.id)}">
        <input type="number" class="ext-sid-input" placeholder="SID number" min="1" step="1" required>
        <button class="btn small" type="submit">Add</button>
        <button class="btn small ghost" type="button" data-action="ext-sid-cancel" data-account="${esc(a.id)}">Cancel</button>
      </form>`
    : `<button class="btn small ghost" type="button" data-action="ext-sid-open-add" data-account="${esc(a.id)}">+ Add shared SID</button>`;

  return `<div class="ext-sids-section">
    <div class="ext-sids-head"><span class="ext-sids-title">Shared strategies</span>${cookieStatus}${cookieToggle}${addForm}</div>
    ${cookieForm}
  </div>`;
}
let lastModel = null;
/* All positions of an earlier day: what this computer saved that day (Tradetron no longer lists closed positions of a past day). */
let viewBeforeReports = 'accounts';
let posDate = null; // the picked day, or null for live
let posDates = []; // the days with something saved, newest first
let posHist = null; // { date, accounts } as loaded for posDate
let posHistState = 'idle'; // idle | loading | error
let posModel = null; // the model the All positions view shows now
let posDatesAt = 0; // when posDates was last asked for

const MARKETS = {
  IN: { label: 'India', currency: 'INR', timeZone: 'Asia/Kolkata' },
  US: { label: 'US', currency: 'USD', timeZone: 'America/New_York' },
};

/** Which market a deployment belongs to: by its currency, else the account's "market" tag. */
function depMarket(d, a) {
  if (d.currency === 'INR') return 'IN';
  if (d.currency === 'USD') return 'US';
  return a?.market || null;
}

function currentMarket() {
  return ui.marketMode === 'auto' ? autoMarket : ui.marketMode;
}

/** Today (YYYY-MM-DD) by the shown market's clock: the day its live positions are saved under. */
function posToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: MARKETS[currentMarket()].timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const isWeekend = (date) => [0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay());

/** Does this account belong on the given market's page? Accounts with nothing to go by show on both. */
function accountInMarket(a, mk) {
  const markets = new Set(a.deployments.map((d) => depMarket(d, a)).filter(Boolean));
  if (a.market) markets.add(a.market);
  return markets.size === 0 || markets.has(mk);
}

/** Are paper deployments counted right now? */
function includePaper() {
  if (ui.typeMode !== 'all') return false; // paper is neither Live Auto nor Live Offline
  if (ui.paperMode === 'on') return true;
  if (ui.paperMode === 'off') return false;
  return autoPaper;
}

const TYPES = { auto: 'Live Auto', offline: 'Live Offline', shared: 'Shared' };

/** 'auto' or 'offline' for a live deployment, from its Tradetron type ("LIVE AUTO"); 'paper'; null for another type. */
function depKind(d) {
  if (d.isPaper || /paper/i.test(d.type || '')) return 'paper';
  if (/offline/i.test(d.type || '')) return 'offline';
  return /auto/i.test(d.type || '') ? 'auto' : null;
}
/** Does the type switch in the header keep this deployment? */
const typeShown = (d) => ui.typeMode === 'all' || depKind(d) === ui.typeMode;

let serverDown = false;
const memo = new Map();

/* ------------------------------------------------------------------ formatting */

const fmtCache = new Map();
function nf(key, make) {
  if (!fmtCache.has(key)) fmtCache.set(key, make());
  return fmtCache.get(key);
}
const localeFor = (cur) => (cur === 'INR' ? 'en-IN' : 'en-US');

function money(v, cur = 'INR', { sign = false, decimals = 0 } = {}) {
  if (v == null || !Number.isFinite(v)) return '—';
  const f = nf(`m|${cur}|${decimals}`, () =>
    new Intl.NumberFormat(localeFor(cur), { style: 'currency', currency: cur, minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
  );
  const s = f.format(Math.abs(v));
  if (Math.abs(v) < 0.5 / 10 ** decimals) return s;
  return (v < 0 ? '−' : sign ? '+' : '') + s;
}

function moneyCompact(v, cur = 'INR', { sign = false } = {}) {
  if (v == null || !Number.isFinite(v)) return '—';
  const f = nf(`mc|${cur}`, () =>
    new Intl.NumberFormat(localeFor(cur), { style: 'currency', currency: cur, notation: 'compact', maximumFractionDigits: 1 }),
  );
  const s = f.format(Math.abs(v));
  if (v === 0) return s;
  return (v < 0 ? '−' : sign ? '+' : '') + s;
}

function price(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return nf('p', () => new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })).format(v);
}

function int(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  return nf('i', () => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })).format(v);
}

function pct(v, { sign = true } = {}) {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = Math.abs(v * 100).toFixed(Math.abs(v) < 0.1 ? 2 : 1) + '%';
  if (Math.abs(v) < 0.00005) return s;
  return (v < 0 ? '−' : sign ? '+' : '') + s;
}

const tone = (v) => (v == null || !Number.isFinite(v) || Math.abs(v) < 0.005 ? '' : v > 0 ? 'pos' : 'neg');

function clock(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Tradetron instrument codes such as OPTIDX_SPX_10DEC2026_CE_7250 or FUTSTK_RELIANCE_29DEC2026, made readable. */
function prettySymbol(sym) {
  const s = String(sym ?? '');
  let m = /^OPT(?:IDX|STK|CUR|COM|FUT)?_([^_]+)_(\d{1,2}[A-Z]{3}\d{2,4})_(CE|PE|C|P|CALL|PUT)_([\d.]+)$/i.exec(s);
  if (m) return `${m[1]} ${m[2]} ${m[4]} ${m[3].toUpperCase()}`;
  m = /^FUT(?:IDX|STK|CUR|COM)?_([^_]+)_(\d{1,2}[A-Z]{3}\d{2,4})$/i.exec(s);
  if (m) return `${m[1]} ${m[2]} FUT`;
  return s;
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/* ------------------------------------------------------------------ model */

const isRunning = (d) => /^(active|live)/i.test(d.status || '');

function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (/error|block|fail|reject/.test(s)) return 'critical';
  if (/pause|pending|wait/.test(s)) return 'warning';
  if (/^(active|live)/.test(s)) return 'good';
  return 'neutral';
}

const SYM = { good: '●', warning: '▲', critical: '✕', neutral: '○' };
const pill = (toneName, label) => `<span class="pill ${toneName}"><span class="sym" aria-hidden="true">${SYM[toneName]}</span>${esc(label)}</span>`;

const ACCOUNT_STATUS = {
  ok: ['good', 'API OK'], // the API key works; "Account connected" is the sign-in (connectHtml)
  loading: ['neutral', 'Connecting…'],
  error: ['critical', 'Error'],
  rate_limited: ['warning', 'Rate limited'],
  budget: ['warning', 'Daily limit reached'],
};

function sumBy(list, field) {
  const out = {};
  for (const d of list) {
    const v = d[field];
    if (v == null) continue;
    out[d.currency] = (out[d.currency] || 0) + v;
  }
  return out;
}

function sumOpen(list) {
  let any = false;
  let n = 0;
  for (const d of list) {
    if (d.openPositions == null) continue;
    any = true;
    n += d.openPositions;
  }
  return any ? n : null;
}

/* ---------- the month so far */

let monthName = new Date().toLocaleString('en', { month: 'short' });
const monthNameOf = (key) => new Date(`${key}-01T12:00:00Z`).toLocaleString('en', { month: 'short', timeZone: 'UTC' });
/** "2026-12-10" as "Dec 10" */
const dayName = (date) => `${monthNameOf(date.slice(0, 7))} ${Number(date.slice(8, 10))}`;
const ratio = (pnl, capital) => (pnl != null && capital ? pnl / capital : null);
/** The month's P&L ÷ capital of an account in one currency, null while no day is saved. */
const monthRoi = (a, cur) => ratio(a.monthPnl[cur], a.capital[cur]);

function monthNote(a, cur) {
  if (a.monthPnl[cur] == null) return `No ${monthName} day is saved yet. The month is added up from the days this dashboard has seen.`;
  const since = a.monthSince ? ` since ${dayName(a.monthSince)}` : '';
  return `${monthName} P&L ${money(a.monthPnl[cur], cur, { sign: true })} on capital ${money(a.capital[cur], cur)}. Added up from ${a.monthDays} trading day${a.monthDays === 1 ? '' : 's'} saved${since}; a day the dashboard did not see is missing.`;
}

function buildModel(s) {
  const mk = currentMarket();
  const accounts = s.accounts.filter((a) => accountInMarket(a, mk)).map((a) => {
    const inMarket = a.deployments.filter((d) => (depMarket(d, a) || mk) === mk);
    const deps = inMarket
      .filter(typeShown)
      .map((d) => ({ ...d, accountId: a.id, accountName: a.name, key: `${a.id}:${d.id}`, monthPnl: d.month ? d.month.pnl : null }));
    const inc = deps.filter((d) => includePaper() || !d.isPaper);
    const withMonth = inc.filter((d) => d.month);
    return {
      ...a,
      deps,
      inc,
      pnl: sumBy(inc, 'pnl'),
      monthPnl: sumBy(inc, 'monthPnl'),
      monthDays: Math.max(0, ...withMonth.map((d) => d.month.days)),
      monthSince: withMonth.map((d) => d.month.since).sort()[0] || null,
      allPnl: sumBy(inc, 'allPnl'),
      capital: sumBy(inc, 'capital'),
      open: sumOpen(inc),
      running: inc.filter(isRunning).length,
      paperCount: deps.filter((d) => d.isPaper).length,
      otherTypes: inMarket.length - deps.length,
    };
  });
  // with Live Auto or Live Offline picked, an account that has only the other kind is left out
  // (one with no strategies at all stays: it may be one that needs attention)
  if (ui.typeMode === 'shared') accounts.splice(0, accounts.length, ...accounts.filter((a) => extSidsOf(a).length));
  else if (ui.typeMode !== 'all') accounts.splice(0, accounts.length, ...accounts.filter((a) => a.deps.length || !a.otherTypes));
  const inc = accounts.flatMap((a) => a.inc);
  const primary = MARKETS[mk].currency;
  const monthOf = inc.find((d) => d.month);
  if (monthOf) monthName = monthNameOf(monthOf.month.key);
  return {
    market: mk,
    accounts,
    inc,
    primary,
    pnl: sumBy(inc, 'pnl'),
    monthPnl: sumBy(inc, 'monthPnl'),
    allPnl: sumBy(inc, 'allPnl'),
    capital: sumBy(inc, 'capital'),
    open: sumOpen(inc),
    running: inc.filter(isRunning).length,
    paperHidden: includePaper() ? 0 : accounts.reduce((n, a) => n + a.paperCount, 0),
    connected: accounts.filter((a) => a.status === 'ok').length,
    problems: accounts.filter((a) => a.status !== 'ok' && a.status !== 'loading'),
  };
}

/* ------------------------------------------------------------------ data */

async function getJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  // signed out (here or in another tab), or the sign-in ran out: show the sign-in form
  if (res.status === 401 && PAGE_USER) location.reload();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** POST JSON and return the answer's data; throws with the server's message. */
async function postJSON(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401 && PAGE_USER) location.reload();
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.error?.message || answer.error || answer.message || `HTTP ${res.status}`);
  return answer.data;
}

async function signOut() {
  try {
    await fetch('api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } finally {
    location.reload();
  }
}

let pollTimer;
function pollIn(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, ms);
}

// The page asking is what refreshes the accounts, so a page nobody uses stops asking after
// idlePauseMinutes (accounts.json), and goes on as soon as it is used again.
let lastUsed = Date.now();
let paused = false;
const idleMinutes = () => state?.settings?.idlePauseMinutes || 0;

// Pause in the header: no refreshing at all until Resume. Not remembered: a reload goes on.
let held = false;
let liveUntil = 0; // "Refresh now" while paused: show what it brings for a little while
const stopped = () => held || paused;

function setHeld(on) {
  held = on;
  liveUntil = 0;
  paused = false;
  lastUsed = Date.now();
  if (held) {
    clearTimeout(pollTimer);
    render();
    updateClock();
  } else poll();
}

function setTypeMode(mode) {
  ui.typeMode = mode;
  persistUi();
  memo.clear();
  render();
}

function renderPauseButton() {
  const button = $('#btnPause');
  button.classList.toggle('held', held);
  button.classList.toggle('primary', held);
  button.querySelector('.label').textContent = held ? 'Resume' : 'Pause';
  button.title = held ? 'Refresh automatically again' : 'Stop refreshing until you click Resume';
}

function pageUsed() {
  lastUsed = Date.now();
  if (!paused) return;
  paused = false;
  render();
  poll();
}

let pointerAt = '';
function watchUse() {
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, pageUsed, { capture: true, passive: true });
  addEventListener(
    'pointermove',
    (ev) => {
      // a redraw under a pointer that stays put can count as a move in some browsers
      const at = `${ev.screenX},${ev.screenY}`;
      if (at !== pointerAt) pageUsed();
      pointerAt = at;
    },
    { capture: true, passive: true },
  );
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pageUsed(); // back to this tab, or the phone unlocked
  });
}

/** The stars live on the server, so every page (and /u/favorites/) sees the same ones. The first time, stars kept in this browser are sent up. */
let favSynced = false;
async function syncFavorites() {
  try {
    const f = await getJSON('api/favorites');
    if (!favSynced) {
      favSynced = true;
      const local = [...ui.favAccounts].filter((id) => !f.accounts.includes(id)).map((id) => ({ kind: 'account', id }))
        .concat([...ui.favDeps].filter((k) => !f.deps.includes(k)).map((id) => ({ kind: 'dep', id })));
      for (const x of local) await fetch('api/favorites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...x, on: true }) }).catch(() => {});
      if (local.length) return syncFavorites();
    }
    ui.favAccounts = new Set(f.accounts);
    ui.favDeps = new Set(f.deps);
    persistUi();
  } catch {
    // keep what is shown
  }
}

async function poll() {
  clearTimeout(pollTimer);
  if (held && Date.now() >= liveUntil) {
    render();
    updateClock();
    return;
  }
  if (!held && idleMinutes() && Date.now() - lastUsed >= idleMinutes() * 60_000) {
    paused = true;
    render();
    updateClock();
    return;
  }
  try {
    state = await getJSON('api/state');
    serverDown = false;
  } catch {
    serverDown = true;
  }
  await syncFavorites();
  render();
  pollIn(POLL_MS);
}

/**
 * After "Refresh accounts": the button counts the accounts whose list of strategies has been read again since the click,
 * and says so when some could not be read (their tile shows the reason), instead of leaving a stale tile unexplained.
 */
let refreshWatch = null;
function watchRefresh(button) {
  const since = Date.now() - 1000;
  const label = button.dataset.label ?? button.textContent;
  button.dataset.label = label;
  const w = (refreshWatch = { since, button, label, until: Date.now() + 15 * 60_000 });
  const tick = () => {
    if (refreshWatch !== w) return;
    const accts = state.accounts.filter((a) => a.status !== 'no_key');
    const done = accts.filter((a) => a.listAt && Date.parse(a.listAt) >= since).length;
    const failed = accts.filter((a) => !(a.listAt && Date.parse(a.listAt) >= since) && ['error', 'rate_limited', 'budget'].includes(a.status)).length;
    if (done + failed >= accts.length || Date.now() > w.until) {
      button.disabled = false;
      button.textContent = label;
      button.title = failed ? `${failed} account${failed === 1 ? '' : 's'} could not be read: see the tile for the reason. A rate limit is tried again by itself.` : button.title;
      refreshWatch = null;
      return;
    }
    button.disabled = true;
    button.textContent = `Refreshing ${done}/${accts.length}`;
    setTimeout(tick, 1500);
  };
  tick();
}

let publishing = false;
async function publishNow() {
  const button = $('#btnPublish');
  publishing = true;
  button.disabled = true;
  button.textContent = 'Publishing…';
  try {
    const r = await postJSON('api/publish', {});
    alert(r.sent ? `Published: ${r.sent} changed file${r.sent === 1 ? '' : 's'} sent to Supabase.` : 'Nothing new to publish: Supabase is up to date.');
  } catch (err) {
    alert(err.message);
  } finally {
    publishing = false;
    button.disabled = false;
    button.textContent = 'Publish';
    pollIn(500);
  }
}

async function requestRefresh(body, button) {
  if (button) {
    button.disabled = true;
    button.dataset.label ??= button.textContent;
    button.textContent = 'Requested';
    if (!body.accountId) watchRefresh(button);
    else
      setTimeout(() => {
        button.disabled = false;
        button.textContent = button.dataset.label;
      }, 2500);
  }
  try {
    await fetch('api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (held) liveUntil = Date.now() + 30_000; // positions keep coming in after the list
    pollIn(1500);
  } catch {
    serverDown = true;
    render();
  }
}

/**
 * Refreshes one account (no depId: its strategies and positions) or one of its strategies (its positions only), through the
 * per-account endpoints, then fetches only that account's state and puts it in place: nothing else is read.
 */
async function refreshAccount(accountId, depId, button) {
  if (button) {
    button.disabled = true;
    button.dataset.label ??= button.textContent;
    button.textContent = 'Requested';
    setTimeout(() => {
      button.disabled = false;
      button.textContent = button.dataset.label;
    }, 2500);
  }
  const root = `api/accounts/${encodeURIComponent(accountId)}`;
  try {
    await fetch(`${root}/${depId ? `deployments/${encodeURIComponent(depId)}/` : ''}refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (held) liveUntil = Date.now() + 30_000;
    // the list answers first, then the positions: look twice
    for (const wait of [1500, 4000]) {
      await new Promise((r) => setTimeout(r, wait));
      const fresh = await getJSON(`${root}/state`);
      if (!state || !fresh.accounts?.[0]) break;
      state = { ...state, generatedAt: fresh.generatedAt, live: fresh.live || state.live, accounts: state.accounts.map((a) => (a.id === accountId ? fresh.accounts[0] : a)) };
      render();
    }
  } catch {
    pollIn(1500); // the usual polling picks it up
  }
}

async function loadPosDates() {
  try {
    posDates = (await getJSON('api/positions/dates')).dates || [];
  } catch {
    posDates = [];
  }
  if (extDays.size) posDates = [...new Set([...posDates, ...extDays])].sort().reverse();
  memo.delete('view');
  render();
}

async function setPosDate(date) {
  posDate = date && date !== posToday() ? date : null; // today is the live view
  posHist = null;
  posHistState = posDate ? 'loading' : 'idle';
  memo.delete('view');
  render();
  if (!posDate) return;
  try {
    const data = await getJSON(`api/positions?date=${encodeURIComponent(posDate)}`);
    if (posDate !== data.date) return; // another day was picked meanwhile
    posHist = data;
    posHistState = 'idle';
  } catch {
    posHistState = 'error';
  }
  memo.delete('view');
  render();
}

/** The earlier days with something saved that the arrows visit: Saturdays and Sundays are skipped. Oldest first. */
function posWeekdays() {
  const today = posToday();
  return posDates.filter((d) => d < today && !isWeekend(d)).sort();
}

/** The saved weekday before (step < 0) or after (step > 0) the one shown; after the last one comes today, the live view. */
function stepPosDate(step) {
  const shown = posDate || posToday();
  const days = posWeekdays();
  if (step < 0) {
    const before = days.filter((d) => d < shown).at(-1);
    if (before) setPosDate(before);
  } else if (posDate) {
    setPosDate(days.find((d) => d > shown) || null);
  }
}

/* ------------------------------------------------------------------ render */

function renderIf(key, signature, fn) {
  if (memo.get(key) === signature) return;
  memo.set(key, signature);
  fn();
}

function render() {
  document.body.classList.toggle('privacy', ui.privacy);
  renderPauseButton();
  const who = $('#who');
  if (who) {
    who.hidden = !state?.user;
    $('#whoName').textContent = state?.user || '';
  }
  renderBanner();
  const main = $('#main');
  if (!state || state.setupError) {
    main.hidden = true;
    return;
  }
  main.hidden = false;
  const publishButton = $('#btnPublish');
  publishButton.hidden = !state.publish;
  if (state.publish) {
    const busy = state.publish.running || publishing;
    publishButton.disabled = busy;
    publishButton.textContent = busy ? 'Publishing…' : 'Publish';
    publishButton.title = `Copy the saved P&L, positions and orders to Supabase for the website. ${state.publish.at ? `Last published ${stamp(state.publish.at)}.` : 'Not published yet.'}${state.publish.error ? ` Last try failed: ${state.publish.error}` : ''}`;
  }
  // Reports takes the page: the sections and tabs above it are put away, and its button leads back
  main.classList.toggle('reports-only', ui.view === 'reports');
  const reportsButton = $('.tab[data-view="reports"]');
  reportsButton.textContent = ui.view === 'reports' ? '← Dashboard' : 'Reports';
  reportsButton.title = ui.view === 'reports' ? 'Back to the dashboard' : 'Daily, monthly, yearly and per-strategy P&L';
  // Broker Token takes the whole page the same way
  main.classList.toggle('broker-only', ui.view === 'broker');
  const brokerButton = $('.tab[data-view="broker"]');
  brokerButton.textContent = ui.view === 'broker' ? '← Dashboard' : 'Broker Token';
  brokerButton.title = ui.view === 'broker' ? 'Back to the dashboard' : "Make today's broker token for Tradetron";

  // Market switch: counts per market, and the default market until the user picks one.
  const perMarket = { IN: 0, US: 0 };
  for (const a of state.accounts) for (const d of a.deployments) {
    const mk = depMarket(d, a);
    if (mk) perMarket[mk] += 1;
  }
  const tagged = { IN: 0, US: 0 };
  for (const a of state.accounts) if (a.market) tagged[a.market] += 1;
  autoMarket = perMarket.IN > perMarket.US || (perMarket.IN === perMarket.US && tagged.IN > tagged.US) ? 'IN' : 'US';
  document.querySelectorAll('#marketSwitch [data-market]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.market === currentMarket()));
    b.querySelector('.count').textContent = perMarket[b.dataset.market];
    b.title = `${perMarket[b.dataset.market]} ${MARKETS[b.dataset.market].label} deployment${perMarket[b.dataset.market] === 1 ? '' : 's'}`;
  });

  const marketDeps = state.accounts.filter((a) => accountInMarket(a, currentMarket())).flatMap((a) => a.deployments.filter((d) => (depMarket(d, a) || currentMarket()) === currentMarket()));
  autoPaper = marketDeps.length > 0 && marketDeps.every((d) => d.isPaper);
  $('#optPaper').checked = includePaper();
  $('#optPaper').disabled = ui.typeMode !== 'all';
  $('#optPaper').closest('label').title =
    ui.typeMode === 'all' ? 'Add paper-trading deployments to totals and charts' : `Paper deployments are not ${TYPES[ui.typeMode]}: pick All to include them`;
  const kinds = { auto: 0, offline: 0, shared: 0 };
  for (const d of marketDeps) if (depKind(d) in kinds) kinds[depKind(d)] += 1;
  ensureExtSids();
  if (!state?.hosted && currentMarket() === 'IN') for (const a of state.accounts) kinds.shared += (extSidState.get(a.id)?.sids || []).length;
  document.querySelectorAll('#typeSwitch [data-type]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.type === ui.typeMode));
    const count = b.querySelector('.count');
    if (count) count.textContent = kinds[b.dataset.type];
    b.title = b.dataset.type === 'all' ? 'Every strategy' : `${kinds[b.dataset.type]} ${TYPES[b.dataset.type]} deployment${kinds[b.dataset.type] === 1 ? '' : 's'}`;
  });

  const model = buildModel(state);
  lastModel = model;
  const dataSig = JSON.stringify([
    currentMarket(),
    ui.typeMode,
    includePaper(),
    state.accounts.map((a) => [a.id, a.status, a.error, a.warning, a.lastUpdated, a.fromSaved, a.offline, a.deployments]),
    state.live,
  ]);

  renderSections(model);
  renderIf('hero', dataSig, () => renderHero(model));
  // a closed section has no width to draw a chart in, so its chart waits until it is opened
  if (ui.sections.accounts) renderIf('accountsChart', dataSig + innerWidth, () => renderAccountsChart($('#chartAccounts'), model));
  maybeLoadNotifications();
  loadSeenBefore();
  if (ui.view === 'reports') reports.load();
  if (ui.view === 'broker') broker.load();
  const viewSig = ui.view === 'broker'
    ? JSON.stringify([ui.view, broker.stamp(), Boolean(state.hosted)])
    : ui.view === 'reports'
    ? JSON.stringify([ui.view, reports.stamp(), ui.report, currentMarket(), ui.typeMode, includePaper(), ui.search, innerWidth])
    : ui.view === 'notifications'
    ? JSON.stringify([currentMarket(), ui.view, notifStamp, notifLoading, ui.notif, ui.notifFormat, model.accounts.map((a) => [a.id, a.deps.map((d) => d.id)]), state.accounts.map((a) => a.notifications?.error)])
    : ui.view === 'strategies'
      ? JSON.stringify([dataSig, ui.view, ui.search, seenBeforeStamp, ui.stratSort, ui.stratMarket, ui.stratAccount])
      : JSON.stringify([dataSig, ui.view, ui.openOnly, ui.setFilter, ui.favOnly, [...ui.favAccounts], [...ui.favDeps], ui.search, ui.sort, ui.accountSort, [...ui.expanded], [...ui.openAccounts], [...ui.searchOpen], [...ui.searchPosOpen], [...ui.searchStratOpen], [...ui.posOpen], [...ui.posStratOpen], [...ui.legOpen], ui.view === 'positions' ? [posDate, posHistState, posHist?.date, posHist?.generatedAt, posDates.length] : null]);
  renderIf('view', viewSig, () => renderView(model));
  fitAccountMeta();
  updateClock();
}

/**
 * By account: "Updated · API calls · Refresh" shows on the same row as the account name and status,
 * between them and the numbers, only when it fits there; otherwise it is left out, so a tile stays
 * one row. Measured after each render and on resize.
 */
function fitAccountMeta() {
  for (const title of document.querySelectorAll('.account-title')) {
    const name = title.querySelector('.account-name');
    const meta = title.querySelector('.account-meta');
    if (!name || !meta) continue;
    meta.hidden = false;
    const n = name.getBoundingClientRect();
    const m = meta.getBoundingClientRect();
    meta.hidden = !n.height || m.top >= n.bottom - 2;
  }
}

function renderBanner() {
  const el = $('#banner');
  const parts = [];
  if (serverDown) {
    parts.push(`<div class="banner critical"><span class="icon">✕</span><div>Can't reach the dashboard server. Is <code>npm start</code> still running in a terminal?${state ? ' Showing the last data received.' : ''}</div></div>`);
  }
  const offline = (state?.accounts || []).filter((a) => a.offline);
  if (offline.length) {
    const since = offline.map((a) => a.lastUpdated).filter(Boolean).sort()[0];
    parts.push(`<div class="banner warning"><span class="icon">▲</span><div><strong>Can't reach Tradetron right now.</strong> ${offline.length} account${offline.length === 1 ? ' shows' : 's show'} the last copy saved on this computer${since ? ` (${stamp(since)})` : ''}. It tries again by itself and switches to live data as soon as Tradetron answers.</div></div>`);
  }
  if (held) {
    parts.push(`<div class="banner info"><span class="icon">❚❚</span><div><strong>Auto refresh is paused.</strong> Nothing is fetched from Tradetron and the numbers stay as they are. <button type="button" class="linkish" data-action="pause">Resume</button> to go on. <strong>Refresh now</strong> still fetches once.</div></div>`);
  } else if (paused) {
    const min = idleMinutes();
    parts.push(`<div class="banner info"><span class="icon">❚❚</span><div><strong>Auto refresh is paused.</strong> Nobody used this page for ${min} minute${min === 1 ? '' : 's'}, so it stopped asking Tradetron, to stay within its call limit. Move the mouse, press a key or tap to continue.</div></div>`);
  }
  if (state?.demo) {
    parts.push(`<div class="banner info"><span class="icon">i</span><div><strong>Demo data.</strong> These accounts, strategies and prices are made up. Add your Developer API keys to <code>accounts.json</code> and run <code>npm start</code> to see your real accounts.</div></div>`);
  }
  if (state?.configWarnings?.length) {
    parts.push(`<div class="banner warning"><span class="icon">▲</span><div>Check <code>accounts.json</code>:<ul>${state.configWarnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div></div>`);
  }
  if (state?.setupError) parts.push(setupHtml(state.setupError));
  const html = parts.join('');
  if (el.innerHTML !== html) el.innerHTML = html;
}

function setupHtml(message) {
  return `<div class="card setup" style="padding:22px 26px">
    <h2>Connect your Tradetron accounts</h2>
    <p class="muted">${esc(message)}</p>
    <ol>
      <li>In each Tradetron account, open <strong>Creator Hub → Developer API</strong> and create a key. Tick only <code>deployments:read</code> and <code>pnl:read</code>. Copy the <code>ttk_…</code> key when it is shown (it is shown once).</li>
      <li>In this folder, copy <code>accounts.example.json</code> to <code>accounts.json</code> and put one entry per account:
<pre>{
  "accounts": [
    { "name": "Personal", "apiKey": "ttk_..." },
    { "name": "Family",   "apiKeyEnv": "TT_KEY_FAMILY" }
  ]
}</pre></li>
      <li>Restart with <code>npm start</code> and reload this page.</li>
    </ol>
    <p class="muted">Want to look around first? Run <code>npm run demo</code> for made-up data.</p>
  </div>`;
}

function updateClock() {
  const sub = $('#subtitle');
  if (!state) {
    sub.textContent = serverDown ? 'Server not reachable' : 'Connecting…';
    return;
  }
  if (state.setupError) {
    sub.textContent = 'Setup needed';
    return;
  }
  const accounts = lastModel ? lastModel.accounts : state.accounts;
  const updated = accounts.map((a) => a.lastUpdated).filter(Boolean).sort().at(-1);
  const next = accounts.map((a) => a.nextRefreshAt).filter(Boolean).map((t) => Date.parse(t)).sort((a, b) => a - b)[0];
  const bits = [`${accounts.length} account${accounts.length === 1 ? '' : 's'}`];
  bits.push(updated ? `updated ${clock(updated)}` : 'loading…');
  if (stopped()) bits.push('paused');
  else if (next) {
    const secs = Math.max(0, Math.round((next - Date.now()) / 1000));
    bits.push(secs > 0 ? `next refresh in ${secs >= 120 ? Math.round(secs / 60) + ' min' : secs + 's'}` : 'refreshing…');
  }
  const mk = MARKETS[currentMarket()];
  const sessions = (state.settings.sessions || []).filter((s) => s.market === currentMarket());
  const open = sessions.length ? sessions.some((s) => s.open) : state.settings.marketOpen;
  bits.push(open ? `${mk.label} market open` : `${mk.label} market closed`);
  if (!state.settings.marketOpen) bits.push('slower refresh');
  sub.textContent = bits.join(' · ');
}

/* ---------- sections that open and close */

function renderSections(m) {
  for (const section of document.querySelectorAll('[data-section]')) {
    const open = ui.sections[section.dataset.section];
    const button = section.querySelector('.section-head');
    button.setAttribute('aria-expanded', String(open));
    button.querySelector('.caret').classList.toggle('open', open);
    document.getElementById(button.getAttribute('aria-controls')).hidden = !open;
  }
  const scope = `${ui.typeMode !== 'all' ? `${TYPES[ui.typeMode]} only` : includePaper() ? 'live + paper' : 'live deployments'}, ${m.primary}`;
  $('#accountsCaption').textContent = `Reported by Tradetron, ${scope}`;
}

/* ---------- today's P&L at the top */

/** "Index NIFTY 24,512 · BANKNIFTY 52,100" from the broker, when one is set up on this PC. */
function indexLine(cur) {
  const live = state?.live;
  if (!live) return '';
  const items = Object.entries(live.indices?.[cur === 'USD' ? 'USD' : 'INR'] || {});
  const broker = live.status?.[cur === 'USD' ? 'USD' : 'INR'];
  const err = broker?.error ? ` <span class="neg" title="${esc(broker.error)}">· ${esc(broker.broker)} not answering</span>` : '';
  if (!items.length && !err) return '';
  return `<div class="sub" style="margin-top:4px">Live ${items.map(([n, v]) => `${esc(n)} <span class="amt live" style="font-weight:600">${price(v.price)}</span>`).join(' · ')}${err}</div>`;
}

function renderHero(m) {
  const cur = m.primary;
  const total = m.pnl[cur];
  const others = Object.entries(m.pnl).filter(([c]) => c !== cur);
  const scope = ui.typeMode !== 'all'
    ? `${TYPES[ui.typeMode]} deployments`
    : includePaper()
    ? ui.paperMode === 'auto'
      ? 'Paper deployments (no live ones yet)'
      : 'Live and paper deployments'
    : 'Live deployments';
  const hidden = m.paperHidden ? ` · ${m.paperHidden} paper hidden` : '';
  const monthPnl = m.monthPnl[cur];
  const monthRatio = ratio(monthPnl, m.capital[cur]);
  const days = Math.max(0, ...m.accounts.map((a) => a.monthDays));

  $('#hero').innerHTML = `
    <div class="value amt ${tone(total)}">${total == null ? '—' : money(total, cur, { sign: true })}</div>
    <div>
    ${others.length ? `<div class="others amt">${others.map(([c, v]) => `<span class="${tone(v)}">${money(v, c, { sign: true })}</span>`).join(' · ')}</div>` : ''}
    <div class="sub">${scope} across ${m.accounts.length} account${m.accounts.length === 1 ? '' : 's'}${hidden}</div>
    ${m.allPnl[cur] != null ? `<div class="sub" style="margin-top:4px">Overall P&amp;L <span class="amt ${tone(m.allPnl[cur])}" style="font-weight:600">${money(m.allPnl[cur], cur, { sign: true })}</span></div>` : ''}
    ${indexLine(cur)}
    ${monthPnl != null ? `<div class="sub" style="margin-top:4px" title="${esc(`Added up from ${days} trading day${days === 1 ? '' : 's'} this dashboard has saved; a day it did not see is missing.`)}">${monthName} P&amp;L <span class="amt ${tone(monthPnl)}" style="font-weight:600">${money(monthPnl, cur, { sign: true })}</span>${monthRatio != null ? ` · ROI <span class="${tone(monthRatio)}" style="font-weight:600">${pct(monthRatio)}</span>` : ''}</div>` : ''}
    </div>`;
}

/* ---------- charts: shared */

let measureCtx;
function textWidth(s, font = '13px system-ui') {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(s).width;
}

function truncate(s, maxPx, font) {
  if (textWidth(s, font) <= maxPx) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(s.slice(0, mid) + '…', font) <= maxPx) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + '…';
}

function niceTicks(lo, hi, count = 4) {
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const e = raw / mag;
  const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag;
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v / step) * step);
  return ticks;
}

const tip = $('#tooltip');
function showTip(html, ev) {
  tip.innerHTML = html;
  tip.hidden = false;
  const pad = 14;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + pad;
  let y = ev.clientY + pad;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - pad;
  if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - pad;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}
const hideTip = () => {
  tip.hidden = true;
};
const tipRow = (k, v, cls = '') => `<div class="t-row"><span>${esc(k)}</span><span class="${cls}">${v}</span></div>`;

/** Bar with a 4px rounded data end and a square end at the baseline. */
function barPath(xa, xb, y, h) {
  const left = Math.min(xa, xb);
  const right = Math.max(xa, xb);
  const w = right - left;
  if (w < 0.5) return '';
  const r = Math.min(4, w, h / 2);
  if (xb >= xa) {
    return `M${left},${y}H${right - r}Q${right},${y} ${right},${y + r}V${y + h - r}Q${right},${y + h} ${right - r},${y + h}H${left}Z`;
  }
  return `M${right},${y}H${left + r}Q${left},${y} ${left},${y + r}V${y + h - r}Q${left},${y + h} ${left + r},${y + h}H${right}Z`;
}

/* ---------- chart: P&L by account */

function renderAccountsChart(el, m) {
  hideTip();
  const cur = m.primary;
  const rows = m.accounts.map((a) => ({
    a,
    pnl: a.pnl[cur] ?? null,
    capital: a.capital[cur] ?? null,
  }));
  const vals = rows.map((r) => r.pnl).filter((v) => v != null);
  if (!vals.length) {
    el.innerHTML = `<div class="empty">No P&amp;L reported yet.</div>`;
    return;
  }

  // Many accounts: two columns side by side on a wide screen (one scale for both), one column on a phone
  const count = rows.length;
  const cols = count > 10 && el.clientWidth >= 900 ? 2 : 1;
  const gap = 32;
  const W = cols === 2 ? Math.floor((el.clientWidth - 40 - gap) / 2) : Math.max(300, el.clientWidth - 40);
  const perCol = Math.ceil(count / cols);
  const rowH = perCol > 15 ? 22 : perCol > 10 ? 28 : 36;
  const barH = perCol > 15 ? 13 : perCol > 10 ? 17 : 20;
  const nameFontSize = perCol > 15 ? '11px' : perCol > 10 ? '12px' : '13px';
  const top = 4;
  const axisH = 22;
  const H = top + perCol * rowH + axisH;
  const longestName = Math.max(...rows.map((r) => textWidth(r.a.name, `${nameFontSize} system-ui`)));
  const labelW = Math.min(longestName + 4, 200, Math.round(W * 0.42));

  let lo = Math.min(0, ...vals);
  let hi = Math.max(0, ...vals);
  const longest = Math.max(...vals.map((v) => textWidth(money(v, cur, { sign: true }), '12px system-ui')));
  const padNeg = lo < 0 ? longest + 10 : 0;
  const padPos = hi > 0 ? longest + 10 : 0;
  const x0 = labelW + 12 + padNeg;
  const x1 = W - padPos;
  // about one tick label per 64px of plot, so labels never touch
  const ticks = niceTicks(lo, hi, Math.max(1, Math.min(5, Math.floor((x1 - x0) / 64))));
  lo = Math.min(lo, ticks[0]);
  hi = Math.max(hi, ticks[ticks.length - 1]);
  const sx = (v) => x0 + ((v - lo) / (hi - lo || 1)) * (x1 - x0);
  const zx = Math.round(sx(0)) + 0.5;

  const grid = ticks
    .map((t) => {
      const x = Math.round(sx(t)) + 0.5;
      return `<line class="gridline" x1="${x}" x2="${x}" y1="${top}" y2="${H - axisH}"/>
        <text class="amt" x="${x}" y="${H - 6}" text-anchor="middle">${esc(moneyCompact(t, cur))}</text>`;
    })
    .join('');

  const part = (start) => {
    const bars = rows
      .slice(start, start + perCol)
      .map((r, j) => {
        const i = start + j;
        const y = top + j * rowH;
        const by = y + (rowH - barH) / 2;
        const name = truncate(r.a.name, labelW, `${nameFontSize} system-ui`);
        let mark = '';
        let label = '';
        if (r.pnl == null) {
          const right = hi > 0;
          label = `<text x="${right ? zx + 6 : zx - 6}" y="${y + rowH / 2 + 4}" text-anchor="${right ? 'start' : 'end'}">no data</text>`;
        } else {
          const xe = sx(r.pnl);
          mark = `<path class="${r.pnl >= 0 ? 'bar-pos' : 'bar-neg'}" d="${barPath(zx, xe, by, barH)}"/>`;
          const lx = r.pnl >= 0 ? xe + 6 : xe - 6;
          label = `<text class="ink amt" x="${lx}" y="${y + rowH / 2 + 4}" text-anchor="${r.pnl >= 0 ? 'start' : 'end'}">${esc(money(r.pnl, cur, { sign: true }))}</text>`;
        }
        return `<g>
        <rect class="hover-bg" data-i="${i}" x="0" y="${y}" width="${W}" height="${rowH}" rx="6" fill="transparent"/>
        <text class="name" x="0" y="${y + rowH / 2 + 4.5}" style="font-size:${nameFontSize}">${esc(name)}</text>
        ${mark}${label}
      </g>`;
      })
      .join('');
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Bar chart of P&L by account">
    ${grid}
    <line class="zero" x1="${zx}" x2="${zx}" y1="${top}" y2="${H - axisH}"/>
    ${bars}
  </svg>`;
  };
  el.innerHTML = cols === 2 ? `<div class="chart-cols">${part(0)}${part(perCol)}</div>` : part(0).replace(`width="${W}" `, '');

  el.querySelectorAll('.hover-bg').forEach((rect) => {
    const r = rows[Number(rect.dataset.i)];
    const html = () => {
      const roi = r.pnl != null && r.capital ? r.pnl / r.capital : null;
      return `<div class="t-title">${esc(r.a.name)}</div>
        ${tipRow("Today's P&L", `<span class="amt">${money(r.pnl, cur, { sign: true })}</span>`, tone(r.pnl))}
        ${r.a.allPnl[cur] != null ? tipRow('Overall P&L', `<span class="amt">${money(r.a.allPnl[cur], cur, { sign: true })}</span>`, tone(r.a.allPnl[cur])) : ''}
        ${tipRow('Capital', `<span class="amt">${money(r.capital, cur)}</span>`)}
        ${tipRow('Return on capital', pct(roi), tone(roi))}
        ${tipRow('Deployments', `${r.a.running} running / ${r.a.inc.length}`)}`;
    };
    rect.addEventListener('mousemove', (ev) => {
      rect.setAttribute('fill', 'var(--surface-2)');
      showTip(html(), ev);
    });
    rect.addEventListener('mouseleave', () => {
      rect.setAttribute('fill', 'transparent');
      hideTip();
    });
  });
}

/* ---------- positions views */

function legMatches(leg, q) {
  return !q || String(leg.symbol).toLowerCase().includes(q) || prettySymbol(leg.symbol).toLowerCase().includes(q);
}

function filterDeployment(d, q) {
  const legs = d.positions?.legs || [];
  const nameHit = !q || [d.name, d.type, d.status, d.accountName].some((s) => String(s || '').toLowerCase().includes(q));
  const legHits = q ? legs.filter((l) => legMatches(l, q)) : legs;
  if (!nameHit && !legHits.length) return null;
  if (ui.openOnly && d.openPositions === 0) return null;
  let shown = nameHit ? legs : legHits;
  if (ui.openOnly) shown = shown.filter((l) => l.status !== 'closed');
  return { d, legs: shown, autoOpen: !nameHit && legHits.length > 0 };
}

/** The note above an earlier day's positions. */
function posHistoryBanner(saved) {
  const day = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const back = '<button type="button" class="linkish" data-action="pos-live">Back to live</button>';
  if (posHistState === 'loading') return `<div class="banner info"><span class="icon">i</span><div>Loading the positions saved on ${esc(day(posDate))}…</div></div>`;
  if (posHistState === 'error') return `<div class="banner warning"><span class="icon">▲</span><div>Could not load the positions saved on ${esc(day(posDate))}. ${back}</div></div>`;
  if (!saved?.accounts.length) {
    const near = posDates.filter((d) => d !== posDate).slice(0, 3).map(day).join(', ');
    return `<div class="banner info"><span class="icon">i</span><div>No positions were saved on <strong>${esc(day(posDate))}</strong>.${near ? ` Days that have some: ${esc(near)}… (use the arrows).` : ''} ${back}</div></div>`;
  }
  return `<div class="banner info"><span class="icon">i</span><div>Showing the positions saved on <strong>${esc(day(posDate))}</strong>: the last values this dashboard read that day, closed positions included, and for a connected account also the positions in Tradetron's own order records. ${back}</div></div>`;
}

/** Keeps the date picker's value, limits and buttons in step with what is shown. */
function syncPosDate() {
  const input = $('#posDate');
  const today = posToday();
  const days = posDates.filter((d) => d < today).sort();
  if (document.activeElement !== input) input.value = posDate || today;
  input.min = days[0] || today;
  input.max = today;
  $('#posLive').hidden = !posDate;
  $('#posPrev').disabled = !posWeekdays().some((d) => d < (posDate || today));
  $('#posNext').disabled = !posDate;
  input.title = days.length ? `Pick a day to see the positions saved then, also closed ones. Saved: ${days[0]} to ${days.at(-1)}` : 'No earlier day is saved yet';
}

function renderView(m) {
  document.querySelectorAll('.tab[data-view]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.view === ui.view)));
  const el = $('#view');
  // All positions of an earlier day: the model of what was saved then; the rest of the page stays live
  const history = ui.view === 'positions' && posDate;
  const saved = history && posHist?.date === posDate ? posHist : null;
  posModel = saved ? buildModel({ ...state, accounts: saved.accounts }) : m;
  const empty = history || ui.view === 'broker' ? '' : emptyMarketHtml(m);
  const focused = document.activeElement?.id === 'notifFilename' ? document.activeElement.selectionStart : null;
  const html =
    ui.view === 'positions' ? history && !saved ? '' : positionsViewHtml(posModel)
    : ui.view === 'notifications' ? notificationsViewHtml(m)
    : ui.view === 'strategies' ? strategiesViewHtml()
    : ui.view === 'reports' ? reports.html()
    : ui.view === 'broker' ? broker.html()
    : accountsViewHtml(m);
  // the strategies table covers both markets, so the "no deployments in this market" note doesn't apply
  el.innerHTML = (ui.view === 'strategies' ? '' : empty || '') + (history ? posHistoryBanner(saved) : '') + html;
  if (ui.view === 'reports') reports.draw();
  $('#posDateWrap').hidden = ui.view !== 'positions';
  if (ui.view === 'positions') {
    syncPosDate();
    if (Date.now() - posDatesAt > 120_000) {
      posDatesAt = Date.now();
      loadPosDates();
    }
  }
  $('#optOpenOnlyWrap').hidden = ui.view === 'notifications' || ui.view === 'strategies' || ui.view === 'reports';
  const grouped = ui.view === 'accounts' || ui.view === 'positions';
  const ids = ui.view === 'positions' ? shownPosAccounts : shownAccounts;
  const isOpen = ui.view === 'positions' ? (id) => posSets().accounts.has(id) : accountOpen;
  $('#foldBtns').hidden = !grouped || !ids.length;
  // each button is off when there is nothing for it to do
  // in All positions the strategies fold too, so both count
  const stratsOpen = ui.view !== 'positions' || shownPosStrats.every((k) => posSets().strats.has(k));
  $('#btnExpandAll').disabled = ids.length > 0 && ids.every(isOpen) && stratsOpen;
  $('#btnCollapseAll').disabled = ids.length > 0 && !ids.some(isOpen) && !(ui.view === 'positions' && shownPosStrats.some((k) => posSets().strats.has(k)));
  $('#btnCsv').hidden = ui.view !== 'positions' || !shownPosAccounts.length;
  $('#sortWrap').hidden = !grouped;
  const favBtn = $('#favOnlyBtn');
  favBtn.hidden = (ui.view !== 'accounts' && ui.view !== 'positions') || PAGE_USER === 'favorites';
  favBtn.setAttribute('aria-pressed', String(ui.favOnly));
  favBtn.textContent = `${ui.favOnly ? '★' : '☆'} Favorites${ui.favAccounts.size + ui.favDeps.size ? ` (${ui.favAccounts.size + ui.favDeps.size})` : ''}`;
  const setSel = $('#setFilter');
  const sets = setOptions();
  setSel.hidden = ui.view !== 'accounts' || sets.length < 2;
  const setHtml = `<option value="">All sets</option>${sets.map((s) => `<option value="${esc(s)}">Set ${esc(s)}</option>`).join('')}`;
  if (setSel.dataset.opts !== setHtml) { setSel.innerHTML = setHtml; setSel.dataset.opts = setHtml; }
  setSel.value = sets.includes(ui.setFilter) ? ui.setFilter : '';
  document.querySelectorAll('#sortWrap .sort-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sort === ui.accountSort);
    if (btn.dataset.sort === 'roi' && btn.textContent !== `${monthName} ROI`) btn.textContent = `${monthName} ROI`;
  });
  $('#search').placeholder =
    ui.view === 'notifications' ? 'Filter messages' : ui.view === 'strategies' || ui.view === 'reports' ? 'Filter by account or strategy' : 'Filter by account, strategy or symbol';
  if (focused != null && $('#notifFilename')) {
    $('#notifFilename').focus();
    $('#notifFilename').setSelectionRange(focused, focused);
  }
}

/* ---------- Strategies: which account runs which strategy ---------- */

// Deployments seen earlier that Tradetron's lists don't return (the login is set to the other region
// now, and its key can't list both), per account id. From /api/accounts, read when the tab is open, at most once a minute.
let seenBefore = {};
let seenBeforeStamp = 0;
let seenBeforeAsked = 0;
function loadSeenBefore() {
  if (ui.view !== 'strategies' || stopped() || Date.now() - seenBeforeAsked < 60_000) return;
  seenBeforeAsked = Date.now();
  getJSON('api/accounts')
    .then((body) => {
      seenBefore = Object.fromEntries(body.data.accounts.map((a) => [a.id, a.seen_before || []]));
      seenBeforeStamp = Date.now();
      render();
    })
    .catch(() => {});
}

const marketName = (mk) => (mk === 'IN' ? 'India' : mk === 'US' ? 'US' : '—');
const byText = (x, y) => String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true, sensitivity: 'base' });

/** Columns of the strategies table: what each sorts by, and its default direction (money: largest first). */
const STRAT_COLS = [
  { key: 'account', label: 'Account', get: (r) => r.a.name }, // sorts by the accounts.json "order"
  { key: 'name', label: 'Strategy', get: (r) => r.d.name },
  { key: 'id', label: 'Deployment ID', get: (r) => r.d.id },
  { key: 'market', label: 'Market', get: (r) => marketName(r.market) },
  { key: 'kind', label: 'Live / Paper', get: (r) => (r.listed ? (r.d.isPaper ? 'Paper' : 'Live') : null) },
  { key: 'broker', label: 'Broker', get: (r) => r.d.broker || null },
  { key: 'status', label: 'Status', get: (r) => (r.listed ? r.d.status || null : null) },
  { key: 'capital', label: 'Capital', num: true, get: (r) => r.d.capital ?? null },
  { key: 'pnl', label: 'Today P&amp;L', num: true, get: (r) => r.d.pnl ?? null },
  { key: 'ret', label: 'Today return', num: true, get: (r) => (r.d.pnl != null && r.d.capital ? r.d.pnl / r.d.capital : null) },
  { key: 'allPnl', label: 'Overall P&amp;L', num: true, get: (r) => r.d.allPnl ?? null },
];

function strategiesViewHtml() {
  const text = ui.search.trim().toLowerCase();
  const { key, dir } = ui.stratSort;
  const col = STRAT_COLS.find((c) => c.key === key) || STRAT_COLS[0];
  const grouped = col.key === 'account';

  // accounts in the order accounts.json gives them ("order", else as listed in the file)
  const rank = new Map(state.accounts.map((a, i) => [a.id, i]));
  const byAccount = (x, y) => (rank.get(x.id) - rank.get(y.id)) * dir;

  // every strategy of every account, both markets; plus the ones seen before under the other region
  const all = [];
  const empties = [];
  for (const a of state.accounts) {
    const ids = new Set(a.deployments.map((d) => String(d.id)));
    const rows = [
      ...a.deployments.map((d) => ({ a, d, market: depMarket(d, a), listed: true })),
      ...(seenBefore[a.id] || []).filter((d) => !ids.has(String(d.id))).map((d) => ({ a, d, market: d.market, listed: false })),
    ];
    all.push(...rows.filter((r) => typeShown(r.d)));
    if (!rows.length) empties.push(a);
  }
  const counts = { all: all.length, IN: all.filter((r) => r.market === 'IN').length, US: all.filter((r) => r.market === 'US').length };
  const hit = (r) => !text || `${r.a.name} ${r.a.id} ${r.d.name} ${r.d.id}`.toLowerCase().includes(text);
  const acctText = (state.accounts.find((a) => a.id === ui.stratAccount)?.name ?? ui.stratAccount).trim();
  const acctLow = acctText.toLowerCase();
  const forAccount = (r) => !acctLow || r.a.id === ui.stratAccount || r.a.name.toLowerCase().includes(acctLow);
  let rows = all.filter((r) => (ui.stratMarket === 'all' || r.market === ui.stratMarket) && forAccount(r) && hit(r));

  // sort: grey (not listed) rows after the listed ones of their group; empty values last either way.
  // Money in rupees and dollars can't be compared, so those columns sort each currency on its own.
  const isMoney = col.num && col.key !== 'ret';
  const value = (r) => col.get(r);
  rows.sort((x, y) => {
    if (grouped) {
      return byAccount(x.a, y.a) || Number(y.listed) - Number(x.listed) || byText(x.market, y.market) || byText(x.d.name, y.d.name);
    }
    if (isMoney && x.d.currency !== y.d.currency) return byText(x.d.currency, y.d.currency);
    const vx = value(x);
    const vy = value(y);
    if (vx == null && vy == null) return byText(x.d.name, y.d.name);
    if (vx == null) return 1;
    if (vy == null) return -1;
    return (col.num ? (vx - vy) * dir : byText(vx, vy) * dir) || byText(x.d.name, y.d.name);
  });

  const th = (c) => {
    const active = c.key === col.key;
    const arrow = active ? `<span class="arrow" aria-hidden="true">${dir > 0 ? '▲' : '▼'}</span>` : '';
    const tip = c.key === 'account' ? 'Sort by account, in the order set in accounts.json' : `Sort by ${c.label.replace('&amp;', '&')}`;
    return `<th class="${c.num ? 'num' : ''}" aria-sort="${active ? (dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" class="th-sort" data-action="strat-sort" data-key="${c.key}" title="${tip}">${c.label}${arrow}</button></th>`;
  };

  const cells = (r) => {
    const { d, listed } = r;
    const kind = listed ? (d.isPaper ? '<span class="badge paper">Paper</span>' : '<span class="badge live">Live</span>') : '<span class="dim">—</span>';
    const status = listed
      ? d.status ? pill(statusTone(d.status), d.status) : '<span class="dim">—</span>'
      : `<span class="dim" title="Last seen ${esc(d.last_seen ? stamp(d.last_seen) : 'earlier')}. Tradetron's list for this login only has the region it is set to now.">Not in the current list (other region)</span>`;
    const cur = d.currency || MARKETS[r.market]?.currency;
    const roi = d.pnl != null && d.capital ? d.pnl / d.capital : null;
    return `<td class="sname">${esc(d.name || '—')}</td>
      <td class="nowrap s-id" data-label="ID">${esc(d.id)}</td>
      <td class="s-mkt">${marketName(r.market)}</td>
      <td class="s-kind">${kind}</td>
      <td class="nowrap s-broker">${d.broker ? esc(d.broker) : '<span class="dim">—</span>'}</td>
      <td class="nowrap s-status">${status}</td>
      <td class="num amt s-cap" data-label="Capital">${listed ? money(d.capital, cur) : '<span class="dim">—</span>'}</td>
      <td class="num amt s-pnl ${tone(d.pnl)}">${listed ? money(d.pnl, cur, { sign: true }) : '<span class="dim">—</span>'}</td>
      <td class="num s-roi ${tone(roi)}" data-label="Return">${listed ? pct(roi) : '<span class="dim">—</span>'}</td>
      <td class="num amt s-all ${tone(d.allPnl)}" data-label="Overall">${listed ? money(d.allPnl, cur, { sign: true }) : '<span class="dim">—</span>'}</td>`;
  };
  const span = STRAT_COLS.length - 1;

  let body = '';
  if (grouped) {
    const groups = new Map();
    for (const r of rows) {
      if (!groups.has(r.a.id)) groups.set(r.a.id, { a: r.a, rows: [] });
      groups.get(r.a.id).rows.push(r);
    }
    // accounts without any strategy (key failing, nothing deployed) still get a row
    if (ui.stratMarket === 'all') {
      for (const a of empties) if (!text || `${a.name} ${a.id}`.toLowerCase().includes(text)) groups.set(a.id, { a, rows: [] });
    }
    const ordered = [...groups.values()].sort((x, y) => byAccount(x.a, y.a));
    for (const { a, rows: list } of ordered) {
      const problem = a.status !== 'ok' && a.status !== 'loading' && a.error ? pill('critical', 'Not connected') : '';
      const acct = `<td class="acct" rowspan="${Math.max(list.length, 1)}">${esc(a.name)}<span class="dim">${list.length} strateg${list.length === 1 ? 'y' : 'ies'}</span>${problem}</td>`;
      if (!list.length) {
        const why = a.status === 'loading' ? 'Loading…' : a.error ? esc(a.error) : 'No strategies deployed.';
        body += `<tr class="group-start">${acct}<td colspan="${span}" class="dim">${why}</td></tr>`;
        continue;
      }
      body += list.map((r, i) => `<tr class="${i === 0 ? 'group-start' : ''} ${r.listed ? '' : 'not-listed'}">${i === 0 ? acct : ''}${cells(r)}</tr>`).join('');
    }
  } else {
    body = rows.map((r) => `<tr class="${r.listed ? '' : 'not-listed'}"><td class="acct-flat">${esc(r.a.name)}</td>${cells(r)}</tr>`).join('');
  }

  // totals per currency, counting what the rest of the dashboard counts (paper only with "Include paper")
  const counted = rows.filter((r) => r.listed && (includePaper() || !r.d.isPaper));
  const paperLeftOut = rows.some((r) => r.listed && r.d.isPaper) && !includePaper();
  const foot = ['IN', 'US']
    .map((mk) => {
      const cur = MARKETS[mk].currency;
      const list = counted.filter((r) => (r.d.currency || MARKETS[r.market]?.currency) === cur);
      if (!list.length) return '';
      const sum = (f) => (list.some((r) => r.d[f] != null) ? list.reduce((n, r) => n + (r.d[f] ?? 0), 0) : null);
      const capital = sum('capital');
      const pnl = sum('pnl');
      const allPnl = sum('allPnl');
      return `<tr class="total">
        <td colspan="7" class="s-total">Total ${marketName(mk)}: ${list.length} strateg${list.length === 1 ? 'y' : 'ies'}${paperLeftOut ? ', paper not counted' : ''}</td>
        <td class="num amt" data-label="Capital">${money(capital, cur)}</td>
        <td class="num amt ${tone(pnl)}" data-label="Today">${money(pnl, cur, { sign: true })}</td>
        <td class="num ${tone(pnl != null && capital ? pnl / capital : null)}" data-label="Return">${pct(pnl != null && capital ? pnl / capital : null)}</td>
        <td class="num amt ${tone(allPnl)}" data-label="Overall">${money(allPnl, cur, { sign: true })}</td>
      </tr>`;
    })
    .join('');

  const seg = (value, label) =>
    `<button class="tab" type="button" data-action="strat-market" data-value="${value}" aria-pressed="${ui.stratMarket === value}">${label} <span class="count">${int(counts[value])}</span></button>`;
  const acctPick = `<label class="sort-pick"><span class="muted">Account</span><input type="search" id="stratAccount" list="stratAccountList" data-action="strat-account" value="${esc(acctText)}" placeholder="All accounts: type to search" autocomplete="off" aria-label="Show strategies of one account: pick or type part of its name" style="width:230px"><datalist id="stratAccountList">${state.accounts.map((a) => `<option value="${esc(a.name)}"></option>`).join('')}</datalist></label>`;
  const shownAccounts = new Set(rows.map((r) => r.a.id)).size;
  const note = rows.length
    ? `${int(rows.length)} strateg${rows.length === 1 ? 'y' : 'ies'} in ${int(shownAccounts)} account${shownAccounts === 1 ? '' : 's'}.`
    : 'Nothing matches.';
  const mixed = isMoney && !grouped && ui.stratMarket === 'all' && new Set(rows.map((r) => r.d.currency)).size > 1 ? ' Rupee and dollar amounts are sorted separately.' : '';
  return `<div class="card" style="padding:14px 16px">
    <div class="strat-head">
      <div class="tabs market-switch" role="group" aria-label="Show strategies of">${seg('all', 'Both')}${seg('IN', 'India')}${seg('US', 'US')}</div>
      ${acctPick}
      <p class="caption" style="margin:0">${note}${mixed} <span class="sort-hint">Click a column title to sort.</span>${rows.some((r) => !r.listed) ? " Grey rows: strategies seen before under the other region, which Tradetron doesn't list for that login now." : ''}</p>
    </div>
    <div class="table-wrap"><table class="grid strategies-table cards">
      <thead><tr>${STRAT_COLS.map(th).join('')}</tr></thead>
      <tbody>${body || `<tr><td colspan="${STRAT_COLS.length}" class="dim" style="text-align:center;padding:18px">No strategy matches${text ? ` "${esc(ui.search)}"` : ''}${ui.stratMarket !== 'all' ? ` in ${marketName(ui.stratMarket)}` : ''}.</td></tr>`}</tbody>
      ${foot ? `<tfoot>${foot}</tfoot>` : ''}
    </table></div>
  </div>`;
}

/** Shown when the selected market has no deployments in any account. */
function emptyMarketHtml(m) {
  if (m.accounts.some((a) => a.deps.length) || !state.accounts.length) return '';
  if (ui.typeMode === 'shared') return '';
  if (ui.typeMode !== 'all' && lastModel?.accounts) {
    const kind = TYPES[ui.typeMode];
    return `<div class="card" style="padding:18px 22px;margin-bottom:14px"><h2 style="margin:0 0 6px">No ${kind} deployments in ${MARKETS[m.market].label}</h2>
      <p class="muted" style="margin:0">The type switch at the top shows only ${kind} strategies. <button type="button" class="linkish" data-action="type-all">Show all strategies</button></p></div>`;
  }
  const label = MARKETS[m.market].label;
  const other = m.market === 'IN' ? 'US' : 'India';
  return `<div class="card" style="padding:18px 22px;margin-bottom:14px">
    <h2 style="margin:0 0 6px">No ${label} deployments yet</h2>
    <p class="muted" style="margin:0 0 8px">None of the keys in <code>accounts.json</code> returned a ${label} deployment. A Tradetron Developer API key only sees the deployments of the login it was created in. It sees both ${other} and ${label} strategies only if it may read your creator deployments (<code>creator:read</code>); otherwise only those of the region the login is set to.</p>
    <ol class="muted" style="margin:0;padding-left:20px">
      <li>Log in to Tradetron where your ${label} strategies run and create a key in <strong>Creator Hub → Developer API</strong> (tick deployments, P&amp;L and engine notifications).</li>
      <li>Add it to <code>accounts.json</code>: <code>{ "name": "My ${label} account", "apiKey": "ttk_...", "market": "${label}" }</code></li>
      <li>Restart the dashboard.</li>
    </ol>
  </div>`;
}

/** Which tiles have a match for the filter text, so they open by themselves (set by accountsViewHtml). */
let searchHits = new Set();
/** The account tiles shown now: with Open only, the ones with an open leg (set by accountsViewHtml). */
let shownAccounts = [];

function accountOpen(id) {
  return (searchHits.has(id) ? ui.searchOpen : ui.openAccounts).has(id);
}

/** Was this account's data fetched today (this computer's day)? */
const fetchedToday = (c) => Boolean(c?.fetchedAt) && new Date(c.fetchedAt).toDateString() === new Date().toDateString();

/** "Connect": order history and past P&L from Tradetron, for accounts that have "connect": true (this PC only). */
function connectHtml(a) {
  const c = a.connect;
  if (!c) return '';
  const button = (action, label, title) => `<button class="btn small" type="button" data-action="${action}" data-account="${esc(a.id)}" title="${esc(title)}">${label}</button>`;
  const error = c.error ? `<span class="neg">${esc(c.error)}</span>` : '';
  const line = (inner) => `<div class="account-connect${c.connected || fetchedToday(c) ? ' on' : ''}">${inner}${error}</div>`;
  // the website shows what the PC published: there is nothing to sign in to here
  if (state.hosted) return c.fetchedAt ? line(`<span>${esc(`Fetched ${stamp(c.fetchedAt)}`)}</span>`) : '';
  if (!c.connected && c.fetchedAt) {
    const when = fetchedToday(c) ? `✓ Fetched today ${clock(c.fetchedAt)}` : `Last fetched ${stamp(c.fetchedAt)}`;
    return line(`<span title="${esc(c.note ? `All strategies: ${c.note}` : '')}">${esc(when)}</span>${button('connect-start', 'Connect account', "Sign in again to read this account's newer orders")}`);
  }
  if (!c.connected) return line(button('connect-start', 'Connect account', "Sign in to Tradetron once: order history and past P&L of every strategy of this account"));
  const progress = c.syncing ? 'Signed in · fetching all its strategies…' : c.error ? 'Signed in · fetch failed, will try again' : 'Signed in · waiting for its turn to fetch';
  return line(`<span title="${esc(c.note ? `All strategies: ${c.note}` : '')}">${esc(progress)}</span>${button('connect-sync', 'Sync', "Read this account's orders and past P&L now")}${button('connect-off', 'Disconnect', 'Forget this sign-in')}`);
}

async function connectAction(accountId, action, button) {
  // the tab is opened with the click itself, or the browser would block it
  // (Disconnect goes on to Tradetron's sign-out page, so the next account can sign in)
  const opens = action === 'start' || action === 'disconnect';
  const tab = opens ? window.open('about:blank', '_blank') : null;
  button.disabled = true;
  try {
    const answer = await postJSON(`api/connect/${encodeURIComponent(accountId)}/${action}`, {});
    if (tab) tab.location.href = answer.url;
    else if (opens) window.location.href = answer.url;
  } catch (err) {
    tab?.close();
    alert(err.message);
  } finally {
    button.disabled = false;
  }
  // the next reads pick up what the sync found
  pollIn(1500);
}

/** A star button that marks an account or strategy as a favorite. */
function starHtml(action, on, attr, what) {
  return `<button type="button" class="fav-star ${on ? 'on' : ''}" data-action="${action}" ${attr} aria-pressed="${on}" title="${on ? 'Remove' : 'Add'} ${what} ${on ? 'from' : 'to'} the favorites">${on ? '★' : '☆'}</button>`;
}

/** The distinct "set" values of the accounts, smallest number first. */
function setOptions() {
  const sets = new Set((lastModel?.accounts || []).map((a) => a.set).filter((s) => s != null && s !== '').map(String));
  return [...sets].sort((x, y) => Number(x) - Number(y) || x.localeCompare(y));
}

function accountsViewHtml(m) {
  const q = ui.search.trim().toLowerCase();
  // Favorites: a starred account shows whole; otherwise only its starred strategies
  const favRow = (a, r) => !ui.favOnly || ui.favAccounts.has(a.id) || ui.favDeps.has(r.d.key);
  const rowsOf = new Map(m.accounts.map((a) => [a.id, a.inc.map((d) => filterDeployment(d, q)).filter(Boolean).filter((r) => favRow(a, r))]));
  const favHit = (a) => !ui.favOnly || ui.favAccounts.has(a.id) || a.inc.some((d) => ui.favDeps.has(d.key));
  // the filter text also matches an account's name, or part of it
  const nameHit = (a) => Boolean(q) && String(a.name || '').toLowerCase().includes(q);
  searchHits = new Set(q ? m.accounts.filter((a) => rowsOf.get(a.id).length || nameHit(a)).map((a) => a.id) : []);
  // Open only: an account with no deployment holding an open leg is left out altogether; so is one the filter doesn't match
  const setOn = setOptions().includes(ui.setFilter) ? ui.setFilter : '';
  const shown = m.accounts.filter((a) => (!setOn || String(a.set ?? '') === setOn) && favHit(a) && (!ui.openOnly || rowsOf.get(a.id).length) && (!q || searchHits.has(a.id)));
  sortAccounts(shown, m.primary);
  shownAccounts = shown.map((a) => a.id);
  const cards = shown.map((a) => {
    const [st, label] = ACCOUNT_STATUS[a.status] || ['neutral', a.status];
    const cur = Object.keys(a.pnl)[0] || m.primary;
    const collapsed = !accountOpen(a.id);
    const rows = rowsOf.get(a.id);
    const hiddenPaper = includePaper() ? 0 : a.paperCount;
    // One strategy only: its status, name, open legs and return go into the main tile, and there is no second tile to open
    const solo = rows.length === 1 && a.inc.length === 1 ? rows[0] : null;
    const usage = a.usage ? `API calls today ${int(a.usage.today)} / ${int(a.usage.dailyBudget)}` : '';

    let body = '';
    if (!collapsed) {
      const notices = [
        a.error ? `<div class="notice ${a.status === 'error' ? 'critical' : 'warning'}"><span class="icon">${a.status === 'error' ? '✕' : '▲'}</span><div>${esc(a.error)}${a.lastUpdated ? ` Showing ${a.fromSaved ? 'the copy saved' : 'data from'} ${stamp(a.lastUpdated)}.` : ''}</div></div>` : '',
        a.warning ? `<div class="notice warning"><span class="icon">▲</span><div>${esc(a.warning)}</div></div>` : '',
      ].join('');
      const extRows = extSidTableRowsHtml(a);
      let table;
      if (a.status === 'loading' && !a.deps.length) table = `<div class=”empty” style=”min-height:80px”>Loading deployments…</div>`;
      else if (!rows.length) {
        if (extRows) {
          // No regular deployments but we have external SIDs — still show the table for them
          table = deploymentsTableHtml(a, [], extRows);
        } else {
          const msg = a.inc.length
            ? 'No deployments match the filter.'
            : a.deps.length
              ? 'Only paper deployments here. Turn on “Include paper” to see them.'
              : a.lastUpdated
                ? 'No deployments in this account.'
                : '';
          table = msg ? `<div class=”empty” style=”min-height:70px”>${msg}</div>` : '';
        }
      } else table = solo ? legsPanelHtml(a, solo.d, solo.legs) : deploymentsTableHtml(a, rows, extRows);
      const foot = a.listAt
        ? `<div class="legs-foot account-foot"><span>Strategies listed ${clock(a.listAt)} · a strategy deployed since then shows up at the next scheduled read, or here</span><button class="btn small" type="button" data-action="refresh-account" data-account="${esc(a.id)}">Refresh account</button></div>`
        : '';
      body = `<div class="account-body">${notices}${table}${foot}${hiddenPaper ? `<p class="caption" style="margin-top:8px">${hiddenPaper} paper deployment${hiddenPaper === 1 ? '' : 's'} hidden.</p>` : ''}${externalSidsHtml(a)}</div>`;
    }

    return `<article class="card account${a.connect?.connected || fetchedToday(a.connect) ? ' signed-in' : ''}">
      <div class="account-head" data-action="toggle-account" data-account="${esc(a.id)}" tabindex="0" role="button" aria-expanded="${!collapsed}">
        <span class="caret ${collapsed ? '' : 'open'}" aria-hidden="true">▸</span>
        <div class="account-title">
          <div class="account-name">${starHtml('fav-account', ui.favAccounts.has(a.id), `data-account="${esc(a.id)}"`, 'this account')}<h3>${esc(a.name)}</h3>${pill(st, label)}${solo?.d.status ? pill(statusTone(solo.d.status), solo.d.status) : ''}${a.fromSaved ? `<span title="Tradetron has not answered yet: this is what was saved on this computer at ${esc(stamp(a.lastUpdated))}">${pill('warning', 'Saved copy')}</span>` : ''}</div>
          ${connectHtml(a)}
          ${solo ? `<div class="account-strategy">${esc(solo.d.name)}${solo.d.type ? `<span class="badge ${solo.d.isPaper ? 'paper' : !solo.d.isPaper && /auto/i.test(solo.d.type) ? 'auto' : ''}">${esc(solo.d.type)}</span>` : ''}${solo.d.broker ? `<span class="dim"> · ${esc(solo.d.broker)}</span>` : ''}</div>` : ''}
          <div class="account-meta">
            <span>Updated ${clock(a.lastUpdated)}</span>
            ${a.listAt ? `<span class="usage" title="When the list of this account's strategies was last read from Tradetron. A strategy deployed since then shows up at the next scheduled read, or when you refresh.">Strategies listed ${clock(a.listAt)}</span>` : ''}
            <button class="btn small" type="button" data-action="refresh-account" data-account="${esc(a.id)}" title="Read this account's strategies and positions again now (finds a newly deployed strategy)">Refresh</button>
            ${usage ? `<span class="usage">${usage}</span>` : ''}
          </div>
        </div>
        <dl class="metrics">
          <div><dt>Today P&amp;L</dt><dd class="amt ${tone(a.pnl[cur])}">${money(a.pnl[cur], cur, { sign: true })}</dd></div>
          <div title="${esc(monthNote(a, cur))}"><dt>${monthName} P&amp;L</dt><dd class="amt ${tone(a.monthPnl[cur])}">${a.monthPnl[cur] == null ? '<span class="dim">—</span>' : money(a.monthPnl[cur], cur, { sign: true })}</dd></div>
          <div><dt>Overall P&amp;L</dt><dd class="amt ${tone(a.allPnl[cur])}">${a.allPnl[cur] == null ? '<span class="dim">—</span>' : money(a.allPnl[cur], cur, { sign: true })}</dd></div>
          <div><dt>Capital</dt><dd class="amt">${money(a.capital[cur], cur)}</dd></div>
          ${(() => { const r = solo ? (solo.d.pnl != null && solo.d.capital ? solo.d.pnl / solo.d.capital : null) : ratio(a.pnl[cur], a.capital[cur]); return `<div><dt>Today return</dt><dd class="${tone(r)}">${r == null ? '<span class="dim">—</span>' : pct(r)}</dd></div>`; })()}
          <div title="${esc(monthNote(a, cur))}"><dt>${monthName} ROI</dt><dd class="${tone(monthRoi(a, cur))}">${monthRoi(a, cur) == null ? '<span class="dim">—</span>' : pct(monthRoi(a, cur))}</dd></div>
          ${(() => { const r = ratio(a.allPnl[cur], a.capital[cur]); return `<div title="Overall P&amp;L ÷ capital"><dt>Overall ROI</dt><dd class="${tone(r)}">${r == null ? '<span class="dim">—</span>' : pct(r)}</dd></div>`; })()}
          ${solo ? '' : `<div><dt>Running</dt><dd>${a.running} / ${a.inc.length}</dd></div>`}
          <div><dt>Open legs</dt><dd>${solo && solo.d.totalPositions != null ? `${int(solo.d.openPositions)}<span class="dim"> / ${int(solo.d.totalPositions)}</span>` : int(a.open)}</dd></div>
        </dl>
      </div>
      ${body}
    </article>`;
  });
  if (!cards.length && m.accounts.length) {
    return `<div class="card"><div class="empty" style="min-height:100px">${q ? (ui.openOnly ? 'No account has open positions that match the filter.' : 'No account, strategy or symbol matches the filter.') : 'No account has open positions right now. Turn off “Open only” to see every account.'}</div></div>`;
  }
  return cards.join('') || `<div class="empty">No accounts configured.</div>`;
}

function deploymentsTableHtml(a, rows, extRows = '') {
  const cols = 11;
  const body = rows
    .map(({ d, legs, autoOpen }) => {
      const open = ui.expanded.has(d.key) || autoOpen;
      const roi = d.pnl != null && d.capital ? d.pnl / d.capital : null;
      const mroi = ratio(d.monthPnl, d.capital);
      const aroi = ratio(d.allPnl, d.capital);
      const monthTip = d.month ? ` title="${esc(`${monthName} P&L ${money(d.monthPnl, d.currency, { sign: true })} over ${d.month.days} trading day${d.month.days === 1 ? '' : 's'} saved since ${dayName(d.month.since)}`)}"` : '';
      const dash = '<span class="dim">—</span>';
      const isAuto = !d.isPaper && d.type && /auto/i.test(d.type);
      const typeClass = d.isPaper ? 'paper' : isAuto ? 'auto' : '';
      const typeBadge = d.type ? `<span class="badge ${typeClass}">${esc(d.type)}</span>` : '';
      const broker = d.broker ? `<span class="dim" style="font-size:12px"> · ${esc(d.broker)}</span>` : '';
      const sidLabel = d.id ? `<span class="dim" style="font-size:11px"> · SID ${esc(d.id)}</span>` : '';
      const legsCell = d.totalPositions != null ? `${int(d.openPositions)}<span class="dim"> / ${int(d.totalPositions)}</span>` : int(d.openPositions);
      return `<tr class="dep-row ${open ? 'expanded' : ''}" data-action="toggle-dep" data-key="${esc(d.key)}" tabindex="0" aria-expanded="${open}">
          <td class="d-caret" style="width:28px"><span class="caret ${open ? 'open' : ''}" aria-hidden="true">▸</span></td>
          <td class="d-name">${starHtml('fav-dep', ui.favDeps.has(d.key), `data-key="${esc(d.key)}"`, 'this strategy')}${esc(d.name)}${typeBadge}${broker}${sidLabel}</td>
          <td class="d-status">${d.status ? pill(statusTone(d.status), d.status) : '<span class="dim">—</span>'}</td>
          <td class="num d-legs" data-label="Open legs">${legsCell}</td>
          <td class="num amt d-pnl ${tone(d.pnl)}">${money(d.pnl, d.currency, { sign: true })}</td>
          <td class="num amt d-mpnl ${tone(d.monthPnl)}" data-label="${monthName} P&L"${monthTip}>${d.monthPnl == null ? dash : money(d.monthPnl, d.currency, { sign: true })}</td>
          <td class="num amt d-all ${tone(d.allPnl)}" data-label="Overall">${d.allPnl == null ? dash : money(d.allPnl, d.currency, { sign: true })}</td>
          <td class="num amt d-cap" data-label="Capital">${money(d.capital, d.currency)}</td>
          <td class="num d-roi ${tone(roi)}" data-label="Return">${pct(roi)}</td>
          <td class="num d-mroi ${tone(mroi)}" data-label="${monthName} ROI"${monthTip}>${mroi == null ? dash : pct(mroi)}</td>
          <td class="num d-aroi ${tone(aroi)}" data-label="Overall ROI" title="Overall P&amp;L ÷ capital">${aroi == null ? dash : pct(aroi)}</td>
        </tr>
        ${open ? `<tr class="legs-row"><td colspan="${cols}">${legsPanelHtml(a, d, legs)}</td></tr>` : ''}`;
    })
    .join('');
  return `<div class="table-wrap"><table class="grid deployments cards">
    <thead><tr><th></th><th>Strategy</th><th>Status</th><th class="num" title="open / total positions">Open legs</th><th class="num">Today P&amp;L</th><th class="num" title="The month's P&amp;L so far, added up from the days this dashboard has saved">${monthName} P&amp;L</th><th class="num" title="all_pnl as reported by Tradetron">Overall P&amp;L</th><th class="num">Capital</th><th class="num">Today return</th><th class="num" title="The month's P&amp;L so far ÷ capital, added up from the days this dashboard has saved">${monthName} ROI</th><th class="num" title="Overall P&amp;L ÷ capital">Overall ROI</th></tr></thead>
    <tbody>${body}${extRows}</tbody>
  </table></div>`;
}

/** Only show the columns Tradetron actually sends values for. */
/** The orders of a leg: from Tradetron when it gives them, else the ones this dashboard worked out (see src/legtrace.js). */
const legOrders = (l) => l.trace?.orders || [];
const legEntry = (l) => (l.entryPrice != null ? l.entryPrice : legOrders(l).find((o) => o.cond === 'ENTRY')?.price ?? null);
const legEntryAt = (l) => l.entryTime || legOrders(l).find((o) => o.cond === 'ENTRY')?.at || null;
const legWorkedOut = (l) => l.entryPrice == null && legOrders(l).length > 0 && !l.trace.reported;

/** A sell leg's quantity is shown negative (−100), as brokers show a net position. */
const signedQty = (l) => (l.side === 'SELL' && l.qty ? `\u2212${int(l.qty)}` : int(l.qty));

function legColumns(legs) {
  return {
    side: legs.some((l) => l.side),
    time: legs.some((l) => legEntryAt(l)),
    entry: legs.some((l) => legEntry(l) != null),
    exit: legs.some((l) => l.exitPrice != null),
    ltp: legs.some((l) => l.ltp != null),
  };
}

function legHeadCells(cols, th) {
  return [
    th('symbol', 'Symbol'),
    cols.side ? th('side', 'Side') : '',
    th('qty', 'Qty', 'num'),
    cols.time ? th('time', 'Time') : '',
    cols.entry ? th('entry', 'Entry', 'num') : '',
    cols.ltp || cols.exit ? th('mark', cols.exit ? 'LTP / exit' : 'LTP', 'num') : '',
    th('pnl', 'P&amp;L', 'num'),
    th('status', 'Status'),
  ].join('');
}

/** number of leg columns before the P&L column */
const colsBeforePnl = (cols) => 2 + (cols.side ? 1 : 0) + (cols.time ? 1 : 0) + (cols.entry ? 1 : 0) + (cols.ltp || cols.exit ? 1 : 0);

function legCells(l, cur, cols) {
  const side = l.side ? `<span class="side-${l.side.toLowerCase()}">${l.side}</span>` : '<span class="dim">—</span>';
  const mark = l.status === 'closed' ? l.exitPrice ?? l.ltp : l.ltp ?? l.exitPrice;
  const pretty = prettySymbol(l.symbol);
  const markLabel = l.status === 'closed' && l.exitPrice != null ? 'Exit' : 'LTP';
  return `<td class="l-sym"${pretty !== l.symbol ? ` title="${esc(l.symbol)}"` : ''}>${esc(pretty)}${l.exchange ? `<span class="exch">${esc(l.exchange)}</span>` : ''}</td>
    ${cols.side ? `<td class="l-side">${side}</td>` : ''}
    <td class="num l-qty" data-label="Qty">${signedQty(l)}${l.lots != null ? `<span class="dim"> (${int(l.lots)} lot${l.lots === 1 ? '' : 's'})</span>` : ''}</td>
    ${cols.time ? `<td class="l-time" data-label="Time">${legTimeHtml(legEntryAt(l), l)}</td>` : ''}
    ${cols.entry ? `<td class="num l-entry" data-label="Entry">${legWorkedOut(l) ? `<span class="worked" title="${esc(WORKED_OUT)}">${price(legEntry(l))}</span>` : price(legEntry(l))}</td>` : ''}
    ${cols.ltp || cols.exit ? `<td class="num l-mark" data-label="${markLabel}">${l.live ? `<span class="live" title="${esc(`Live from your broker at ${clock(l.live.at)}. Tradetron's own LTP: ${price(mark)}${l.live.bid != null ? ` · bid ${price(l.live.bid)} / ask ${price(l.live.ask)}` : ''}`)}">${price(l.live.price)}</span>` : price(mark)}</td>` : ''}
    <td class="num amt l-pnl ${tone(l.pnl)}">${money(l.pnl, cur, { sign: true, decimals: 2 })}</td>
    <td class="l-status">${l.status === 'open' ? pill('good', 'Open') : l.status === 'closed' ? pill('neutral', 'Closed') : '<span class="dim">—</span>'}</td>`;
}

const WORKED_OUT = "Tradetron's positions answer has no order times or prices, so these are worked out: the price from the position's LTP and P&L, the time as when this dashboard first read the position.";

const REPORTED = "Tradetron's own order records (a Live Offline position: booked prices, not broker fills). A condition is named where the engine logged it.";

/** "23:39:06" with the day under it when it is not today. */
function legTimeHtml(iso, l) {
  if (!iso || Number.isNaN(Date.parse(iso))) return '<span class="dim">—</span>';
  const d = new Date(iso);
  const day = d.toDateString() === new Date().toDateString() ? '' : `<span class="exch">${d.toLocaleDateString('en', { day: 'numeric', month: 'short' }).toUpperCase()}</span>`;
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return l && legWorkedOut(l) ? `<span class="worked" title="${esc(WORKED_OUT)}">${t}</span>${day}` : `${t}${day}`;
}

/** One position's row, and under it (when it has an entry and an exit or more) its orders, opened by a click. */
function legRowsHtml(l, cur, cols, key, span) {
  const orders = legOrders(l);
  const many = orders.length > 1;
  const open = many && ui.legOpen.has(key);
  const cells = legCells(l, cur, cols);
  const attrs = many ? ` data-action="toggle-leg" data-key="${esc(key)}" tabindex="0" role="button" aria-expanded="${open}"` : '';
  const row = `<tr class="${l.status === 'closed' ? 'closed-leg' : ''}${many ? ' has-orders' : ''}"${attrs}>${cells.replace(/(<td class="l-sym"[^>]*>)/, `$1<span class="caret ${many ? (open ? 'open' : '') : 'spacer'}" aria-hidden="true">${many ? '▸' : ''}</span>`)}</tr>`;
  if (!open) return row;
  let net = 0;
  const lines = orders.map((o) => {
    net += (o.side === 'BUY' ? 1 : -1) * o.qty;
    const amount = o.price != null ? o.price * o.qty : null;
    return `<tr><td>${legTimeHtml(o.at)}</td><td><span class="cond ${o.cond === 'ENTRY' ? 'entry' : ''}">${o.cond}</span></td><td><span class="side-${o.side.toLowerCase()}">${o.side}</span></td><td class="num">${int(o.qty)}</td><td class="num">${o.price != null ? price(o.price) : '<span class="dim">—</span>'}</td><td class="num">${amount != null ? money(amount, cur, { decimals: 2 }).replace(/^[^\d-]+/, '') : '<span class="dim">—</span>'}</td><td class="num ${net ? 'strong' : 'dim'}">${net > 0 ? '+' : ''}${int(net)}</td></tr>`;
  });
  return `${row}<tr class="orders-row"><td colspan="${span}"><table class="orders"><thead><tr><th>Time</th><th>Condition</th><th>Side</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th><th class="num">Net after</th></tr></thead><tbody>${lines.join('')}</tbody></table><p class="caption">${esc(l.trace?.reported ? REPORTED : WORKED_OUT)}</p></td></tr>`;
}

const LOCKED_NOTE =
  'Tradetron shares the positions of India strategies only while the login is set to India. Status, capital and P&amp;L are up to date. Leave the login set to India and positions of both regions show here.';

function legsPanelHtml(a, d, legs) {
  const p = d.positions;
  const refresh = `<button class="btn small" type="button" data-action="refresh-dep" data-account="${esc(a.id)}" data-dep="${esc(d.id)}">Refresh positions</button>`;
  if (!p) return `<div class="legs"><div class="empty-row">Loading positions… (requests are spaced to stay inside Tradetron's 12 calls a minute)</div><div class="legs-foot">${refresh}</div></div>`;

  const parts = [];
  if (p.fromOrders) parts.push(`<div class="notice info" style="margin:8px 6px"><span class="icon">i</span><div>Tradetron shares no positions for this strategy right now, so these are built from its order records as last fetched; later orders show after you connect the account again. An open one has no live price or P&amp;L.</div></div>`);
  if (p.error) parts.push(`<div class="notice critical" style="margin:8px 6px"><span class="icon">✕</span><div>${esc(p.error)}</div></div>`);
  const shared = (p.legs || []).length;
  if (p.locked) parts.push(`<div class="notice info" style="margin:8px 6px"><span class="icon">i</span><div>${LOCKED_NOTE}</div></div>`);
  if (d.totalPositions != null && shared < d.totalPositions && !p.hidden && !p.locked) {
    parts.push(`<div class="notice info" style="margin:8px 6px"><span class="icon">i</span><div>Tradetron reports ${int(d.totalPositions)} positions for this deployment but its positions answer lists ${int(shared)}, so the sum of legs can differ from the deployment's P&amp;L. The deployment P&amp;L above is Tradetron's own figure.</div></div>`);
  }
  if (p.hidden) parts.push(`<div class="notice info" style="margin:8px 6px"><span class="icon">i</span><div>Tradetron hides some or all positions for this deployment (for example, a strategy whose creator keeps its positions private). Only what Tradetron shares is listed.</div></div>`);
  if (!legs.length && !p.locked) {
    const why = !p.recognised && !(p.legs || []).length
      ? (p.hidden ? 'No positions shared.' : "No positions were found in Tradetron's answer.")
      : (p.legs || []).length
        ? 'No positions match the current filter.'
        : 'No positions reported for this deployment.';
    parts.push(`<div class="empty-row">${why}</div>`);
  } else if (legs.length) {
    const cols = legColumns(legs);
    const legSum = legs.every((l) => l.pnl != null) ? legs.reduce((s, l) => s + l.pnl, 0) : null;
    const sort = legSort();
    const rows = [...legs].sort(legOrder(sort)).map((l) => legRowsHtml(l, d.currency, cols, `${a.id}:${d.id}:${l.symbol}`, colsBeforePnl(cols) + 2)).join('');
    parts.push(`<div class="table-wrap"><table class="grid legs-table cards">
      <thead><tr>${legHeadCells(cols, sortableTh(sort))}</tr></thead>
      <tbody>${rows}</tbody>
      ${legSum != null ? `<tfoot><tr><td colspan="${colsBeforePnl(cols)}">Sum of legs shown</td><td class="num amt ${tone(legSum)}">${money(legSum, d.currency, { sign: true, decimals: 2 })}</td><td></td></tr></tfoot>` : ''}
    </table></div>`);
  }
  const asOf = p.asOf && !Number.isNaN(Date.parse(p.asOf)) ? clock(p.asOf) : clock(p.fetchedAt);
  const notes = `<button class="btn small" type="button" data-action="notif-for" data-account="${esc(a.id)}" data-dep="${esc(d.id)}">Notifications</button>`;
  parts.push(`<div class="legs-foot">${p.locked ? '' : `<span>Positions as of ${asOf}${p.saved ? ' · saved copy, not yet read again' : ''}</span>${refresh}`}${notes}</div>`);
  return `<div class="legs">${parts.join('')}</div>`;
}

/** Sorts the accounts as picked in the toolbar: as in accounts.json, by today's P&L, by the month's ROI, or by name. */
function sortAccounts(list, cur) {
  if (ui.accountSort === 'name') return list.sort((x, y) => byText(x.name, y.name));
  const by = { pnl: (a) => a.pnl[cur] ?? null, roi: (a) => monthRoi(a, cur) }[ui.accountSort];
  if (!by) return list;
  return list.sort((x, y) => {
    const a = by(x);
    const b = by(y);
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return b - a;
  });
}

// inside a strategy, the positions go by the column clicked
const LEG_SORTERS = {
  symbol: (l) => String(l.symbol).toLowerCase(),
  side: (l) => l.side || '',
  qty: (l) => (l.side === 'SELL' ? -l.qty : l.qty),
  entry: (l) => legEntry(l),
  time: (l) => legEntryAt(l) || '',
  mark: (l) => (l.status === 'closed' ? l.exitPrice ?? l.ltp : l.ltp ?? l.exitPrice),
  pnl: (l) => l.pnl,
  status: (l) => l.status,
};

/** The column the positions go by: the one clicked, else P&L, biggest first. */
const legSort = () => (LEG_SORTERS[ui.sort.key] ? ui.sort : { key: 'pnl', dir: -1 });

/** Comparer of two positions for the sort given. Empty values go last either way. */
function legOrder(sort) {
  const get = LEG_SORTERS[sort.key];
  return (x, y) => {
    const a = get(x);
    const b = get(y);
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return (a < b ? -1 : a > b ? 1 : 0) * sort.dir;
  };
}

/** A column title that sorts when clicked (the click is handled for any th[data-sort]). */
const sortableTh = (sort) => (k, label, cls = '') => {
  const active = sort.key === k;
  const arrow = active ? `<span class="arrow" aria-hidden="true">${sort.dir > 0 ? '▲' : '▼'}</span>` : '';
  return `<th class="${cls}" data-sort="${k}" aria-sort="${active ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">${label}${arrow}</th>`;
};

let shownPosAccounts = [];
let shownPosStrats = [];
/** Which accounts and strategies are open in All positions: a filter has its own, so matches start folded. */
const posSets = () => (ui.search.trim() ? { accounts: ui.searchPosOpen, strats: ui.searchStratOpen } : { accounts: ui.posOpen, strats: ui.posStratOpen });

/** The positions to show: [{ a: account, strategies: [{ d: deployment, legs }] }], and what is missing from them. */
function positionGroups(m) {
  const q = ui.search.trim().toLowerCase();
  const sort = legSort();
  const order = legOrder(sort);
  const notes = { waiting: 0, hidden: 0, locked: 0, kept: 0 };
  const groups = [];
  for (const a of sortAccounts(m.accounts.slice(), m.primary)) {
    const strategies = [];
    for (const d of a.inc) {
      if (!d.positions) {
        notes.waiting += 1;
        continue;
      }
      if (d.positions.kept) notes.kept += 1;
      else if (d.positions.locked && d.openPositions) notes.locked += 1;
      if (d.positions.hidden) notes.hidden += 1;
      if (ui.favOnly && !ui.favAccounts.has(a.id) && !ui.favDeps.has(`${a.id}:${d.id}`)) continue;
      const f = filterDeployment(d, q);
      if (f && f.legs.length) strategies.push({ d, legs: [...f.legs].sort(order) });
    }
    strategies.sort((x, y) => byText(x.d.name, y.d.name));
    const sharedHere = (!ui.favOnly || ui.favAccounts.has(a.id)) && extSidsShown(a).some((x) => !q || `${x.name || ''} ${x.sid} external shared`.toLowerCase().includes(q));
    if (strategies.length || sharedHere) groups.push({ a, strategies });
  }
  // An earlier day that the saved positions do not cover for an account (the dashboard was not running yet) still shows the account's shared strategies.
  if (posDate && ui.view === 'positions') {
    const known = new Set(m.accounts.map((x) => x.id));
    for (const live of lastModel?.accounts || []) {
      if (known.has(live.id) || !extSidsShown(live).some((x) => !q || `${x.name || ''} ${x.sid} external shared`.toLowerCase().includes(q))) continue;
      groups.push({ a: { ...live, pnl: {}, monthPnl: {}, capital: {}, inc: [], deps: [], fromSaved: false }, strategies: [] });
    }
  }
  return { groups, notes, sort, q };
}

const plural = (n, one, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;

/** Shared (external) strategies of an account, as rows of All positions: each opens to its saved orders. India only. */
/** A saved counter file, flattened: one row per ENTRY / EXIT of each instrument. */
function counterToRows(c) {
  const rows = [];
  for (const [instrument, v] of Object.entries(c?.instruments || {})) {
    for (const p of v?.data?.positions || []) {
      rows.push({ counter: c.counter, instrument: v.data.instrument || instrument, condition: p.condition || '', side: p.side || '', quantity: p.quantity, price: p.price, amount: p.amount, at: p.at || null, status: [...new Set((p.orders || []).map((o) => o.status).filter(Boolean))] });
    }
  }
  return rows;
}

/** Orders grouped by instrument into legs, the same shape as a normal strategy's positions (so they look and open the same). */
function legsFromRows(rows) {
  const by = new Map();
  for (const r of [...rows].sort((x, y) => String(x.at).localeCompare(String(y.at)))) {
    if (!by.has(r.instrument)) by.set(r.instrument, []);
    by.get(r.instrument).push(r);
  }
  return [...by].map(([instrument, list]) => {
    const orders = list.map((r) => {
      const side = /^s/i.test(r.side) ? 'SELL' : 'BUY';
      return { at: r.at, cond: String(r.condition || '').toUpperCase(), side, qty: Math.abs(Number(r.quantity) || 0), price: r.price ?? null, amount: Number(r.amount) };
    });
    const entrySide = orders[0].side;
    const avg = (os) => { const q = os.reduce((t, o) => t + o.qty, 0); return q ? os.reduce((t, o) => t + (o.price || 0) * o.qty, 0) / q : null; };
    const ins = orders.filter((o) => o.side === entrySide);
    const outs = orders.filter((o) => o.side !== entrySide);
    const net = orders.reduce((t, o) => t + (o.side === 'BUY' ? o.qty : -o.qty), 0);
    const pnl = orders.reduce((t, o) => t - (o.side === 'BUY' ? 1 : -1) * o.qty * (o.price || 0), 0);
    return {
      symbol: instrument, side: entrySide, qty: ins.reduce((t, o) => t + o.qty, 0), entryPrice: avg(ins), exitPrice: outs.length ? avg(outs) : null,
      entryTime: orders[0].at, pnl, status: net === 0 ? 'closed' : 'open', ltp: null, trace: { reported: true, orders },
    };
  });
}

/** The legs of a shared strategy for the day picked (or the counter picked, on the live view); null while they load. */
function extLegsOf(a, x, day) {
  const s = extSidState.get(a.id);
  let rows;
  if (day) {
    rows = s?.dayCache?.[`${x.sid}/${day}`];
    if (rows === undefined) { setTimeout(() => loadExtDay(a.id, x.sid, day), 0); return null; }
    if (rows === 'loading') return null;
    if (rows === 'error') return [];
  } else {
    const n = s?.ordersSel?.[x.sid];
    if (n == null) return null;
    const c = s.ordersCache?.[`${x.sid}/${n}`];
    if (c === undefined) { setTimeout(() => loadExtCounter(a.id, x.sid, n), 0); return null; }
    if (c === 'loading') return null;
    if (c === 'error') return [];
    rows = counterToRows(c);
  }
  return legsFromRows(rows);
}

/** Every shared strategy that is open in All positions, with its legs (for the column choice). */
function openExtLegs(groups) {
  if (state?.hosted) return [];
  const day = ui.view === 'positions' ? posDate : null;
  return groups.flatMap(({ a }) => extSidsShown(a).filter((x) => extSidState.get(a.id)?.ordersOpen?.[x.sid]).flatMap((x) => extLegsOf(a, x, day) || []));
}

function extPosRowsHtml(a, span, q, cols, sort) {
  const s = extSidState.get(a.id);
  const day = ui.view === 'positions' ? posDate : null;
  return extSidsShown(a)
    .filter((x) => !q || `${x.name || ''} ${x.sid} external shared`.toLowerCase().includes(q))
    .map((x) => {
      const open = Boolean(s.ordersOpen?.[x.sid]);
      const dayCounters = day ? s.dayCounters?.[x.sid]?.[day] || [] : null;
      const pnlOf = new Map((x.runCounters || []).map((r) => [Number(r.run_counter), r.pnl]));
      const dayPnl = day ? (dayCounters.length ? dayCounters.reduce((t, n) => t + (pnlOf.get(n) || 0), 0) : null) : x.totalPnl;
      const row = `<tr class="group-row strat-row" data-action="ext-sid-orders" data-account="${esc(a.id)}" data-sid="${esc(x.sid)}" tabindex="0" role="button" aria-expanded="${open}"><td colspan="${span}"><div class="grp">
        <span class="caret ${open ? 'open' : ''}" aria-hidden="true">▸</span>
        <span class="grp-name">${esc(x.name || `SID ${x.sid}`)}</span><span class="badge">Shared</span>
        <span class="meta">SID ${esc(x.sid)}${day ? '' : ` · ${plural(x.fetchedCounters || 0, 'counter')} saved`}</span>
        <span class="grow"></span>
        ${dayPnl != null ? `<span class="amt ${tone(dayPnl)}" title="${day ? 'P&amp;L of the counters that traded this day' : 'All counters added up'}">${money(dayPnl, 'INR', { sign: true })}</span>` : ''}
      </div></td></tr>`;
      if (!open) return row;
      const legs = extLegsOf(a, x, day);
      const note = (text) => `<tr class="orders-row"><td colspan="${span}"><div class="dim" style="padding:6px 10px">${text}</div></td></tr>`;
      if (legs === null) return row + note('Loading…');
      const picker = !day && s.counterList?.[x.sid]?.length ? `<tr class="orders-row"><td colspan="${span}"><div style="padding:4px 10px">${extPickerHtml(a, x, s)}</div></td></tr>` : '';
      if (!legs.length) return row + picker + note(day ? 'No orders on this day.' : 'No orders saved for this counter.');
      return row + picker + legs.sort(legOrder(sort)).map((l) => legRowsHtml(l, 'INR', cols, `${a.id}:${x.sid}:${day || s.ordersSel?.[x.sid]}:${l.symbol}`, span)).join('');
    })
    .join('');
}

function positionsViewHtml(m) {
  const { groups, notes, sort, q } = positionGroups(m);
  shownPosAccounts = groups.map((g) => g.a.id);
  shownPosStrats = groups.flatMap((g) => g.strategies.map((s) => `${g.a.id}:${s.d.id}`));
  const rows = groups.flatMap((g) => g.strategies.flatMap((s) => s.legs.map((l) => ({ d: s.d, l }))));
  const text = [
    notes.waiting ? `Positions for ${notes.waiting} deployment${notes.waiting === 1 ? ' are' : 's are'} still loading.` : '',
    notes.kept ? `${notes.kept === 1 ? 'One deployment shows' : `${notes.kept} deployments show`} the positions last read earlier today: Tradetron sends none right now (a login set to the other region, or no session). They update when it does.` : '',
    notes.hidden ? `Tradetron hides positions for ${notes.hidden} deployment${notes.hidden === 1 ? '' : 's'}.` : '',
    notes.locked ? `Open positions of ${notes.locked} India deployment${notes.locked === 1 ? ' are' : 's are'} not listed: ${notes.locked === 1 ? 'its login is' : 'their logins are'} set to US on Tradetron.` : '',
  ].filter(Boolean).join(' ');
  const note = text ? `<p class="caption" style="margin:0 0 8px">${text}</p>` : '';

  if (!rows.length && !groups.length) {
    return `<div class="card">${note ? `<div style="padding:12px 18px 0">${note}</div>` : ''}<div class="empty" style="min-height:100px">${q || ui.openOnly ? 'No positions match the filter.' : 'No positions reported.'}</div></div>`;
  }

  const th = sortableTh(sort);
  const cols = legColumns([...rows.map((r) => r.l), ...openExtLegs(groups)]);
  const span = colsBeforePnl(cols) + 2;

  const body = groups
    .map(({ a, strategies }) => {
      const cur = Object.keys(a.pnl)[0] || m.primary;
      const folded = !posSets().accounts.has(a.id);
      const count = strategies.reduce((n, s) => n + s.legs.length, 0);
      const mroi = monthRoi(a, cur);
      const head = `<tr class="group-row acct-row" data-action="toggle-pos-account" data-account="${esc(a.id)}" tabindex="0" role="button" aria-expanded="${!folded}"><td colspan="${span}"><div class="grp">
          <span class="caret ${folded ? '' : 'open'}" aria-hidden="true">▸</span>
          ${starHtml('fav-account', ui.favAccounts.has(a.id), `data-account="${esc(a.id)}"`, 'this account')}
          <strong class="grp-name">${esc(a.name)}</strong>
          ${a.fromSaved ? pill('warning', 'Saved copy') : ''}
          <span class="meta">${plural(strategies.length + extSidsShown(a).length, 'strategy', 'strategies')} · ${plural(count, 'position')}</span>
          <span class="grow"></span>
          <span class="grp-fig"><span class="meta">${posDate ? dayName(posDate) : 'Today'}</span> <span class="amt ${tone(a.pnl[cur])}">${money(a.pnl[cur], cur, { sign: true })}</span></span>
          ${mroi != null ? `<span class="grp-fig" title="${esc(monthNote(a, cur))}"><span class="meta">${monthName} ROI</span> <span class="${tone(mroi)}">${pct(mroi)}</span></span>` : ''}
        </div></td></tr>`;
      if (folded) return head;
      const inner = strategies
        .map(({ d, legs }) => {
          const key = `${a.id}:${d.id}`;
          const open = posSets().strats.has(key);
          const row = `<tr class="group-row strat-row" data-action="toggle-pos-strat" data-key="${esc(key)}" tabindex="0" role="button" aria-expanded="${open}"><td colspan="${span}"><div class="grp">
            <span class="caret ${open ? 'open' : ''}" aria-hidden="true">▸</span>
            ${starHtml('fav-dep', ui.favDeps.has(key), `data-key="${esc(key)}"`, 'this strategy')}
            <span class="grp-name">${esc(d.name)}</span>
            ${d.type ? `<span class="badge ${d.isPaper ? 'paper' : ''}">${esc(d.type)}</span>` : ''}
            ${d.status ? pill(statusTone(d.status), d.status) : ''}
            <span class="meta">${plural(legs.length, 'position')}${d.positions.saved ? ' · saved copy' : ''}</span>
            <span class="grow"></span>
            <span class="amt ${tone(d.pnl)}" title="Today's P&amp;L of the strategy, as Tradetron reports it">${money(d.pnl, d.currency, { sign: true })}</span>
          </div></td></tr>`;
          return open ? row + legs.map((l) => legRowsHtml(l, d.currency, cols, `${key}:${l.symbol}`, span)).join('') : row;
        })
        .join('');
      return head + inner + (ui.favOnly && !ui.favAccounts.has(a.id) ? '' : extPosRowsHtml(a, span, q, cols, sort));
    })
    .join('');

  const currencies = new Set(rows.map((r) => r.d.currency));
  const legSum = currencies.size === 1 && rows.every((r) => r.l.pnl != null) ? rows.reduce((s, r) => s + r.l.pnl, 0) : null;
  return `<div class="card" style="padding:6px 8px">${note ? `<div style="padding:8px 10px 0">${note}</div>` : ''}<div class="table-wrap"><table class="grid positions-table cards">
    <thead><tr>${legHeadCells(cols, th)}</tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr><td colspan="${colsBeforePnl(cols)}">${plural(rows.length, 'position')}${legSum != null ? ' · sum of legs shown' : ''}</td><td class="num amt ${tone(legSum)}">${legSum != null ? money(legSum, [...currencies][0], { sign: true, decimals: 2 }) : ''}</td><td></td></tr></tfoot>
  </table></div></div>`;
}

/* ---------- Excel file (.xlsx): a zip of a few XML files, written here so nothing has to be installed */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** files: [{name, text}] -> a zip (stored, not compressed) as a Blob. */
function zipBlob(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const u16 = (v) => [v & 255, (v >>> 8) & 255];
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
    const common = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)];
    parts.push(new Uint8Array([0x50, 0x4b, 3, 4, ...common]), name, data);
    central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new Uint8Array([0x50, 0x4b, 5, 6, 0, 0, 0, 0, ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(offset), 0, 0]);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

const xmlEsc = (v) => String(v).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const colName = (i) => String.fromCharCode(65 + i);

/** cells: rows of {v, kind} where kind is 'text' | 'num' | 'price' | 'date'. Column widths follow the longest text in each column. */
function xlsxBlob(header, rows, sheetName) {
  const datetime = (ms) => ms / 86400000 + 25569 - new Date(ms).getTimezoneOffset() / 1440; // Excel's day number, in local time
  const shownLen = { text: (v) => String(v).length, num: (v) => String(v).length, price: (v) => v.toFixed(2).length, date: () => 19 };
  const widths = header.map((h) => h.length + 4); // room for the filter arrow
  const sheetRows = [`<row r="1">${header.map((h, i) => `<c r="${colName(i)}1" s="1" t="inlineStr"><is><t>${xmlEsc(h)}</t></is></c>`).join('')}</row>`];
  rows.forEach((row, ri) => {
    const r = ri + 2;
    const cells = row.map((cell, i) => {
      if (cell == null || cell.v == null || cell.v === '') return '';
      const ref = colName(i) + r;
      widths[i] = Math.max(widths[i], shownLen[cell.kind](cell.v) + 2);
      if (cell.kind === 'text') return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell.v)}</t></is></c>`;
      if (cell.kind === 'date') return `<c r="${ref}" s="2"><v>${datetime(cell.v)}</v></c>`;
      return `<c r="${ref}"${cell.kind === 'price' ? ' s="3"' : ''}><v>${cell.v}</v></c>`;
    });
    sheetRows.push(`<row r="${r}">${cells.join('')}</row>`);
  });
  const last = colName(header.length - 1) + (rows.length + 1);
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(w, 120)}" customWidth="1"/>`).join('')}</cols><sheetData>${sheetRows.join('')}</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\-mm\-dd\ hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const hdr = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zipBlob([
    { name: '[Content_Types].xml', text: `${hdr}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: '_rels/.rels', text: `${hdr}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', text: `${hdr}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', text: `${hdr}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', text: styles },
    { name: 'xl/worksheets/sheet1.xml', text: sheet },
  ]);
}

/** The positions shown, with the current filter, as an Excel file: one row per ENTRY / EXIT order. */
async function downloadPositionsExcel() {
  const shown = posModel || lastModel;
  if (!shown) return;
  const { groups } = positionGroups(shown);
  const ms = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? Date.parse(iso) : null);
  const t = (v) => ({ v, kind: 'text' });
  const header = ['Account', 'Strategy', 'Symbol', 'Condition', 'Order side', 'Order qty', 'Order price', 'Amount', 'Time', 'Currency', 'Leg status', 'Positions as of'];
  const rows = [];
  for (const { a, strategies } of groups) {
    for (const { d, legs } of strategies) {
      for (const l of legs) {
        const tail = [t(d.currency), t(l.status), { v: ms(d.positions.asOf || d.positions.fetchedAt), kind: 'date' }];
        const head = [t(a.name), t(d.name), t(l.symbol)];
        const orders = legOrders(l);
        if (!orders.length) { rows.push([...head, null, null, null, null, null, null, ...tail]); continue; }
        for (const o of orders) {
          rows.push([...head, t(o.cond), t(o.side), { v: o.side === 'SELL' ? -o.qty : o.qty, kind: 'num' }, { v: o.price, kind: 'price' },
            { v: o.price != null ? Math.round(o.price * o.qty * 100) / 100 : null, kind: 'price' }, { v: ms(o.at), kind: 'date' }, ...tail]);
        }
      }
    }
  }
  // Shared strategies: every saved counter's orders (India only)
  if (!state?.hosted && currentMarket() === 'IN') {
    const q = ui.search.trim().toLowerCase();
    for (const { a } of groups) {
      for (const x of extSidsShown(a)) {
        if (q && !`${x.name || ''} ${x.sid} external shared`.toLowerCase().includes(q)) continue;
        try {
          const base = `api/accounts/${encodeURIComponent(a.id)}/external-sids/${encodeURIComponent(x.sid)}`;
          if (posDate) {
            const dayRows = (await (await fetch(`${base}/date/${posDate}`)).json()).data?.rows || [];
            for (const p of dayRows) {
              const sell = /^s/i.test(p.side || '');
              const qty = Math.abs(Number(p.quantity) || 0);
              rows.push([t(a.name), t(x.name || `SID ${x.sid}`), t(p.instrument), t(p.condition), t(sell ? 'SELL' : /^b/i.test(p.side || '') ? 'BUY' : p.side || ''),
                { v: sell ? -qty : qty, kind: 'num' }, { v: p.price ?? null, kind: 'price' }, { v: p.amount ?? null, kind: 'price' }, { v: ms(p.at), kind: 'date' },
                t('INR'), t(`Shared, counter ${p.counter}`), { v: null, kind: 'date' }]);
            }
            continue;
          }
          const list = (await (await fetch(`${base}/counters`)).json()).data?.counters || [];
          const files = [];
          for (let i = 0; i < list.length; i += 6) {
            files.push(...await Promise.all(list.slice(i, i + 6).map((n) => fetch(`${base}/counter/${n}`).then((r) => r.json()).then((j) => j.data).catch(() => null))));
          }
          for (const c of files.filter(Boolean)) {
            for (const [instrument, v] of Object.entries(c.instruments || {})) {
              for (const p of v?.data?.positions || []) {
                const sell = /^s/i.test(p.side || '');
                const qty = Math.abs(Number(p.quantity) || 0);
                rows.push([t(a.name), t(x.name || `SID ${x.sid}`), t(v?.data?.instrument || instrument), t(p.condition || ''), t(sell ? 'SELL' : /^b/i.test(p.side || '') ? 'BUY' : p.side || ''),
                  { v: sell ? -qty : qty, kind: 'num' }, { v: p.price ?? null, kind: 'price' }, { v: p.amount ?? null, kind: 'price' }, { v: ms(p.at), kind: 'date' },
                  t('INR'), t(`Shared, counter ${c.counter}`), { v: ms(c.fetchedAt), kind: 'date' }]);
              }
            }
          }
        } catch { /* skip this SID */ }
      }
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(xlsxBlob(header, rows, 'Positions'));
  link.download = `positions-${MARKETS[currentMarket()].label}-${new Date().toISOString().slice(0, 10)}.xlsx`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

/* ---------- notifications */

const NOTIF_RANGES = {
  '1h': { label: 'Last hour', since: '1h' },
  today: { label: 'Today', since: 'today' },
  '24h': { label: 'Last 24 hours', since: '24h' },
  '7d': { label: 'Last 7 days', since: '7d' },
  '30d': { label: 'Last 30 days', since: '30d' },
  all: { label: 'Everything saved', since: '' },
};
const NOTIF_SHOWN = 500;

let notifData = null;
let notifError = null;
let notifStamp = 0;
let notifSig = '';
let notifLoading = false;
/** Phones only: the download and export controls stay folded until asked for (not remembered). */
let notifExportOpen = false;

/** Query string for the current Notifications filters (also used for downloads and the API link). */
function notifParams(extra = {}) {
  const p = new URLSearchParams();
  p.set('market', currentMarket());
  if (ui.notif.account) p.set('account', ui.notif.account);
  if (ui.notif.deployment) p.set('deployment', ui.notif.deployment);
  const since = NOTIF_RANGES[ui.notif.range]?.since;
  if (since) p.set('since', since);
  if (ui.notif.type) p.set('sub_category', ui.notif.type);
  if (ui.typeMode !== 'all' && ui.typeMode !== 'shared') p.set('deployment_type', ui.typeMode); // the All / Live Auto / Live Offline switch
  if (ui.search.trim()) p.set('q', ui.search.trim());
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') p.set(k, String(v));
  return p;
}

/** Loads notifications when the filters change or an account has collected new ones. */
function maybeLoadNotifications(force = false) {
  if (ui.view !== 'notifications' || !state) return;
  const fresh = state.accounts.map((a) => [a.notifications?.latestAt, a.notifications?.lastAdded ? a.notifications.lastFetchedAt : null, a.notifications?.error]);
  const sig = JSON.stringify([notifParams().toString(), fresh]);
  if (!force && (sig === notifSig || notifLoading)) return;
  notifSig = sig;
  notifLoading = true;
  const params = notifParams({ limit: NOTIF_SHOWN, refresh: force ? 1 : '' });
  fetch(`api/notifications?${params}`, { cache: 'no-store' })
    .then((r) => r.json())
    .then((body) => {
      if (!body.success) throw new Error(body.error);
      notifData = body.data;
      notifError = null;
    })
    .catch((err) => {
      notifError = err.message;
    })
    .finally(() => {
      notifLoading = false;
      notifStamp += 1;
      render();
    });
}

function stamp(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const isErrorKind = (r) => /error|reject|fail|block/i.test(`${r.category} ${r.sub_category}`);

function safeName(name) {
  return String(name || '').replace(/:/g, '-').replace(/[<>"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 150) || 'notifications';
}

function notifFileName() {
  return ui.notifFilename ?? notifData?.default_filename ?? 'notifications';
}

function notificationsViewHtml(m) {
  const accounts = m.accounts;
  const account = accounts.find((a) => a.id === ui.notif.account);
  const deps = (account ? [account] : accounts).flatMap((a) => a.deps.map((d) => ({ ...d, accountName: a.name })));
  const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
  const accountOpts = opt('', 'All accounts', !ui.notif.account) + accounts.map((a) => opt(a.id, a.name, a.id === ui.notif.account)).join('');
  const depOpts =
    opt('', 'All strategies', !ui.notif.deployment) +
    deps.map((d) => opt(d.id, account ? d.name : `${d.name} · ${d.accountName}`, d.id === ui.notif.deployment)).join('');
  const rangeOpts = Object.entries(NOTIF_RANGES).map(([k, r]) => opt(k, r.label, k === ui.notif.range)).join('');
  const facets = notifData?.facets?.sub_category || {};
  const types = Object.entries(facets).sort((a, b) => b[1] - a[1]);
  if (ui.notif.type && !facets[ui.notif.type]) types.push([ui.notif.type, 0]);
  const typeOpts = opt('', 'All types', !ui.notif.type) + types.map(([t, n]) => opt(t, `${t || '(none)'} (${int(n)})`, t === ui.notif.type)).join('');

  // collection status for the accounts in view
  const owner = ui.notif.account || accounts.find((a) => a.deps.some((d) => d.id === ui.notif.deployment))?.id;
  const inView = state.accounts.filter((a) => (owner ? a.id === owner : accounts.some((x) => x.id === a.id)));
  const blocked = inView.filter((a) => a.notifications?.error);
  const last = inView.map((a) => a.notifications?.lastFetchedAt).filter(Boolean).sort().at(-1);
  const pace = state.settings.marketOpen ? state.settings.refreshSeconds : state.settings.offHoursRefreshSeconds;
  const every = Math.round(Math.max(state.settings.notificationsRefreshSeconds || 120, pace) / 60);
  const status = `Collected from Tradetron every ${every} min while the dashboard is open${last ? ` · last fetch ${clock(last)}` : ''}. Tradetron keeps only 24 hours; older notifications come from what this dashboard saved.`;
  const blockedNote = blocked.length
    ? `<div class="notice warning" style="margin:10px 0 0"><span class="icon">▲</span><div>${blocked.length === inView.length ? 'None of these accounts can' : `${blocked.length} account${blocked.length === 1 ? '' : 's'} can't`} read notifications yet: ${blocked.map((a) => `<strong>${esc(a.name)}</strong>`).join(', ')}. ${esc(blocked[0].notifications.error)}</div></div>`
    : '';

  let table;
  if (notifError) table = `<div class="notice critical" style="margin:12px 0 0"><span class="icon">✕</span><div>${esc(notifError)}</div></div>`;
  else if (!notifData) table = `<div class="empty" style="min-height:100px">Loading notifications…</div>`;
  else if (!notifData.notifications.length) table = `<div class="empty" style="min-height:100px">No notifications for these filters${ui.notif.range !== 'all' ? '. Try a longer time range.' : '.'}</div>`;
  else {
    const rows = notifData.notifications
      .map(
        (r) => `<tr>
        <td class="nowrap n-time" title="${esc(r.at)} UTC">${stamp(r.at)}</td>
        ${ui.notif.account ? '' : `<td class="n-acct">${esc(r.account_name)}</td>`}
        ${ui.notif.deployment ? '' : `<td class="n-strat">${r.deployment_name ? esc(r.deployment_name) : `<span class="dim">#${esc(r.deployment_id)}</span>`}</td>`}
        <td class="nowrap n-type" title="${esc([r.module, r.category, r.sub_category].filter(Boolean).join(' · '))}">${isErrorKind(r) ? pill('critical', r.sub_category || r.category || 'Error') : esc(r.sub_category || r.category || '—')}</td>
        <td class="msg">${messageHtml(r.message)}</td>
      </tr>`,
      )
      .join('');
    const more = notifData.truncated
      ? `<p class="caption" style="margin:8px 4px 0">Showing the newest ${int(notifData.count)} of ${int(notifData.total)}. Download or Save gets all ${int(notifData.total)}.</p>`
      : '';
    table = `<div class="table-wrap" style="margin-top:12px"><table class="grid notif-table cards">
      <thead><tr><th>Time</th>${ui.notif.account ? '' : '<th>Account</th>'}${ui.notif.deployment ? '' : '<th>Strategy</th>'}<th>Type</th><th>Message</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>${more}`;
  }

  const count = notifData ? `${int(notifData.total)} notification${notifData.total === 1 ? '' : 's'}${ui.typeMode !== 'all' ? ` · ${TYPES[ui.typeMode]} only` : ''}` : '';
  return `<div class="card notif-card">
    <div class="notif-filters">
      <label><span>Account</span><select data-notif="account">${accountOpts}</select></label>
      <label><span>Strategy</span><select data-notif="deployment">${depOpts}</select></label>
      <label><span>Time</span><select data-notif="range">${rangeOpts}</select></label>
      <label><span>Type</span><select data-notif="type">${typeOpts}</select></label>
      <span class="notif-actions"><button class="btn small" type="button" data-action="notif-fetch" title="Ask Tradetron for new notifications now">Fetch now</button>
      ${state.hosted ? '' : `<button class="btn small" type="button" data-action="notif-export-all" title="Save one file per strategy (${ui.notif.account ? 'all strategies of this account' : 'every account'}, this time range and type) into a new folder under exports">Export all</button>`}
      <button class="btn small" type="button" data-action="notif-import" title="Add the Entry, Exit, Repair and Tranching lines from the log on tradetron.tech, which the Developer API does not send">Import website log</button></span>
      <span class="caption notif-count" aria-live="polite">${notifLoading ? 'Loading…' : count}</span>
    </div>
    <p class="caption" style="margin-top:8px">${status}</p>
    ${blockedNote}
    <button class="btn small toggle-all notif-export-toggle" type="button" data-action="notif-export-toggle" aria-expanded="${notifExportOpen}" aria-controls="notifExport"><span class="caret ${notifExportOpen ? 'open' : ''}" aria-hidden="true">▸</span>Download or export</button>
    <div class="notif-export ${notifExportOpen ? 'open' : ''}" id="notifExport">
      <label class="grow"><span>File name</span><input id="notifFilename" type="text" value="${esc(notifFileName())}" spellcheck="false" autocomplete="off"></label>
      <label><span>Format</span><select id="notifFormat">${opt('csv', 'CSV', ui.notifFormat !== 'json')}${opt('json', 'JSON', ui.notifFormat === 'json')}</select></label>
      <button class="btn" type="button" data-action="notif-download" title="Choose where to save the file">Download…</button>
      ${
        // on a server the exports folder is on the server's disk: only Download makes sense there
        state.hosted
          ? ''
          : `<button class="btn" type="button" data-action="notif-save" title="Write the file to the exports folder of this dashboard">Save to exports folder</button>
      <button class="btn" type="button" data-action="open-exports" title="${lastSaved ? 'Open the exports folder with the last saved file selected' : 'Open the exports folder in Explorer'}">Open exports folder</button>`
      }
      <button class="btn ghost" type="button" data-action="notif-copy-api" title="Copy the local API address for these filters, for scripts">Copy API link</button>
      ${state.hosted ? '' : `<a class="btn ghost" href="docs/" target="_blank" rel="noopener" title="Swagger page: read about and try every local API call">API docs</a>`}
    </div>
    <p class="caption" id="notifMsg" aria-live="polite" style="min-height:16px;margin-top:6px">${esc(notifMsg)}</p>
    ${table}
  </div>`;
}

/** A message's first line, with any further lines (condition values) folded under it. */
function messageHtml(message) {
  const text = String(message ?? '');
  const cut = text.indexOf('\n');
  if (cut < 0) return esc(text);
  return `<details><summary>${esc(text.slice(0, cut))}</summary><pre>${esc(text.slice(cut + 1))}</pre></details>`;
}

/* ---------- Import the website's log ---------- */

const RANGE_HOURS = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 };
/** When a time range from NOTIF_RANGES starts, in ms (0 for "Everything saved"). */
function rangeStart(key) {
  if (key === 'all') return 0;
  if (key === 'today') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  return Date.now() - (RANGE_HOURS[key] ?? 24) * 3_600_000;
}

async function openImportDialog() {
  const dlg = $('#importDialog');
  const sel = $('#importDep');
  const msg = $('#importMsg');
  msg.textContent = '';
  msg.className = 'caption';
  sel.innerHTML = '<option value="">Loading strategies…</option>';
  if (!dlg.open) dlg.showModal();
  try {
    const body = await (await fetch('api/accounts')).json();
    if (!body.success) throw new Error(body.error);
    const market = currentMarket();
    const groups = body.data.accounts
      .map((a) => {
        const deps = [...a.deployments.map((d) => ({ ...d, old: false })), ...(a.seen_before || []).map((d) => ({ ...d, old: true }))];
        // the selected market first, but every strategy can be picked
        deps.sort((x, y) => (x.market === market ? 0 : 1) - (y.market === market ? 0 : 1) || String(x.name).localeCompare(String(y.name)));
        return { a, deps, here: deps.some((d) => d.market === market) };
      })
      .filter((g) => g.deps.length)
      .sort((x, y) => Number(y.here) - Number(x.here));
    const pick = ui.notif.deployment;
    sel.innerHTML =
      `<option value="">Choose the strategy…</option>` +
      groups
        .map(
          ({ a, deps }) =>
            `<optgroup label="${esc(a.name)}">${deps
              .map((d) => `<option value="${esc(d.id)}"${String(d.id) === String(pick) ? ' selected' : ''}>${esc(d.name || `#${d.id}`)}${d.market ? ` · ${d.market === 'IN' ? 'India' : 'US'}` : ''}${d.old ? ' · not listed now' : ''} (#${esc(d.id)})</option>`)
              .join('')}</optgroup>`,
        )
        .join('');
  } catch (err) {
    sel.innerHTML = '<option value="">Could not load the strategies</option>';
    msg.textContent = `Could not load the strategies: ${err.message}`;
    msg.className = 'caption bad';
  }
  $('#importText').focus();
}

async function runImport(button) {
  const msg = $('#importMsg');
  const deployment = $('#importDep').value;
  const data = $('#importText').value;
  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'caption bad' : 'caption';
  };
  if (!deployment) return say('Choose the strategy this log belongs to.', true);
  if (!data.trim()) return say('Paste the JSON from the website first, or choose a saved file.', true);
  button.disabled = true;
  say('Importing…');
  try {
    const res = await fetch('api/notifications/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deployment, data }),
    });
    const body = await res.json();
    if (!body.success) throw new Error(body.error);
    const r = body.data;
    const types = Object.entries(r.added_by_type)
      .sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${int(n)} ${t}`)
      .join(', ');
    const lines = (n) => `${int(n)} line${n === 1 ? '' : 's'}`;
    const were = (n) => (n === 1 ? 'was' : 'were');
    const extra = [
      r.already_saved ? `${lines(r.already_saved)} ${were(r.already_saved)} already saved` : '',
      r.other_strategy ? `${lines(r.other_strategy)} belong${r.other_strategy === 1 ? 's' : ''} to another strategy and ${were(r.other_strategy)} left out` : '',
      r.skipped ? `${lines(r.skipped)} could not be read` : '',
    ].filter(Boolean);
    say(
      r.added
        ? `Added ${lines(r.added)} to ${r.deployment_name || `#${r.deployment_id}`} (${r.account_name}): ${types}.${extra.length ? ` ${extra.join('; ')}.` : ''}`
        : `Nothing new: ${r.already_saved === 1 ? 'that line was' : `all ${lines(r.already_saved)} were`} already saved.${extra.length > 1 ? ` ${extra.slice(1).join('; ')}.` : ''}`,
    );
    if (r.added) {
      $('#importText').value = '';
      $('#importFile').value = '';
      // show the strategy with its imported lines: its market, and a time range that reaches the oldest one
      if (r.market && r.market !== currentMarket()) ui.marketMode = r.market;
      ui.notif = { ...ui.notif, account: '', deployment: String(r.deployment_id), type: '' };
      if (r.first_at && Date.parse(r.first_at) < rangeStart(ui.notif.range)) {
        ui.notif.range = ['today', '24h', '7d', '30d', 'all'].find((k) => Date.parse(r.first_at) >= rangeStart(k));
      }
      ui.notifFilename = null;
      persistUi();
      render();
      maybeLoadNotifications(true);
    }
  } catch (err) {
    say(`Import failed: ${err.message}`, true);
  } finally {
    button.disabled = false;
  }
}

let notifMsg = '';
function setNotifMsg(text) {
  notifMsg = text;
  const el = $('#notifMsg');
  if (el) el.textContent = text;
}

async function downloadNotifications() {
  const fmt = ui.notifFormat === 'json' ? 'json' : 'csv';
  const name = `${safeName(notifFileName())}.${fmt}`;
  const url = `api/notifications?${notifParams({ format: fmt, download: 1, filename: safeName(notifFileName()), limit: 200000 })}`;
  // Ask where to save first (needs the click), then fetch.
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: fmt.toUpperCase(), accept: { [fmt === 'csv' ? 'text/csv' : 'application/json']: [`.${fmt}`] } }],
      });
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  try {
    setNotifMsg('Preparing file…');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    const blob = await res.blob();
    const rows = res.headers.get('X-Total-Count');
    if (handle) {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      setNotifMsg(`Saved ${handle.name} (${int(Number(rows))} notifications).`);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      setNotifMsg(`Downloaded ${name} (${int(Number(rows))} notifications).`);
    }
  } catch (err) {
    setNotifMsg(`Download failed: ${err.message}`);
  }
}

/** The file or folder written last by Save or Export all, selected when the exports folder is opened. */
let lastSaved = null;

async function openExportsFolder(button) {
  button.disabled = true;
  setTimeout(() => (button.disabled = false), 1500);
  try {
    const res = await fetch('api/exports/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: lastSaved }),
    });
    const body = await res.json();
    if (!body.success) throw new Error(body.error);
    setNotifMsg(`Opened ${body.data.folder}${body.data.selected ? ` (${body.data.selected.split(/[\\/]/).pop()} selected)` : ''}. If no window appeared, check the taskbar.`);
  } catch (err) {
    setNotifMsg(`Could not open the exports folder: ${err.message}`);
  }
}

async function saveNotifications() {
  const filters = Object.fromEntries(notifParams());
  try {
    setNotifMsg('Saving…');
    const res = await fetch('api/notifications/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters, format: ui.notifFormat === 'json' ? 'json' : 'csv', filename: safeName(notifFileName()) }),
    });
    const body = await res.json();
    if (!body.success) throw new Error(body.error);
    lastSaved = body.data.path;
    setNotifMsg(`Saved ${int(body.data.rows)} notifications to ${body.data.path}`);
  } catch (err) {
    setNotifMsg(`Save failed: ${err.message}`);
  }
}

/** One file per strategy, all at once, into a new folder under exports/. */
async function exportAllNotifications(button) {
  const filters = Object.fromEntries(notifParams());
  delete filters.deployment;
  const fmt = ui.notifFormat === 'json' ? 'json' : 'csv';
  button.disabled = true;
  try {
    setNotifMsg('Exporting every strategy…');
    const res = await fetch('api/notifications/export-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters, format: fmt }),
    });
    const body = await res.json();
    if (!body.success) throw new Error(body.error);
    const { files, folder, total } = body.data;
    if (folder) lastSaved = folder;
    setNotifMsg(
      files.length
        ? `Saved ${files.length} file${files.length === 1 ? '' : 's'} (${int(total)} notifications, one per strategy) to ${folder}`
        : 'Nothing to export for this market, account and time range.',
    );
  } catch (err) {
    setNotifMsg(`Export failed: ${err.message}`);
  } finally {
    button.disabled = false;
  }
}

async function copyNotificationsApi() {
  const p = notifParams({ format: ui.notifFormat === 'json' ? 'json' : 'csv' });
  const link = new URL(`api/notifications?${p}`, location.href).href;
  try {
    await navigator.clipboard.writeText(link);
    setNotifMsg(`Copied: ${link}`);
  } catch {
    setNotifMsg(link);
  }
}

/* ------------------------------------------------------------------ events */

function bindControls() {
  const paper = $('#optPaper');
  const privacy = $('#optPrivacy');
  const openOnly = $('#optOpenOnly');
  paper.checked = includePaper();
  privacy.checked = ui.privacy;
  openOnly.checked = ui.openOnly;

  paper.addEventListener('change', () => {
    ui.paperMode = paper.checked ? 'on' : 'off';
    persistUi();
    render();
  });
  privacy.addEventListener('change', () => {
    ui.privacy = privacy.checked;
    persistUi();
    render();
  });
  openOnly.addEventListener('change', () => {
    ui.openOnly = openOnly.checked;
    persistUi();
    render();
  });
  let searchTimer;
  $('#setFilter').addEventListener('change', (e) => {
    ui.setFilter = e.target.value;
    persistUi();
    render();
  });
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      ui.search = e.target.value;
      // a new filter starts folded again
      ui.searchOpen.clear();
      ui.searchPosOpen.clear();
      ui.searchStratOpen.clear();
      render();
    }, 150);
  });
  $('#btnSignOut')?.addEventListener('click', signOut);
  // sort buttons are handled via data-action="acct-sort" in handleAction
  const foldAll = (open) => {
    // while filtering, only the accounts on screen
    const ids = ui.search.trim() ? shownAccounts : (lastModel?.accounts || []).map((a) => a.id);
    if (ui.view === 'positions') {
      const { accounts, strats } = posSets();
      for (const id of shownPosAccounts) open ? accounts.add(id) : accounts.delete(id);
      for (const key of shownPosStrats) open ? strats.add(key) : strats.delete(key);
      persistUi();
      render();
      return;
    }
    for (const id of ids) {
      const set = searchHits.has(id) ? ui.searchOpen : ui.openAccounts;
      if (open) set.add(id);
      else set.delete(id);
    }
    persistUi();
    render();
  };
  $('#btnExpandAll').addEventListener('click', () => foldAll(true));
  $('#view').addEventListener('change', (e) => {
    const pick = e.target.closest?.('[data-action="ext-orders-pick"]');
    if (!pick) return;
    const { account: id, sid } = pick.dataset;
    const st = extSidState.get(id);
    if (!st) return;
    st.ordersSel = { ...(st.ordersSel || {}), [sid]: Number(pick.value) };
    loadExtCounter(id, sid, Number(pick.value));
    render();
  });
  $('#view').addEventListener('submit', (e) => {
    broker.onSubmit(e);
    // External SID add form
    const form = e.target.closest('[data-action="ext-sid-submit"]');
    if (form) {
      e.preventDefault();
      e.stopPropagation();
      const id = form.dataset.account;
      const input = form.querySelector('.ext-sid-input');
      const sid = input?.value?.trim();
      if (!sid) return;
      postJSON(`api/accounts/${encodeURIComponent(id)}/external-sids`, { sid })
        .then(() => {
          const s = extSidState.get(id);
          if (s) extSidState.set(id, { ...s, addOpen: false });
          return loadExtSids(id);
        })
        .catch((err) => alert(`Could not add SID: ${err.message}`));
    }
    // External SID cookie save form
    const cookieForm = e.target.closest('[data-action="ext-sid-cookie-save"]');
    if (cookieForm) {
      e.preventDefault();
      e.stopPropagation();
      const id = cookieForm.dataset.account;
      const textarea = cookieForm.querySelector('.ext-sid-cookie-input');
      const cookie = textarea?.value?.trim();
      if (!cookie) return;
      postJSON(`api/accounts/${encodeURIComponent(id)}/external-sids/cookie`, { cookie })
        .then(() => {
          const s = extSidState.get(id);
          if (s) extSidState.set(id, { ...s, cookieOpen: false, hasCookie: true });
          render();
        })
        .catch((err) => alert(`Could not save cookie: ${err.message}`));
    }
  });
  $('#view').addEventListener('change', (e) => {
    reports.onChange(e.target);
    if (e.target.dataset?.action === 'strat-account') {
      const v = e.target.value.trim();
      ui.stratAccount = state.accounts.find((a) => a.name.toLowerCase() === v.toLowerCase())?.id ?? v;
      render();
    }
  });
  $('#posDate').addEventListener('change', (e) => setPosDate(e.target.value));
  $('#posDate').addEventListener('blur', syncPosDate); // a cleared box shows the day on screen again
  $('#posPrev').addEventListener('click', () => stepPosDate(-1));
  $('#posNext').addEventListener('click', () => stepPosDate(1));
  $('#posLive').addEventListener('click', () => setPosDate(null));
  $('#btnCollapseAll').addEventListener('click', () => foldAll(false));
  $('#btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ttdash.theme', next);
    memo.clear();
    render();
  });
  document.querySelectorAll('#typeSwitch [data-type]').forEach((b) => b.addEventListener('click', () => setTypeMode(b.dataset.type)));
  document.querySelectorAll('#marketSwitch [data-market]').forEach((b) =>
    b.addEventListener('click', () => {
      if (ui.marketMode !== b.dataset.market) {
        ui.notif = { ...ui.notif, account: '', deployment: '', type: '' };
        ui.notifFilename = null;
      }
      ui.marketMode = b.dataset.market;
      persistUi();
      memo.clear();
      render();
    }),
  );
  document.querySelectorAll('.tab[data-view]').forEach((t) =>
    t.addEventListener('click', () => {
      // the Reports and Broker Token buttons, pressed again, go back to the tab shown before
      const own = ['reports', 'broker'];
      if (!own.includes(t.dataset.view)) ui.view = t.dataset.view;
      else if (ui.view === t.dataset.view) ui.view = viewBeforeReports;
      else {
        if (!own.includes(ui.view)) viewBeforeReports = ui.view;
        ui.view = t.dataset.view;
      }
      persistUi();
      render();
      window.scrollTo(0, 0);
    }),
  );

  document.addEventListener('click', (ev) => {
    if (ev.target.closest('a[data-stop]')) return;
    const sortTh = ev.target.closest('th[data-sort]');
    if (sortTh) {
      const k = sortTh.dataset.sort;
      ui.sort = ui.sort.key === k ? { key: k, dir: -ui.sort.dir } : { key: k, dir: k === 'pnl' ? -1 : 1 };
      persistUi();
      render();
      return;
    }
    const target = ev.target.closest('[data-action]');
    if (!target) return;
    handleAction(target, ev);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const target = ev.target.closest?.('[data-action="toggle-account"], [data-action="toggle-dep"], [data-action="toggle-pos-account"], [data-action="toggle-pos-strat"]');
    if (!target || ev.target !== target) return;
    ev.preventDefault();
    handleAction(target, ev);
  });

  document.addEventListener('change', (ev) => {
    const sel = ev.target.closest('select[data-notif]');
    if (sel) {
      const k = sel.dataset.notif;
      ui.notif = { ...ui.notif, [k]: sel.value };
      if (k === 'account') ui.notif.deployment = '';
      if (k !== 'range') ui.notif.type = k === 'type' ? sel.value : '';
      ui.notifFilename = null;
      persistUi();
      render();
      return;
    }
    if (ev.target.id === 'notifFormat') {
      ui.notifFormat = ev.target.value;
      persistUi();
    }
    if (ev.target.id === 'importFile' && ev.target.files?.[0]) {
      ev.target.files[0].text().then((text) => {
        $('#importText').value = text;
        $('#importMsg').textContent = `Loaded ${ev.target.files[0].name}. Check the strategy, then click Import.`;
      });
    }
  });
  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'notifFilename') ui.notifFilename = ev.target.value;
  });

  let resizeTimer;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 150);
  });
  setInterval(updateClock, 1000);
  watchUse();
}

function handleAction(target, ev) {
  const action = target.dataset.action;
  if (reports.onAction(action, target.dataset.value)) return;
  if (broker.onAction(action, target.dataset.value)) return;
  if (action === 'refresh-all') return requestRefresh({}, target);
  if (action === 'publish') return publishNow();
  if (action.startsWith('connect-')) {
    ev.stopPropagation();
    const what = { 'connect-start': 'start', 'connect-sync': 'sync', 'connect-off': 'disconnect' }[action];
    return connectAction(target.dataset.account, what, target);
  }
  if (action === 'refresh-account') {
    ev.stopPropagation();
    return refreshAccount(target.dataset.account, null, target);
  }
  if (action === 'acct-sort') {
    ui.accountSort = target.dataset.sort;
    persistUi();
    render();
    return;
  }
  if (action === 'fav-only') {
    ui.favOnly = !ui.favOnly;
    persistUi();
    return render();
  }
  if (action === 'fav-account' || action === 'fav-dep') {
    ev.stopPropagation();
    const set = action === 'fav-account' ? ui.favAccounts : ui.favDeps;
    const id = action === 'fav-account' ? target.dataset.account : target.dataset.key;
    const on = !set.has(id);
    on ? set.add(id) : set.delete(id);
    persistUi();
    fetch('api/favorites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: action === 'fav-account' ? 'account' : 'dep', id, on }) }).catch(() => {});
    return render();
  }
  if (action === 'pause') return setHeld(!held);
  if (action === 'type-all') return setTypeMode('all');
  if (action === 'refresh-dep') {
    ev.stopPropagation();
    return refreshAccount(target.dataset.account, target.dataset.dep, target);
  }
  if (action === 'toggle-section') {
    const key = target.closest('[data-section]').dataset.section;
    ui.sections[key] = !ui.sections[key];
    persistUi();
    return render();
  }
  if (action === 'toggle-account') {
    if (ev.target.closest('button, a') && ev.target.closest('button, a') !== target) return;
    const id = target.dataset.account;
    const set = searchHits.has(id) ? ui.searchOpen : ui.openAccounts;
    set.has(id) ? set.delete(id) : set.add(id);
    persistUi();
    render();
    return;
  }
  if (action === 'toggle-pos-strat') {
    const key = target.dataset.key;
    const { strats } = posSets();
    if (!strats.delete(key)) strats.add(key);
    persistUi();
    return render();
  }
  if (action === 'toggle-pos-account') {
    const id = target.dataset.account;
    const { accounts } = posSets();
    accounts.has(id) ? accounts.delete(id) : accounts.add(id);
    persistUi();
    render();
    return;
  }
  if (action === 'csv') return downloadPositionsExcel();
  if (action === 'pos-live') return setPosDate(null);
  if (action === 'toggle-dep') {
    const key = target.dataset.key;
    ui.expanded.has(key) ? ui.expanded.delete(key) : ui.expanded.add(key);
    persistUi();
    render();
    return;
  }
  if (action === 'notif-for') {
    ev.stopPropagation();
    ui.notif = { ...ui.notif, account: target.dataset.account, deployment: target.dataset.dep, type: '' };
    ui.notifFilename = null;
    ui.view = 'notifications';
    persistUi();
    render();
    document.querySelector('.positions')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (action === 'notif-fetch') {
    target.disabled = true;
    setTimeout(() => (target.disabled = false), 5000);
    return maybeLoadNotifications(true);
  }
  if (action === 'notif-export-toggle') {
    notifExportOpen = !notifExportOpen;
    target.setAttribute('aria-expanded', String(notifExportOpen));
    target.querySelector('.caret')?.classList.toggle('open', notifExportOpen);
    $('#notifExport')?.classList.toggle('open', notifExportOpen);
    return;
  }
  if (action === 'notif-download') return downloadNotifications();
  if (action === 'notif-save') return saveNotifications();
  if (action === 'notif-export-all') return exportAllNotifications(target);
  if (action === 'notif-copy-api') return copyNotificationsApi();
  if (action === 'open-exports') return openExportsFolder(target);
  if (action === 'toggle-leg') {
    const key = target.dataset.key;
    if (!ui.legOpen.delete(key)) ui.legOpen.add(key);
    return render();
  }
  if (action === 'strat-market') {
    ui.stratMarket = target.dataset.value;
    persistUi();
    return render();
  }
  if (action === 'strat-sort') {
    const k = target.dataset.key;
    const numeric = STRAT_COLS.find((c) => c.key === k)?.num;
    ui.stratSort = ui.stratSort.key === k ? { key: k, dir: -ui.stratSort.dir } : { key: k, dir: numeric ? -1 : 1 };
    persistUi();
    return render();
  }
  if (action === 'notif-import') return openImportDialog();
  if (action === 'import-close') return $('#importDialog').close();
  if (action === 'import-run') return runImport(target);

  /* External SID actions */
  if (action === 'ext-sid-open-add') {
    const id = target.dataset.account;
    const s = extSidState.get(id) || { sids: [], loadedAt: 0 };
    extSidState.set(id, { ...s, addOpen: true });
    render();
    return;
  }
  if (action === 'ext-sid-cancel') {
    const id = target.dataset.account;
    const s = extSidState.get(id);
    if (s) extSidState.set(id, { ...s, addOpen: false });
    render();
    return;
  }
  if (action === 'ext-sid-cookie-toggle') {
    ev.stopPropagation();
    const id = target.dataset.account;
    const s = extSidState.get(id) || { sids: [], loadedAt: 0 };
    extSidState.set(id, { ...s, cookieOpen: !s.cookieOpen });
    render();
    return;
  }
  if (action === 'ext-sid-cookie-cancel') {
    ev.stopPropagation();
    const id = target.dataset.account;
    const s = extSidState.get(id);
    if (s) extSidState.set(id, { ...s, cookieOpen: false });
    render();
    return;
  }
  if (action === 'ext-sid-remove') {
    ev.stopPropagation();
    const { account: id, sid } = target.dataset;
    fetch(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(sid)}`, { method: 'DELETE' })
      .then((r) => r.ok ? loadExtSids(id) : r.json().then((j) => { throw new Error(j.error || `HTTP ${r.status}`); }))
      .catch((err) => alert(`Could not remove SID: ${err.message}`));
    return;
  }
  if (action === 'ext-sid-orders') {
    ev.stopPropagation();
    toggleExtOrders(target.dataset.account, target.dataset.sid);
    return;
  }
  if (action === 'ext-sid-fetch') {
    ev.stopPropagation();
    const { account: id, sid } = target.dataset;
    target.disabled = true;
    postJSON(`api/accounts/${encodeURIComponent(id)}/external-sids/${encodeURIComponent(sid)}/fetch`, {})
      .then(() => { setTimeout(() => loadExtSids(id), 1000); })
      .catch((err) => alert(`Could not start fetch: ${err.message}`))
      .finally(() => { target.disabled = false; });
    return;
  }
}

const reports = createReports({
  getJSON, postJSON, hosted: () => Boolean(state?.hosted), money, moneyCompact, pct, tone, esc, int, xlsxBlob, niceTicks, barPath, showTip, hideTip, tipRow, ui, persistUi, render,
  currentMarket, depMarket, typeShown, includePaper, MARKETS,
});

const broker = createBrokerTab({ esc, hosted: () => Boolean(state?.hosted), stamp, render });

bindControls();
poll();
