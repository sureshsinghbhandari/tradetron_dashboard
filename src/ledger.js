import { mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './notifications.js';

/**
 * The daily P&L ledger: one small file per account, kept for good, that the Reports tab is built from.
 *
 *   data/ledger/<account id>.json
 *   { deployments: { id: { name, currency, type, isPaper } }, days: { "2026-12-28": { id: [pnl, capital, trading] } } }
 *
 * It holds only what a report needs, so years of it stay quick to read; the positions of each day stay
 * in data/positions/. Days saved there before the ledger existed are copied in on start.
 *
 * A day brought in from a sheet (see import-history.js) has a fourth value, 1. What the dashboard reads
 * itself replaces it; an import never replaces what the dashboard read. With 2 instead, the day is
 * Tradetron's own report of it (see connect.js): it replaces either, and nothing replaces it.
 */
export class Ledger {
  constructor(dir, { persist = true } = {}) {
    this.dir = dir;
    this.persist = persist;
    this.accounts = new Map(); // account id -> { deployments, days }
    this.writes = Promise.resolve();
  }

  account(id) {
    let a = this.accounts.get(id);
    if (!a) this.accounts.set(id, (a = { deployments: {}, days: {} }));
    return a;
  }

  async load(id) {
    if (!this.persist) return;
    let text;
    try {
      text = await readFile(path.join(this.dir, `${id}.json`), 'utf8');
    } catch {
      return; // none yet
    }
    try {
      const rec = JSON.parse(text);
      this.accounts.set(id, { deployments: rec.deployments || {}, days: rec.days || {} });
    } catch (err) {
      // kept aside: imported days are nowhere else
      await rename(path.join(this.dir, `${id}.json`), path.join(this.dir, `${id}.json.damaged-${Date.now()}`)).catch(() => {});
      console.error(`[ledger] ${id}.json is damaged (${err.message}): it is kept aside and built again from the saved positions`);
    }
  }

  /** Puts one day's values of one deployment in. Says whether that changed anything. */
  put(accountId, date, dep, trading) {
    if (!dep?.id || dep.pnl == null) return false;
    const a = this.account(accountId);
    const before = a.deployments[dep.id] || {};
    const meta = {
      name: dep.name ?? before.name ?? null,
      currency: dep.currency ?? before.currency ?? null,
      type: dep.type ?? before.type ?? null,
      isPaper: Boolean(dep.isPaper ?? before.isPaper),
    };
    const row = [dep.pnl, dep.capital ?? null, trading ? 1 : 0];
    const day = (a.days[date] ??= {});
    const old = day[dep.id];
    if (old?.[3] === 2) return false;
    if (old && old.every((v, i) => v === row[i]) && Object.keys(meta).every((k) => meta[k] === before[k])) return false;
    a.deployments[dep.id] = meta;
    day[dep.id] = row;
    return true;
  }

  /**
   * One imported day. 'added', 'updated' (an earlier import), 'same', or 'kept' when the dashboard read that
   * day itself. With dryRun nothing changes.
   */
  putImported(accountId, date, dep, pnl, capital, { dryRun = false } = {}) {
    const a = this.accounts.get(accountId);
    const old = a?.days[date]?.[dep.id];
    if (old && old[3] !== 1) return 'kept';
    if (old && old[0] === pnl && old[1] === capital) return 'same';
    if (dryRun) return old ? 'updated' : 'added';
    const b = this.account(accountId);
    b.deployments[dep.id] ??= { name: dep.name ?? null, currency: dep.currency ?? null, type: dep.type ?? null, isPaper: Boolean(dep.isPaper) };
    (b.days[date] ??= {})[dep.id] = [pnl, capital, 1, 1];
    return old ? 'updated' : 'added';
  }

  /** A past day as Tradetron itself reports it. Says whether that changed anything. */
  putReported(accountId, date, dep, pnl, capital) {
    const a = this.account(accountId);
    const old = a.days[date]?.[dep.id];
    const cap = old?.[1] ?? capital;
    if (old && old[3] === 2 && old[0] === pnl && (old[1] != null || cap == null)) return false;
    a.deployments[dep.id] ??= { name: dep.name ?? null, currency: dep.currency ?? null, type: dep.type ?? null, isPaper: Boolean(dep.isPaper) };
    (a.days[date] ??= {})[dep.id] = [pnl, cap, 1, 2];
    return !old || old[0] !== pnl;
  }

  /** Takes every imported day of an account out again; returns how many rows went. */
  removeImported(accountId) {
    const a = this.accounts.get(accountId);
    if (!a) return 0;
    let n = 0;
    for (const [date, day] of Object.entries(a.days)) {
      for (const [id, row] of Object.entries(day)) {
        if (row[3] !== 1) continue;
        delete day[id];
        n += 1;
      }
      if (!Object.keys(day).length) delete a.days[date];
    }
    return n;
  }

  /** The days of one deployment that came from a sheet (1) or Tradetron's report (2): [[date, { pnl, from }]]. */
  imported(accountId, depId) {
    const days = this.accounts.get(accountId)?.days || {};
    return Object.entries(days).flatMap(([date, day]) => (day[depId]?.[3] ? [[date, { pnl: day[depId][0], from: day[depId][3] }]] : []));
  }

  write(id) {
    if (!this.persist) return this.writes;
    const text = JSON.stringify(this.account(id));
    this.writes = this.writes.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        await writeFileAtomic(path.join(this.dir, `${id}.json`), text);
      } catch (err) {
        console.error(`[ledger] could not save ${id}: ${err.message}`);
      }
    });
    return this.writes;
  }

  /**
   * The days that count, per deployment: trading days, and not one whose P&L is exactly the day before's
   * (Tradetron showing it again on a holiday). The same rule as the month's P&L on the tiles.
   * [{ id, name, currency, type, isPaper, days: [[date, pnl, capital]] }]
   */
  series(accountId) {
    const a = this.accounts.get(accountId);
    if (!a) return [];
    const out = new Map();
    const prev = new Map();
    for (const date of Object.keys(a.days).sort()) {
      for (const [id, [pnl, capital, trading, imported]] of Object.entries(a.days[date])) {
        // an imported history says what it says: the holiday rule is for what Tradetron repeats
        const carried = !imported && pnl !== 0 && prev.get(id) === pnl;
        prev.set(id, pnl);
        if (!trading || carried) continue;
        if (!out.has(id)) out.set(id, { id, ...a.deployments[id], days: [] });
        out.get(id).days.push([date, pnl, capital]);
      }
    }
    return [...out.values()];
  }
}
