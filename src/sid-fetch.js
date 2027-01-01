/**
 * Fetches deployment data from Tradetron's main website API for external/shared strategy SIDs.
 * Auth: the user pastes their browser session cookie string once; it is stored locally per account.
 * (Tradetron's /api/deployments/* uses cookie-based auth, not Bearer tokens.)
 *
 * Data layout under dataDir/sid-data/:
 *   <accountId>/sids.json                      – list of tracked SIDs for this account
 *   <accountId>/cookie.json                    – stored cookie string for this account
 *   <accountId>/<sid>/info.json                – deployment info incl. max_run_counter
 *   <accountId>/<sid>/counter-<n>.json         – position data for counter n
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './notifications.js';

const TT_API = 'https://tradetron.tech/api';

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

      // 2. Fetch per-counter position detail only when instruments are known.
      //    If not (e.g. shared NFO options strategies), the P&L per counter is already
      //    in info.run_counters — no further API calls needed.
      let instruments = extractInstruments(info);
      const targetMax = maxCounter;
      const alreadyFetched = new Set(await this.getFetchedCounters(accountId, sid));

      // Shared strategies list no instruments (internals hidden). Ask for a whole counter with no
      // instrument filter; if Tradetron refuses, keep only the per-counter P&L and say so.
      const wholeCounter = !instruments.length;
      if (wholeCounter) {
        try {
          await ttGet(`${TT_API}/deployments/${sid}/positions?counter=${targetMax}`, cookie);
        } catch (err) {
          this.state.set(key, {
            fetching: false,
            error: `No instruments listed and a whole-counter request was refused (${err.message}). Only the per-counter P&L was saved.`,
            fetchedAt: null,
            progress: null,
          });
          return;
        }
        instruments = [null];
      }

      for (let counter = 1; counter <= targetMax; counter++) {
        if (alreadyFetched.has(counter)) continue;

        this.state.set(key, {
          fetching: true,
          error: null,
          fetchedAt: null,
          progress: wholeCounter ? `Counter ${counter} / ${targetMax}` : `Counter ${counter} / ${targetMax} · ${instruments.length} instrument${instruments.length !== 1 ? 's' : ''}`,
        });

        const counterData = { counter, instruments: {}, fetchedAt: new Date().toISOString() };
        for (const instrument of instruments) {
          try {
            const pos = await ttGet(
              instrument ? `${TT_API}/deployments/${sid}/positions?instrument=${encodeURIComponent(instrument)}&counter=${counter}` : `${TT_API}/deployments/${sid}/positions?counter=${counter}`,
              cookie,
            );
            counterData.instruments[instrument || 'all'] = pos;
          } catch (err) {
            counterData.instruments[instrument || 'all'] = { error: err.message };
          }
          await sleep(150);
        }

        await writeFileAtomic(
          this._counterFile(accountId, sid, counter),
          JSON.stringify(counterData, null, 1),
        );
        await sleep(250);
      }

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
