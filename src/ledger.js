import { mkdir, readFile } from 'node:fs/promises';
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
      console.error(`[ledger] ${id}.json is damaged (${err.message}): it is built again from the saved positions`);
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
    if (old && old.every((v, i) => v === row[i]) && Object.keys(meta).every((k) => meta[k] === before[k])) return false;
    a.deployments[dep.id] = meta;
    day[dep.id] = row;
    return true;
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
      for (const [id, [pnl, capital, trading]] of Object.entries(a.days[date])) {
        const carried = pnl !== 0 && prev.get(id) === pnl;
        prev.set(id, pnl);
        if (!trading || carried) continue;
        if (!out.has(id)) out.set(id, { id, ...a.deployments[id], days: [] });
        out.get(id).days.push([date, pnl, capital]);
      }
    }
    return [...out.values()];
  }
}
