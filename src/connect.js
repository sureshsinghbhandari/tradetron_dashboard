/**
 * A second, optional connection to Tradetron for one account, through its MCP server: what the Developer
 * API does not give. The person signs in on Tradetron's own page ("Connect account"), the dashboard reads
 *   - each strategy's order records and engine log of the last 24 hours: the real orders of a position, and
 *   - Tradetron's own daily P&L of past days, which replaces what the dashboard saved for them, and
 *   - its reports export, for the orders of days before (all positions with their price and time).
 *
 * Only on this PC, only for accounts with "connect": true in accounts.json, and only the reading tools
 * below and the export are ever called. The sign-in itself could do more (the server also offers tools that change
 * strategies), so it is held only until one read has succeeded, then revoked and forgotten; what was read stays.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { parseTable } from './import-history.js';
import { writeFileAtomic } from './notifications.js';
import { dateIn, isTradingDay } from './positions.js';

const MCP = 'https://mcp.tradetron.tech/mcp';
const AUTH = 'https://auth.tradetron.tech/realms/tradetron-prod';
const ORDERS_TOOL = 'tt_get_strategy_notifications';
const PNL_TOOL = 'tt_strategy_performance';
const EXPORT_TOOL = 'tt_export_reports';
const EXPORT_LINK = 'https://mcp.tradetron.tech/exports/';
const LIST_TOOL = 'tt_get_my_deployed_strategies';
const ALLOWED = new Set([ORDERS_TOOL, PNL_TOOL, EXPORT_TOOL, LIST_TOOL]);

const b64 = (buf) => buf.toString('base64url');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

async function json(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`Tradetron's sign-in answered ${res.status}: ${text.slice(0, 200)}`), { signedOut: /invalid_grant/.test(text) });
  return JSON.parse(text);
}

/** Who signed in, as Tradetron's sign-in names them; null if it does not say. */
function loginOf(idToken) {
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    return claims.email || claims.preferred_username || null;
  } catch {
    return null;
  }
}

const tokenRequest = (params) =>
  json(`${AUTH}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });

/** The little of MCP's HTTP transport this needs. call() answers with the tool's own JSON. */
async function mcpSession(token) {
  let session = null;
  let id = 0;
  async function send(method, params, notification = false) {
    const message = { jsonrpc: '2.0', method, params, ...(notification ? {} : { id: ++id }) };
    const res = await fetch(MCP, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(120_000),
    });
    session = res.headers.get('mcp-session-id') || session;
    const body = await res.text();
    if (!res.ok) throw new Error(`Tradetron answered ${res.status}: ${body.slice(0, 200)}`);
    if (notification) return null;
    const events = res.headers.get('content-type')?.includes('text/event-stream')
      ? body.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
      : [JSON.parse(body)];
    const answer = events.find((e) => e.id === message.id);
    if (!answer || answer.error) throw new Error(answer?.error?.message || 'Tradetron did not answer.');
    return answer.result;
  }
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tradetron-dashboard', version: '1.0' } });
  await send('notifications/initialized', {}, true);
  return {
    async call(name, args) {
      if (!ALLOWED.has(name)) throw new Error(`${name} is not a tool this dashboard may call.`);
      const result = await send('tools/call', { name, arguments: args });
      const text = result?.content?.find((c) => c.type === 'text')?.text || '';
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(text.slice(0, 200) || 'Tradetron sent nothing back.');
      }
      if (result.isError || body.ok === false) throw new Error(String(body.error?.message || body.error || text).slice(0, 200));
      return body;
    },
  };
}

/** Tradetron's page that signs the browser out, so another account can sign in (it asks to confirm). */
export const SIGN_OUT = `${AUTH}/protocol/openid-connect/logout`;

/* ---------------------------------------------------------------- orders */

/** "… Strategy 123, Repair Once (98481010) Taking position NIFTY 50" */
const CONDITION = /Strategy (\d+), ([A-Za-z][A-Za-z ]*?) \(\d+\) (?:Taking|Exiting) position/;

/**
 * The orders in one strategy's timeline: [{ at, instrument, qty (negative = sell), price, cond }].
 * The condition is the engine's line of the same moment, where it wrote one.
 */
export function ordersOfTimeline(timeline, depId) {
  const conditions = [];
  for (const row of timeline || []) {
    const hit = row.source === 'engine_log' && CONDITION.exec(row.message || '');
    if (hit && hit[1] === String(depId)) conditions.push({ t: Date.parse(row.at), cond: hit[2] });
  }
  return (timeline || [])
    .filter((r) => r.source !== 'engine_log' && r.instrument && Number(r.quantity) && r.price != null && !/reject|cancel|fail/i.test(r.status || ''))
    .map((r) => {
      const t = Date.parse(r.at);
      const near = conditions.filter((c) => Math.abs(c.t - t) <= 3000).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
      return { at: new Date(t).toISOString(), instrument: r.instrument, qty: Number(r.quantity), price: Number(r.price), cond: near?.cond || null };
    });
}

/** Adds orders to the ones kept: the same order read again (or later from the positions feed) is not added twice. */
export function mergeOrders(kept, fresh) {
  const out = [...kept];
  for (const o of fresh) {
    const same = out.find((k) => k.instrument === o.instrument && k.qty === o.qty && Math.abs(k.price - o.price) < 0.001 && Math.abs(Date.parse(k.at) - Date.parse(o.at)) <= 60_000);
    if (!same) out.push(o);
    else if (!same.cond && o.cond) same.cond = o.cond;
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : 1));
}

/**
 * One instrument's orders of one day, as the page shows a position's orders. Where the engine wrote no line,
 * an order from flat is the entry and one back to flat the exit; anything else has no condition.
 */
export function legOrdersOf(orders) {
  let net = 0;
  return orders.map((o) => {
    const before = net;
    net += o.qty;
    // the engine's line names no instrument: when one leg closes as another opens, its "Exit" is not this one's
    const opening = before === 0 || Math.sign(o.qty) === Math.sign(before);
    const logged = o.cond === (opening ? 'Exit' : 'Entry') ? null : o.cond;
    const cond = logged || (before === 0 ? 'Entry' : net === 0 ? 'Exit' : '—');
    return { at: o.at, cond: cond.toUpperCase(), side: o.qty < 0 ? 'SELL' : 'BUY', qty: Math.abs(o.qty), price: o.price };
  });
}

/* ---------------------------------------------------------------- the export */

/** One file of a zip, as text; null if it is not in it. */
export function unzip(buf, wanted) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('The export is not a zip file.');
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const [method, size, nameLength, extra, comment, local] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 20), buf.readUInt16LE(at + 28), buf.readUInt16LE(at + 30), buf.readUInt16LE(at + 32), buf.readUInt32LE(at + 42)];
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    if (name === wanted || name.endsWith(`/${wanted}`)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    at += 46 + nameLength + extra + comment;
  }
  return null;
}

/** positions.csv of an export: { deployment id: [order] }. A row of quantity 0 filled nothing. */
export function ordersOfExport(csv) {
  const [head, ...rows] = parseTable(csv || '');
  const column = (name) => (head || []).indexOf(name);
  const [dep, created, instrument, quantity, price, status] = ['deployment_id', 'created', 'Instrument', 'quantity', 'price', 'status'].map(column);
  if ([dep, created, instrument, quantity, price].includes(-1)) throw new Error('The export is not in the expected form.');
  const out = {};
  for (const r of rows) {
    const t = Date.parse(`${String(r[created]).replace(' ', 'T')}Z`);
    const qty = Number(r[quantity]);
    if (!Number.isFinite(t) || !qty || !r[instrument] || /reject|cancel|fail/i.test(r[status] || '')) continue;
    (out[r[dep]] ??= []).push({ at: new Date(t).toISOString(), instrument: r[instrument], qty, price: Number(r[price]), cond: null });
  }
  return out;
}

/** The export's orders are complete for its days: they replace the ones kept, taking over their conditions. */
export function withExported(kept, exported) {
  const rest = [...kept];
  const out = exported.map((o) => {
    const i = rest.findIndex((k) => k.instrument === o.instrument && k.qty === o.qty && Math.abs(k.price - o.price) < 0.001 && Math.abs(Date.parse(k.at) - Date.parse(o.at)) <= 60_000);
    return i < 0 ? o : { ...o, cond: rest.splice(i, 1)[0].cond };
  });
  return [...out, ...rest].sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** "OPTIDX_NIFTY_29DEC2026_CE_25200" as the page's position rows are named. */
const exchangeOf = (instrument) => (/_(NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY)_/.test(instrument) ? 'NFO' : /_(SENSEX|BANKEX)_/.test(instrument) ? 'BFO' : null);

/** One day's orders as the page's position rows: one row per instrument. */
export function legsOfOrders(orders) {
  return [...new Set(orders.map((o) => o.instrument))].map((instrument) => {
    const list = orders.filter((o) => o.instrument === instrument);
    const net = list.reduce((sum, o) => sum + o.qty, 0);
    return {
      symbol: instrument,
      exchange: exchangeOf(instrument),
      side: net ? (net > 0 ? 'BUY' : 'SELL') : null,
      qty: Math.abs(net),
      entryPrice: null,
      exitPrice: null,
      ltp: null,
      // closed: what was bought and sold gives the P&L; still open: unknown without a last price
      pnl: net ? null : Math.round(-list.reduce((sum, o) => sum + o.qty * o.price, 0) * 100) / 100,
      status: net ? 'open' : 'closed',
      entryTime: null,
      exitTime: null,
    };
  });
}

/* ---------------------------------------------------------------- the connection */

export class Connect {
  /**
   * dir: the data folder. redirect: this dashboard's own /connect/callback address. ledger: the reports' ledger.
   * deployments(accountId): the account's strategies [{ id, name, currency, type, capital, isPaper, zone, sessions }].
   */
  constructor({ dir, redirect, ledger, deployments }) {
    this.file = path.join(dir, 'connections.json');
    this.ordersDir = path.join(dir, 'orders');
    this.redirect = redirect;
    this.ledger = ledger;
    this.deployments = deployments;
    this.saved = {}; // account id -> { clientId, refreshToken, connectedAt }
    this.orders = new Map(); // account id -> { deployment id: [order] }
    this.states = new Map(); // account id -> { syncing, lastSync, error, reportedOn }
    this.pending = new Map(); // state -> { accountId, clientId, verifier, at }
    this.client = null; // { id, redirect } registered in this run
  }

  async load(accountIds) {
    try {
      this.saved = JSON.parse(await readFile(this.file, 'utf8')).accounts || {};
    } catch {
      this.saved = {};
    }
    for (const id of accountIds) {
      try {
        this.orders.set(id, JSON.parse(await readFile(path.join(this.ordersDir, `${id}.json`), 'utf8')));
      } catch {
        // none yet
      }
    }
  }

  async persist() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify({ accounts: this.saved }, null, 1));
  }

  state(accountId) {
    let s = this.states.get(accountId);
    if (!s) this.states.set(accountId, (s = { syncing: null, lastSync: 0, error: null, reportedOn: null, note: null }));
    return s;
  }

  status(accountId) {
    const s = this.state(accountId);
    return {
      connected: Boolean(this.saved[accountId]?.refreshToken), // a sign-in is held: a read is under way or to be retried
      fetchedAt: this.saved[accountId]?.fetchedAt || null,
      syncing: Boolean(s.syncing),
      lastSync: s.lastSync ? new Date(s.lastSync).toISOString() : null,
      note: s.note || this.saved[accountId]?.note || null,
      error: s.error,
    };
  }

  /** Registers with Tradetron (once a run) and returns the address the person signs in at. */
  async begin(accountId) {
    if (!this.client) {
      const made = await json(`${AUTH}/clients-registrations/openid-connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'tradetron-dashboard',
          redirect_uris: [this.redirect],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      this.client = { id: made.client_id };
    }
    const state = b64(randomBytes(24));
    const verifier = b64(randomBytes(32));
    for (const [key, p] of this.pending) if (Date.now() - p.at > 30 * 60_000) this.pending.delete(key);
    this.pending.set(state, { accountId, clientId: this.client.id, verifier, at: Date.now() });
    return `${AUTH}/protocol/openid-connect/auth?${new URLSearchParams({
      response_type: 'code',
      client_id: this.client.id,
      redirect_uri: this.redirect,
      scope: 'openid offline_access',
      state,
      code_challenge: b64(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      resource: 'https://mcp.tradetron.tech',
      prompt: 'login', // never silently the account the browser is already signed in to
    })}`;
  }

  /**
   * Tradetron sent the browser back. Keeps the sign-in only if it really is this account's. Returns the account id
   * and signOut, the address the browser goes to next: it ends the browser's Tradetron session, or signing in to
   * the next account is refused ("already authenticated as different user"). The lasting sign-in asked for
   * (offline_access) is separate and stays. A refusal carries signOut too, so the right account can be tried.
   */
  async finish(params) {
    const wanted = this.pending.get(params.get('state') || '');
    if (!wanted) throw fail('This sign-in was not started here, or is too old. Click Connect again.');
    this.pending.delete(params.get('state'));
    if (!params.get('code')) throw fail(`Tradetron did not sign you in (${params.get('error') || 'no code'}).`);
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      client_id: wanted.clientId,
      code: params.get('code'),
      redirect_uri: this.redirect,
      code_verifier: wanted.verifier,
    });
    const signOut = tokens.id_token ? `${SIGN_OUT}?${new URLSearchParams({ id_token_hint: tokens.id_token })}` : SIGN_OUT;
    try {
      await this.keep(wanted, tokens);
    } catch (err) {
      throw Object.assign(err, { signOut });
    }
    return { accountId: wanted.accountId, signOut };
  }

  async keep(wanted, tokens) {
    if (!tokens.refresh_token) throw fail('Tradetron gave no lasting sign-in.', 502);
    // Tradetron only answers about your own strategies: a sign-in to another login fails here. Asked about
    // the strategies on the account now: one removed since is unknown to Tradetron, whoever signs in.
    const all = this.deployments(wanted.accountId);
    const current = all.filter((d) => !d.removed);
    if (!current.length) throw fail('No strategy of this account is known yet. Refresh the account, then Connect.');
    const mcp = await mcpSession(tokens.access_token);
    let refused = null;
    for (const d of current) {
      try {
        await mcp.call(PNL_TOOL, { strategy_id: Number(d.id) });
        refused = null;
        break;
      } catch (err) {
        refused = { id: d.id, message: err.message };
      }
    }
    if (refused) {
      // a second opinion: the login's own list of deployments, which also says what it does have
      const listed = await mcp.call(LIST_TOOL, {}).then(JSON.stringify, () => null);
      const ids = current.map((d) => String(d.id));
      if (!ids.some((id) => new RegExp(`(?<!\\d)${id}(?!\\d)`).test(listed || ''))) {
        const who = loginOf(tokens.id_token);
        const saw = listed === null ? '' : ` Tradetron's strategy list for that login has none of ${ids.join(', ')}.`;
        throw fail(`${who ? `You signed in as ${who}. ` : ''}That Tradetron login does not have this account's strategy ${refused.id}, so it was not kept. Sign in with this account.${saw} (${refused.message})`);
      }
    }
    this.saved[wanted.accountId] = { clientId: wanted.clientId, refreshToken: tokens.refresh_token, connectedAt: new Date().toISOString() };
    await this.persist();
    Object.assign(this.state(wanted.accountId), { error: null, lastSync: 0, reportedOn: null });
    this.sync(wanted.accountId).catch(() => {});
  }

  async disconnect(accountId) {
    delete this.saved[accountId];
    this.states.delete(accountId);
    await this.persist();
  }

  /** Everything has been read: the sign-in is revoked and forgotten. What was read stays. */
  async release(accountId, note) {
    const saved = this.saved[accountId];
    if (!saved?.refreshToken) return;
    this.saved[accountId] = { fetchedAt: new Date().toISOString(), note };
    await this.persist();
    await fetch(SIGN_OUT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: saved.clientId, refresh_token: saved.refreshToken }),
      signal: AbortSignal.timeout(15_000),
    }).catch((err) => console.error(`[connect] ${accountId}: sign-out: ${err.message}`));
  }

  async token(accountId) {
    const saved = this.saved[accountId];
    let tokens;
    try {
      tokens = await tokenRequest({ grant_type: 'refresh_token', client_id: saved.clientId, refresh_token: saved.refreshToken });
    } catch (err) {
      if (!err.signedOut) throw err;
      delete this.saved[accountId];
      await this.persist();
      throw new Error('The sign-in has run out. Click Connect again.');
    }
    if (tokens.refresh_token && tokens.refresh_token !== saved.refreshToken) {
      saved.refreshToken = tokens.refresh_token;
      await this.persist();
    }
    return tokens.access_token;
  }

  /** Reads orders (and, once a day or when asked, past P&L). One run at a time per account; errors land in status(). */
  sync(accountId, { pnl = false } = {}) {
    const s = this.state(accountId);
    if (!this.saved[accountId]?.refreshToken) return Promise.resolve();
    s.syncing ||= this.run(accountId, s, pnl)
      .then(() => {
        s.error = null;
        return this.release(accountId, s.note);
      })
      .catch((err) => {
        s.error = err.message;
        console.error(`[connect] ${accountId}: ${err.message}`);
      })
      .finally(() => {
        s.syncing = null;
        s.lastSync = Date.now();
      });
    return s.syncing;
  }

  async run(accountId, s, wantPnl) {
    const mcp = await mcpSession(await this.token(accountId));
    const list = this.deployments(accountId);
    const orders = this.orders.get(accountId) || {};
    const problems = [];
    let found = 0;
    let days = 0;
    let unreported = 0; // strategies Tradetron has no reports for yet: not an error, but said
    const today = dateIn('Asia/Kolkata'); // the daily figures are complete up to yesterday in India
    const readPnl = wantPnl || s.reportedOn !== today;
    for (const d of list) {
      if (!d.removed) try {
        const answer = await mcp.call(ORDERS_TOOL, { strategy_id: Number(d.id), window_minutes: 1440 });
        const fresh = ordersOfTimeline(answer.timeline, d.id);
        found += fresh.length;
        if (fresh.length) orders[d.id] = mergeOrders(orders[d.id] || [], fresh);
      } catch (err) {
        problems.push(`orders of ${d.id}: ${err.message}`);
      }
      if (!readPnl) continue;
      try {
        const yesterday = dateIn(d.zone, Date.now() - 86_400_000);
        const from = dateIn('UTC', Date.now() - 365 * 86_400_000);
        const answer = await mcp.call(PNL_TOOL, { strategy_id: Number(d.id), from_date: from, to_date: yesterday });
        for (const day of answer.metrics?.daily || []) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !Number.isFinite(day.pnl) || day.date > yesterday) continue;
          if (day.pnl === 0 && !isTradingDay(d.sessions, day.date)) continue;
          if (this.ledger.putReported(accountId, day.date, d, day.pnl, d.capital ?? null)) days += 1;
        }
      } catch (err) {
        // a strategy removed long ago is no longer readable at all: what is saved of it stays, nothing to report
        if (/reports are not yet available/i.test(err.message)) unreported += 1;
        else if (!(d.removed && /isn't a deployment/i.test(err.message))) problems.push(`past P&L of ${d.id}: ${err.message}`);
      }
    }
    // the orders of days before, from the export: all of them once, afterwards from the last time on
    const saved = this.saved[accountId];
    let older = 0;
    if (saved && (wantPnl || saved.ordersTo !== dateIn('UTC'))) {
      try {
        const to = dateIn('UTC');
        const days = Object.keys(this.ledger.account(accountId).days).sort();
        const from = saved.ordersTo ? dateIn('UTC', Date.parse(saved.ordersTo) - 86_400_000) : days[0] || to;
        const exported = await this.exportOrders(mcp, from, to);
        for (const [id, list] of Object.entries(exported)) {
          older += list.length;
          orders[id] = withExported(orders[id] || [], list);
        }
        saved.ordersTo = to;
        await this.persist();
      } catch (err) {
        problems.push(`older orders: ${err.message}`);
      }
    }
    this.orders.set(accountId, orders);
    await mkdir(this.ordersDir, { recursive: true });
    await writeFileAtomic(path.join(this.ordersDir, `${accountId}.json`), JSON.stringify(orders));
    if (days) await this.ledger.write(accountId);
    if (readPnl && !problems.length) s.reportedOn = today;
    s.note = `${found} order${found === 1 ? '' : 's'} in the last 24 hours${older ? `, ${older} from the export` : ''}${readPnl ? `, ${days} past day${days === 1 ? '' : 's'} corrected` : ''}${unreported ? `; Tradetron has no past reports yet for ${unreported} strateg${unreported === 1 ? 'y' : 'ies'}` : ''}`;
    if (problems.length) throw new Error(problems.slice(0, 3).join('; '));
  }

  async exportOrders(mcp, from, to) {
    const answer = await mcp.call(EXPORT_TOOL, { from_date: from, to_date: to });
    const link = String(answer.data?.download_url || answer.download_url || '');
    if (!link.startsWith(EXPORT_LINK)) throw new Error('Tradetron gave no download link.');
    const res = await fetch(link, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`The export could not be downloaded (${res.status}).`);
    return ordersOfExport(unzip(Buffer.from(await res.arrayBuffer()), 'positions.csv'));
  }

  /** The dates an account has orders on, in its strategies' time zones. */
  dates(accountId, deployments) {
    const found = new Set();
    for (const d of deployments) for (const o of this.orders.get(accountId)?.[d.id] || []) found.add(dateIn(d.zone, Date.parse(o.at)));
    return found;
  }

  /**
   * A past day's strategies with what the orders tell added: the positions the dashboard saved none of
   * (also whole strategies, on days it was not running), and Tradetron's orders under the ones it has.
   */
  dayView(accountId, date, saved, known) {
    const out = new Map(saved.map((d) => [String(d.id), d]));
    const ledger = this.ledger.account(accountId).days[date] || {};
    for (const info of known) {
      const mine = (this.orders.get(accountId)?.[info.id] || []).filter((o) => dateIn(info.zone, Date.parse(o.at)) === date);
      if (!mine.length) continue;
      const old = out.get(info.id);
      const legs = [...(old?.positions?.legs || [])];
      const have = new Set(legs.map((l) => l.symbol));
      legs.push(...legsOfOrders(mine.filter((o) => !have.has(o.instrument))));
      const open = legs.filter((l) => l.status === 'open').length;
      const base = old || {
        id: info.id,
        name: info.name,
        type: info.type,
        currency: info.currency,
        isPaper: info.isPaper,
        capital: ledger[info.id]?.[1] ?? info.capital,
        pnl: ledger[info.id]?.[0] ?? (legs.every((l) => l.pnl != null) ? Math.round(legs.reduce((sum, l) => sum + l.pnl, 0) * 100) / 100 : null),
        openPositions: open,
        totalPositions: legs.length,
        month: null,
      };
      const positions = old?.positions || { fetchedAt: null, error: null, recognised: true, hidden: false, locked: false, kept: false, asOf: null, saved: false };
      const view = { ...base, positions: { ...positions, legs, asOf: positions.asOf || `${date}T12:00:00.000Z` } };
      out.set(info.id, this.withOrders(accountId, view, info.zone));
    }
    // Tradetron's report of the day wins over the P&L the dashboard saved
    return [...out.values()].map((d) => (ledger[d.id]?.[3] === 2 ? { ...d, pnl: ledger[d.id][0] } : d));
  }

  /**
   * Today's view of one deployment. Where Tradetron shares none of its positions (a login set to the other
   * region), they are built from today's orders; either way those orders go under the positions.
   */
  today(accountId, deployment, zone) {
    const p = deployment.positions;
    if (p && !p.locked && p.legs?.length) return this.withOrders(accountId, deployment, zone);
    const day = dateIn(zone);
    const mine = (this.orders.get(accountId)?.[deployment.id] || []).filter((o) => dateIn(zone, Date.parse(o.at)) === day);
    if (!mine.length) return this.withOrders(accountId, deployment, zone);
    const positions = { error: null, hidden: false, kept: false, saved: false, ...p, legs: legsOfOrders(mine), locked: false, recognised: true, fromOrders: true, fetchedAt: new Date(this.state(accountId).lastSync || Date.now()).toISOString(), asOf: null };
    return this.withOrders(accountId, { ...deployment, positions }, zone);
  }

  /** The positions of one deployment with Tradetron's own orders in place of the worked-out ones, where known. */
  withOrders(accountId, deployment, zone) {
    const all = this.orders.get(accountId)?.[deployment.id];
    const p = deployment.positions;
    if (!all?.length || !p?.legs?.length) return deployment;
    const day = dateIn(zone, Date.parse(p.asOf || p.fetchedAt || '') || Date.now());
    const legs = p.legs.map((l) => {
      const mine = all.filter((o) => o.instrument === l.symbol && dateIn(zone, Date.parse(o.at)) === day);
      return mine.length ? { ...l, trace: { orders: legOrdersOf(mine), reported: true } } : l;
    });
    return { ...deployment, positions: { ...p, legs } };
  }
}
