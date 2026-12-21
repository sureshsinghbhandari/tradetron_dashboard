/**
 * Live prices straight from a broker, for this PC only: Tradier for US option legs, Kotak Neo for
 * India. Read-only (market data, never orders). The broker details sit in brokers.local.json, which
 * is gitignored; nothing here logs in with a password. Prices are a second opinion next to the
 * `ltp` Tradetron reports: if a broker can't be reached or a symbol can't be matched, nothing is shown.
 */
import { readFile } from 'node:fs/promises';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const year = (y) => (y < 100 ? 2000 + y : y);

function parseDate(tok) {
  let m;
  if ((m = /^(\d{1,2})([A-Za-z]{3})(\d{2}|\d{4})$/.exec(tok))) {
    const mon = MONTHS.indexOf(m[2].toUpperCase());
    return mon < 0 ? null : iso(year(+m[3]), mon + 1, +m[1]);
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(tok))) return tok;
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(tok))) return iso(year(+m[3]), +m[1], +m[2]);
  return null;
}

/**
 * "NIFTY 29DEC26 24500 CE", "SPY 2025-08-15 450 PUT" or an OCC symbol ("SPY250815C00450000") as
 * { underlying, expiry: 'YYYY-MM-DD', strike, type: 'C'|'P' }. Null when it isn't an option.
 */
export function parseOption(symbol) {
  const s = String(symbol || '').trim();
  const occ = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(s.replace(/\s+/g, ''));
  if (occ) return { underlying: occ[1], expiry: iso(2000 + +occ[2], +occ[3], +occ[4]), strike: +occ[6] / 1000, type: occ[5] };
  // Tradetron's own names: OPTIDX_NIFTY_29DEC2026_PE_25700, OPTIDX_SPX_21DEC2026_CE_7345
  const tt = /^OPT[A-Z]*_([A-Za-z0-9&.-]+)_(\d{1,2})([A-Za-z]{3})(\d{4})_(CE|PE)_(\d+(?:\.\d+)?)$/.exec(s);
  if (tt) {
    const expiry = parseDate(`${tt[2]}${tt[3]}${tt[4]}`);
    if (expiry) return { underlying: tt[1].toUpperCase(), expiry, strike: +tt[6], type: tt[5] === 'CE' ? 'C' : 'P' };
  }
  const toks = s.split(/\s+/);
  if (toks.length < 4) return null;
  const type = { C: 'C', CE: 'C', CALL: 'C', P: 'P', PE: 'P', PUT: 'P' }[toks[toks.length - 1].toUpperCase()];
  const strike = Number(toks[toks.length - 2].replace(/,/g, ''));
  const expiry = toks.slice(1, -2).map(parseDate).find(Boolean);
  if (!type || !Number.isFinite(strike) || !expiry || !/^[A-Za-z0-9&.-]+$/.test(toks[0])) return null;
  return { underlying: toks[0].toUpperCase(), expiry, strike, type };
}

// Index options that Tradier lists under a second root for weekly / daily expiries: SPX monthly is SPX, the rest SPXW.
// Both are asked for; Tradier answers only the one that exists.
const TRADIER_ALT_ROOT = { SPX: 'SPXW', NDX: 'NDXP', RUT: 'RUTW' };
export function occSymbols(o) {
  const base = occSymbol(o);
  const alt = TRADIER_ALT_ROOT[o.underlying];
  return alt ? [base, alt + base.slice(o.underlying.length)] : [base];
}

export const occSymbol = (o) =>
  `${o.underlying}${o.expiry.slice(2, 4)}${o.expiry.slice(5, 7)}${o.expiry.slice(8, 10)}${o.type}${String(Math.round(o.strike * 1000)).padStart(8, '0')}`;

const number = (v) => {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : v;
  return Number.isFinite(n) ? n : null;
};

async function getJson(fetchImpl, url, init, label) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new Error(`${label}: could not connect (${err.cause?.code || err.message})`);
  }
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${label}: the answer was not JSON`);
  }
}

/* ------------------------------------------------------------------ Tradier */

export class TradierProvider {
  constructor({ token, sandbox = false }, fetchImpl = fetch) {
    this.name = 'Tradier';
    this.token = token;
    this.base = sandbox ? 'https://sandbox.tradier.com/v1' : 'https://api.tradier.com/v1';
    this.fetch = fetchImpl;
  }

  /** @param {string[]} symbols leg symbols or plain underlyings. @returns Map(symbol -> {price,bid,ask}) */
  async quote(symbols) {
    const wanted = new Map(); // tradier symbol -> [the symbols asked for]
    for (const s of symbols) {
      const o = parseOption(s);
      const keys = o ? occSymbols(o) : /^[A-Z.]{1,6}$/.test(s) ? [s] : [];
      for (const key of keys) wanted.set(key, [...(wanted.get(key) || []), s]);
    }
    const out = new Map();
    const keys = [...wanted.keys()];
    for (let i = 0; i < keys.length; i += 100) {
      const body = new URLSearchParams({ symbols: keys.slice(i, i + 100).join(',') });
      const json = await getJson(
        this.fetch,
        `${this.base}/markets/quotes`,
        { method: 'POST', headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body },
        'Tradier',
      );
      const q = json?.quotes?.quote;
      for (const row of Array.isArray(q) ? q : q ? [q] : []) {
        const bid = number(row.bid);
        const ask = number(row.ask);
        const last = number(row.last);
        const mid = bid > 0 && ask > 0 ? Math.round(((bid + ask) / 2) * 100) / 100 : null;
        const price = last > 0 ? last : mid;
        if (price == null) continue;
        for (const s of wanted.get(row.symbol) || []) out.set(s, { price, bid, ask });
      }
    }
    return out;
  }
}

/* ------------------------------------------------------------------ Kotak Neo */

// Index tokens in the NSE cash segment as Kotak lists them: change them in brokers.local.json if yours differ.
const DEFAULT_INDEX = { NIFTY: 'nse_cm|Nifty 50', BANKNIFTY: 'nse_cm|Nifty Bank', FINNIFTY: 'nse_cm|Nifty Fin Service', MIDCPNIFTY: 'nse_cm|NIFTY MID SELECT' };
const KOTAK_EPOCH = 315_532_800; // nse_fo counts expiries in seconds from 1980-01-01 (checked against a working Kotak integration)

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines.shift().split(',').map((h) => h.trim().replace(/;$/, '').toLowerCase());
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [head[i], v.trim()])));
}

const dayOf = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
const nearDays = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 86_400_000 * 1.01;

export class KotakProvider {
  /**
   * baseUrl: the address Kotak's login answered with, typed in; or baseUrlFrom: a local address that tells it
   * (the trading app's /api/kotak-session/base-url). This never logs in to Kotak: a second login would end the live session.
   */
  constructor({ consumerKey, baseUrl, baseUrlFrom, indexTokens = {}, segment = 'nse_fo' }, fetchImpl = fetch) {
    this.name = 'Kotak';
    this.key = consumerKey;
    this.fixedBase = String(baseUrl || '').replace(/\/+$/, '');
    this.baseFrom = baseUrlFrom || null;
    this.baseAt = 0;
    this.cachedBase = null;
    this.index = { ...DEFAULT_INDEX, ...indexTokens };
    this.segment = segment;
    this.fetch = fetchImpl;
    this.master = null; // { day, rows }
  }

  /**
   * The address to call. From baseUrlFrom it is re-read every minute, since a new login can change it; when that
   * cannot answer (the trading app is off or has no session) the typed-in baseUrl is the fallback.
   */
  async baseUrl() {
    if (!this.baseFrom) {
      if (this.fixedBase) return this.fixedBase;
      throw new Error('Kotak: no baseUrl or baseUrlFrom set');
    }
    if (this.cachedBase && Date.now() - this.baseAt < 60_000) return this.cachedBase;
    try {
      const u = new URL(this.baseFrom);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('Kotak: baseUrlFrom must be a local address');
      const json = await getJson(this.fetch, this.baseFrom, {}, 'Kotak base address');
      if (!json?.baseUrl) throw new Error('Kotak: the trading app has no live Kotak session yet, so there is no address to use');
      this.cachedBase = String(json.baseUrl).replace(/\/+$/, '');
      this.baseAt = Date.now();
      return this.cachedBase;
    } catch (err) {
      if (this.fixedBase) return this.fixedBase;
      throw err;
    }
  }

  headers() {
    return { Authorization: this.key, Accept: 'application/json' };
  }

  async loadMaster() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.master?.day === today) return this.master.rows;
    const base = await this.baseUrl();
    const paths = await getJson(this.fetch, `${base}/script-details/1.0/masterscrip/file-paths`, { headers: this.headers() }, 'Kotak scrip master');
    const list = paths.data?.filesPaths ?? paths.filesPaths ?? [];
    const url = list.find((u) => String(u).replace(/\/+$/, '').split('/').pop().toLowerCase().startsWith(this.segment));
    if (!url) throw new Error(`Kotak scrip master: no ${this.segment} file listed`);
    let res;
    try {
      res = await this.fetch(url, { signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      throw new Error(`Kotak scrip master: could not download (${err.message})`);
    }
    if (!res.ok) throw new Error(`Kotak scrip master: HTTP ${res.status}`);
    const rows = parseCsv(await res.text()).filter((r) => r.poptiontype === 'CE' || r.poptiontype === 'PE');
    this.master = { day: today, rows };
    return rows;
  }

  /** Finds the contract in the scrip master: same underlying, type, strike (as is or in paise) and expiry. */
  resolve(rows, o) {
    const type = o.type === 'C' ? 'CE' : 'PE';
    return rows.find((r) => {
      if ((r.psymbolname || '').toUpperCase() !== o.underlying || r.poptiontype !== type) return false;
      const strike = number(r['dstrikeprice']);
      if (strike !== o.strike && strike !== o.strike * 100) return false;
      const exp = number(r.lexpirydate);
      return exp != null && (nearDays(dayOf(exp + KOTAK_EPOCH), o.expiry) || nearDays(dayOf(exp), o.expiry));
    });
  }

  async quote(symbols) {
    const wanted = new Map(); // "segment|token" -> [symbols]
    let rows = null;
    for (const s of symbols) {
      const o = parseOption(s);
      let key = null;
      if (o) {
        rows ??= await this.loadMaster();
        const r = this.resolve(rows, o);
        if (r) key = `${this.segment}|${r.psymbol}`;
      } else if (this.index[String(s).toUpperCase()]) {
        key = this.index[String(s).toUpperCase()];
      }
      if (key) wanted.set(key, [...(wanted.get(key) || []), s]);
    }
    const out = new Map();
    const keys = [...wanted.keys()];
    const base = keys.length ? await this.baseUrl() : null;
    for (let i = 0; i < keys.length; i += 50) {
      const part = keys.slice(i, i + 50);
      const list_ = part.map((k) => encodeURIComponent(k).replace(/%7C/gi, '|')).join(',');
      const json = await getJson(this.fetch, `${base}/script-details/1.0/quotes/neosymbol/${list_}/ltp`, { headers: this.headers() }, 'Kotak quotes');
      const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
      list.forEach((row, at) => {
        const price = number(row.ltp);
        if (price == null || price <= 0) return;
        // by token or name; failing that by position (Kotak answers in the order asked) when the counts agree
        const key = part.find((k) => k.split('|')[1] === String(row.exchange_token) || k.split('|')[1].toLowerCase() === String(row.display_symbol || '').toLowerCase()) || (list.length === part.length ? part[at] : null);
        for (const s of wanted.get(key) || []) out.set(s, { price });
      });
    }
    return out;
  }
}

/* ------------------------------------------------------------------ the service */

/**
 * Remembers what pages have asked for and keeps those prices fresh: a request that finds the prices
 * older than minGapMs starts one background read per market. Nothing is read when nobody asks.
 */
export class QuoteService {
  constructor({ us = null, india = null, minGapMs = 10_000, keepMs = 120_000, now = Date.now } = {}) {
    this.providers = { USD: us, INR: india };
    this.minGapMs = minGapMs;
    this.keepMs = keepMs;
    this.now = now;
    this.wanted = { USD: new Map(), INR: new Map() }; // symbol -> last asked
    this.prices = { USD: new Map(), INR: new Map() }; // symbol -> {price,bid,ask,at}
    this.state = { USD: { at: 0, busy: null, error: null }, INR: { at: 0, busy: null, error: null } };
  }

  enabled(currency) {
    return Boolean(this.providers[currency]);
  }

  /** Says which symbols a page is looking at; returns when a read in progress ends (for tests). */
  want(currency, symbols) {
    const p = this.providers[currency];
    if (!p) return null;
    const t = this.now();
    for (const s of symbols) this.wanted[currency].set(s, t);
    const st = this.state[currency];
    if (st.busy || t - st.at < this.minGapMs) return st.busy;
    st.busy = this.refresh(currency).finally(() => {
      st.busy = null;
    });
    return st.busy;
  }

  async refresh(currency) {
    const st = this.state[currency];
    const t = this.now();
    for (const [s, at] of this.wanted[currency]) if (t - at > this.keepMs) this.wanted[currency].delete(s);
    st.at = t;
    const symbols = [...this.wanted[currency].keys()];
    if (!symbols.length) return;
    try {
      const got = await this.providers[currency].quote(symbols);
      for (const [s, q] of got) this.prices[currency].set(s, { ...q, at: new Date(this.now()).toISOString() });
      st.error = null;
    } catch (err) {
      st.error = err.message;
    }
  }

  get(currency, symbol) {
    const q = this.prices[currency].get(symbol);
    return q && this.now() - Date.parse(q.at) < 5 * 60_000 ? q : null;
  }

  status() {
    return Object.fromEntries(
      Object.entries(this.providers)
        .filter(([, p]) => p)
        .map(([cur, p]) => [cur, { broker: p.name, error: this.state[cur].error, at: this.state[cur].at ? new Date(this.state[cur].at).toISOString() : null }]),
    );
  }
}

/** Reads brokers.local.json (or the file named by TT_BROKERS). No file: no live prices. Never throws. */
export async function loadQuoteService(file, { fetchImpl = fetch } = {}) {
  let raw;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    return { service: null, warning: err.code === 'ENOENT' ? null : `${file}: ${err.message}` };
  }
  const warnings = [];
  const us = raw.tradier?.token ? new TradierProvider(raw.tradier, fetchImpl) : null;
  if (raw.tradier && !us) warnings.push('brokers.local.json: tradier needs a "token"');
  const india = raw.kotak?.consumerKey && (raw.kotak?.baseUrl || raw.kotak?.baseUrlFrom) ? new KotakProvider(raw.kotak, fetchImpl) : null;
  if (raw.kotak && !india) warnings.push('brokers.local.json: kotak needs "consumerKey" and "baseUrlFrom" (or "baseUrl")');
  return { service: us || india ? new QuoteService({ us, india }) : null, warning: warnings.join(' ') || null };
}
