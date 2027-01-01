/**
 * Fetches deployment data from Tradetron's main website API for external/shared strategy SIDs.
 * Auth: the user pastes their browser session cookie string once; it is stored locally per account.
 * (Tradetron's /api/deployments/* uses cookie-based auth, not Bearer tokens.)
 *
 * Data layout under dataDir/sid-data/:
 *   <accountId>/sids.json                      – list of tracked SIDs for this account
 *   <accountId>/cookie.json                    – stored cookie string for this account
 *   <accountId>/<sid>/info.json                – deployment info incl. max_run_counter
 *   <accountId>/<sid>/counter-<n>.json         – position data for counter n ("complete" once every instrument was read)
 *   <accountId>/<sid>/dates.json               – which counters traded on which day (India date): { counters, dates: { 'YYYY-MM-DD': [n, …] } }
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './notifications.js';

const TT_API = 'https://tradetron.tech/api';
/** The newest counters can still change, so they are always read again. */
const RECHECK_NEWEST = 5;

const IST_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The India calendar day (YYYY-MM-DD) of an ISO time, or null. */
const istDay = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? IST_DAY.format(new Date(iso)) : null);
/** Every position row of a saved counter, flat: one per ENTRY / EXIT with its instrument. */
function counterRows(c) {
  const rows = [];
  for (const [instrument, v] of Object.entries(c?.instruments || {})) {
    for (const p of v?.data?.positions || []) {
      rows.push({ counter: c.counter, instrument: v.data.instrument || instrument, condition: p.condition || '', side: p.side || '', quantity: p.quantity, price: p.price, amount: p.amount, at: p.at || null, day: istDay(p.at), status: [...new Set((p.orders || []).map((o) => o.status).filter(Boolean))] });
    }
  }
  return rows;
}
/** A counter is complete when no instrument of it failed to load (an old file has no flag: judged by its content). */
const counterComplete = (c) => Boolean(c) && c.complete !== false && Object.values(c.instruments || {}).every((v) => !v?.error);

/**
 * GET a Tradetron API endpoint using a browser session cookie string.
 * Uses curl as a subprocess instead of Node.js native fetch, because Cloudflare blocks
 * Node.js's TLS fingerprint (JA3) while curl's system TLS (SChannel on Windows) passes through.
 */
async function ttGet(url, cookie) {
  const args = [
    '-s', '--max-time', '30',
    '-w', '\n%{http_code}',  // append status code on its own line
    '-H', `Cookie: ${cookie}`,
    '-H', 'Accept: application/json',
    '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    '-H', 'X-Requested-With: XMLHttpRequest',
    url,
  ];
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const proc = spawn('curl', args);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => reject(new Error(`curl not found — install curl or add it to PATH: ${err.message}`)));
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`curl error (${code}): ${stderr.trim() || 'connection failed'}`));
        return;
      }
      const nl = stdout.lastIndexOf('\n');
      const status = nl >= 0 ? parseInt(stdout.slice(nl + 1).trim(), 10) : 0;
      const body = nl >= 0 ? stdout.slice(0, nl) : stdout;
      if (status < 200 || status >= 300) {
        reject(new Error(`${status}: ${body.slice(0, 200)}`));
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error(`Invalid JSON (HTTP ${status}): ${body.slice(0, 100)}`));
      }
    });
  });
}

/** Sleep ms milliseconds (for light rate-limiting between counter fetches). */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SidFetcher {
  constructor({ dir }) {
    this.baseDir = path.join(dir, 'sid-data');
    /** accountId/sid -> { fetching, error, fetchedAt, progress } */
    this.state = new Map();
  }

  _accountDir(accountId) {
    return path.join(this.baseDir, accountId);
  }
  _sidDir(accountId, sid) {
    return path.join(this.baseDir, accountId, String(sid));
  }
  _sidsFile(accountId) {
    return path.join(this._accountDir(accountId), 'sids.json');
  }
  _cookieFile(accountId) {
    return path.join(this._accountDir(accountId), 'cookie.json');
  }
  _infoFile(accountId, sid) {
    return path.join(this._sidDir(accountId, sid), 'info.json');
  }
  _counterFile(accountId, sid, counter) {
    return path.join(this._sidDir(accountId, sid), `counter-${counter}.json`);
  }
  _key(accountId, sid) {
    return `${accountId}/${sid}`;
  }

  /* ---- Cookie management ---- */

  async getCookie(accountId) {
    try {
      const data = JSON.parse(await readFile(this._cookieFile(accountId), 'utf8'));
      return data.cookie || null;
    } catch {
      return null;
    }
  }

  async saveCookie(accountId, cookie) {
    await mkdir(this._accountDir(accountId), { recursive: true });
    await writeFileAtomic(this._cookieFile(accountId), JSON.stringify({ cookie: String(cookie).trim(), savedAt: new Date().toISOString() }));
  }

  async hasCookie(accountId) {
    return Boolean(await this.getCookie(accountId));
  }

  /* ---- SID list management ---- */

  async getSids(accountId) {
    try {
      const data = JSON.parse(await readFile(this._sidsFile(accountId), 'utf8'));
      return (data.sids || []).map(String);
    } catch {
      return [];
    }
  }

  async _writeSids(accountId, sids) {
    await mkdir(this._accountDir(accountId), { recursive: true });
    await writeFileAtomic(this._sidsFile(accountId), JSON.stringify({ sids: sids.map(String) }));
  }

  async addSid(accountId, sid) {
    const existing = await this.getSids(accountId);
    const str = String(sid).trim();
    if (!str || !/^\d+$/.test(str)) throw Object.assign(new Error('SID must be a number.'), { status: 400 });
    if (!existing.includes(str)) await this._writeSids(accountId, [...existing, str]);
    return str;
  }

  async removeSid(accountId, sid) {
    const existing = await this.getSids(accountId);
    await this._writeSids(accountId, existing.filter((s) => s !== String(sid)));
    try {
      await rm(this._sidDir(accountId, sid), { recursive: true, force: true });
    } catch { /* ignore */ }
    this.state.delete(this._key(accountId, sid));
  }

  /* ---- Info / data loading ---- */

  async getInfo(accountId, sid) {
    try {
      return unwrapInfo(JSON.parse(await readFile(this._infoFile(accountId, sid), 'utf8')));
    } catch {
      return null;
    }
  }

  async getFetchedCounters(accountId, sid) {
    try {
      const files = await readdir(this._sidDir(accountId, sid));
      return files
        .filter((f) => f.startsWith('counter-') && f.endsWith('.json'))
        .map((f) => Number(f.slice(8, -5)))
        .filter((n) => !Number.isNaN(n))
        .sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  async getCounterData(accountId, sid, counter) {
    try {
      return JSON.parse(await readFile(this._counterFile(accountId, sid, counter), 'utf8'));
    } catch {
      return null;
    }
  }

  /* ---- By day ---- */

  /** Which counters traded on which day. Rebuilt from the counter files when it is missing or out of date. */
  async getDateIndex(accountId, sid, { force = false } = {}) {
    const file = path.join(this._sidDir(accountId, sid), 'dates.json');
    const counters = await this.getFetchedCounters(accountId, sid);
    if (!force) {
      try {
        const idx = JSON.parse(await readFile(file, 'utf8'));
        if (idx.counters === counters.length) return idx;
      } catch { /* rebuild */ }
    }
    const dates = {};
    for (const n of counters) {
      const days = new Set(counterRows(await this.getCounterData(accountId, sid, n)).map((r) => r.day).filter(Boolean));
      for (const d of days) (dates[d] ||= []).push(n);
    }
    const idx = { counters: counters.length, dates };
    if (counters.length) await writeFileAtomic(file, JSON.stringify(idx));
    return idx;
  }

  /** All the orders of one India day, across the counters that traded then. */
  async getDayRows(accountId, sid, day) {
    const idx = await this.getDateIndex(accountId, sid);
    const rows = [];
    for (const n of idx.dates[day] || []) {
      rows.push(...counterRows(await this.getCounterData(accountId, sid, n)).filter((r) => r.day === day));
    }
    return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  /* ---- Status ---- */

  getState(accountId, sid) {
    return this.state.get(this._key(accountId, sid)) || { fetching: false, error: null, fetchedAt: null, progress: null };
  }

  /** Summary of one SID for the API / frontend. */
  async summary(accountId, sid) {
    const info = await this.getInfo(accountId, sid);
    const counters = await this.getFetchedCounters(accountId, sid);
    const st = this.getState(accountId, sid);
    // run_counters in the info already has {run_counter, pnl} for every counter
    const runCounters = info?.run_counters || [];
    const totalPnl = runCounters.reduce((s, r) => s + (r.pnl || 0), 0);
    return {
      sid: String(sid),
      name: info?.template_name || info?.name || info?.strategy_name || null,
      maxCounter: info?.max_run_counter ?? null,
      instruments: extractInstruments(info),
      runCounters,
      totalPnl: runCounters.length ? totalPnl : null,
      fetchedCounters: counters.length,
      fetchedUpTo: counters.length ? counters[counters.length - 1] : 0,
      fetchedAt: info?._fetchedAt || null,
      fetching: st.fetching,
      progress: st.progress,
      error: st.error,
    };
  }

  /* ---- Fetch ---- */

  /**
   * Fetch info and all new counter data for a SID using the stored cookie.
   * Runs in the background; call summary() / getState() to check progress.
   */
  async fetchSid(accountId, sid) {
    const key = this._key(accountId, sid);
    if (this.state.get(key)?.fetching) return;

    const cookie = await this.getCookie(accountId);
    if (!cookie) throw Object.assign(new Error('No Tradetron cookie saved. Paste your cookie first.'), { status: 400 });

    this.state.set(key, { fetching: true, error: null, fetchedAt: null, progress: 'Getting deployment info…' });
    this._doFetch(accountId, sid, key, cookie).catch((err) => {
      this.state.set(key, { fetching: false, error: err.message, fetchedAt: null, progress: null });
    });
  }

  async _doFetch(accountId, sid, key, cookie) {
    try {
      const sidDir = this._sidDir(accountId, sid);
      await mkdir(sidDir, { recursive: true });

      // 1. Get deployment info (max_run_counter, name, instruments, …)
      const raw = await ttGet(`${TT_API}/deployments/${sid}`, cookie);
      const fetchedAt = new Date().toISOString();
      await writeFileAtomic(this._infoFile(accountId, sid), JSON.stringify({ ...raw, _fetchedAt: fetchedAt }, null, 1));
      const info = unwrapInfo(raw); // Tradetron answers { success, data: {...} }

      const maxCounter = info.max_run_counter;
      if (!maxCounter || maxCounter <= 0) {
        this.state.set(key, { fetching: false, error: null, fetchedAt: new Date().toISOString(), progress: null });
        return;
      }

      // 2. Per counter: GET /deployments/<sid>?counter=N lists that counter's positions (each with its
      //    instrument), then GET .../positions?instrument=<instrument>&counter=N gives each one's orders.
      //    Counters with no positions are saved as empty (so they are not asked again), except the newest
      //    counter, which is still running.
      const alreadyFetched = new Set();
      for (const n of await this.getFetchedCounters(accountId, sid)) {
        if (counterComplete(await this.getCounterData(accountId, sid, n))) alreadyFetched.add(n); // finished: not asked again
      }
      const listed = Array.isArray(info.run_counters) ? info.run_counters.map((r) => Number(r.run_counter)) : [];
      const counters = (listed.length ? listed : Array.from({ length: maxCounter }, (_, i) => i + 1))
        .filter((n) => n >= 1 && n <= maxCounter)
        .sort((x, y) => x - y);

      for (const counter of counters) {
        // the newest counters can still change, so they are always read again
        if (alreadyFetched.has(counter) && counter <= maxCounter - RECHECK_NEWEST) continue;

        this.state.set(key, { fetching: true, error: null, fetchedAt: null, progress: `Counter ${counter} / ${maxCounter}` });

        const counterInfo = unwrapInfo(await ttGet(`${TT_API}/deployments/${sid}?counter=${counter}`, cookie));
        const instruments = [...new Set(extractInstruments(counterInfo))];
        await sleep(150);

        const counterData = { counter, instruments: {}, complete: false, fetchedAt: new Date().toISOString() };
        for (const instrument of instruments) {
          try {
            counterData.instruments[instrument] = await ttGet(
              `${TT_API}/deployments/${sid}/positions?instrument=${encodeURIComponent(instrument)}&counter=${counter}`,
              cookie,
            );
          } catch (err) {
            counterData.instruments[instrument] = { error: err.message };
          }
          await sleep(150);
        }

        counterData.complete = counter <= maxCounter - RECHECK_NEWEST && Object.values(counterData.instruments).every((v) => !v?.error);
        // The newest counter may still be running: keep it only when it has positions.
        if (!instruments.length && counter >= maxCounter) continue;
        await writeFileAtomic(this._counterFile(accountId, sid, counter), JSON.stringify(counterData, null, 1));
        await sleep(250);
      }

      await this.getDateIndex(accountId, sid, { force: true });
      const now = new Date().toISOString();
      this.state.set(key, { fetching: false, error: null, fetchedAt: now, progress: null });
    } catch (err) {
      this.state.set(key, { fetching: false, error: err.message, fetchedAt: null, progress: null });
    }
  }
}

/** The deployment answer is { success, data: {...} }; use the inner object (older saved files may already be flat). */
function unwrapInfo(o) {
  if (o && typeof o === 'object' && o.data && typeof o.data === 'object' && !Array.isArray(o.data)) return { ...o.data, _fetchedAt: o._fetchedAt };
  return o;
}

/** Pull the instrument list from wherever the API puts it. */
function extractInstruments(info) {
  if (!info) return [];
  if (Array.isArray(info.instruments)) return info.instruments.filter(Boolean);
  if (Array.isArray(info.legs)) return info.legs.map((l) => l.instrument || l.symbol).filter(Boolean);
  if (Array.isArray(info.positions)) return info.positions.map((p) => p.instrument || p.symbol).filter(Boolean);
  if (info.data) return extractInstruments(info.data);
  return [];
}
