import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Ledger } from './ledger.js';
import { writeFileAtomic } from './notifications.js';

/**
 * Positions saved on this computer, one file per account and day:
 *
 *   data/positions/<account id>/<YYYY-MM-DD>.json
 *
 * Each holds every deployment of the account as last read that day (status, capital, P&L, and
 * its positions), so that
 *   - the dashboard opens with the last saved copy when Tradetron can't be reached, and
 *   - a month's P&L, and so its ROI, can be added up from the days saved.
 *
 * Days older than the newest few are also copied, compressed, to data/positions-backup/<account id>/<date>.json.gz
 * (see backupOld). The originals stay where they are; nothing is ever deleted.
 *
 * A day is the date in the deployment's own market (India: Asia/Kolkata, US: America/New_York), so
 * an Indian trading day, which runs past midnight in New York, stays one day.
 */

const FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const BACKUP_FILE = /^(\d{4}-\d{2}-\d{2})\.json\.gz$/;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const round2 = (n) => Math.round(n * 100) / 100;
/** How many days back are read on start: the month so far and the one before. */
const LOAD_DAYS = 70;
/** Days kept with their positions in memory; older ones only keep their P&L. */
const FULL_DAYS = 3;

/** "2026-12-16" for a moment, as the calendar reads in a time zone. */
const formats = new Map();
export function dateIn(timeZone, ms = Date.now()) {
  try {
    let f = formats.get(timeZone);
    if (!f) formats.set(timeZone, (f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })));
    return f.format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** Is that date a weekday on which one of these market sessions trades? */
export function isTradingDay(sessions, date) {
  if (!sessions?.length) return true; // nothing to go by: count it
  const day = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  return sessions.some((s) => (s.days || WEEKDAYS).includes(day));
}

/** A day to show on the date picker: a real one, or a demo one that carries positions. */
const shown = (rec) => !rec.seeded || Object.values(rec.deployments).some((d) => d.positions);

export class PositionStore {
  constructor(dir, { persist = true, backupDir = path.join(path.dirname(dir), 'positions-backup') } = {}) {
    this.dir = dir;
    this.backupDir = backupDir;
    this.backedUpOn = null;
    this.persist = persist;
    this.accounts = new Map(); // account id -> Map(date -> { date, updatedAt, deployments: { id: record } })
    this.writes = Promise.resolve();
    // the daily P&L of every day saved, for the reports
    this.ledger = new Ledger(path.join(path.dirname(dir), 'ledger'), { persist });
  }

  days(accountId) {
    let m = this.accounts.get(accountId);
    if (!m) this.accounts.set(accountId, (m = new Map()));
    return m;
  }

  /** Reads the saved days of these accounts (the last couple of months). Never throws. */
  async load(accountIds) {
    if (!this.persist) return;
    const since = dateIn('UTC', Date.now() - LOAD_DAYS * 86_400_000);
    for (const id of accountIds) {
      let names;
      try {
        names = await readdir(path.join(this.dir, id));
      } catch {
        continue;
      }
      const dates = names.map((n) => FILE.exec(n)?.[1]).filter((d) => d && d >= since).sort();
      for (const date of dates) {
        try {
          const rec = JSON.parse(await readFile(path.join(this.dir, id, `${date}.json`), 'utf8'));
          if (rec && typeof rec.deployments === 'object') this.days(id).set(date, { date, updatedAt: rec.updatedAt || null, deployments: rec.deployments });
        } catch {
          // a half-written or damaged file: that day is left out
        }
      }
      this.trim(id);
    }
    for (const id of accountIds) await this.fillLedger(id);
    this.backupDay();
  }

  /** Reads an account's ledger, and copies in the saved days it does not have yet. */
  async fillLedger(accountId) {
    await this.ledger.load(accountId);
    const have = this.ledger.account(accountId).days;
    let changed = false;
    for (const date of (await this.dates([accountId])).reverse()) {
      if (have[date]) continue;
      const rec = await this.day(accountId, date);
      for (const [id, d] of Object.entries(rec?.deployments || {})) changed = this.ledger.put(accountId, date, { ...d, id }, d.trading !== false) || changed;
    }
    if (changed) await this.ledger.write(accountId);
  }

  /** At most once a day, in the background. */
  backupDay() {
    const today = dateIn('UTC');
    if (!this.persist || this.backedUpOn === today) return;
    this.backedUpOn = today;
    this.writes = this.writes.then(() => this.backupOld()).then((n) => { if (n) console.log(`[positions] backed up ${n} older day(s) to ${this.backupDir}`); }, () => {});
  }

  /** Only the newest days keep their positions in memory: older ones are only needed for their P&L. */
  trim(accountId) {
    const days = this.days(accountId);
    const dates = [...days.keys()].sort().reverse();
    for (const date of dates.slice(FULL_DAYS)) {
      const rec = days.get(date);
      if (rec.seeded) continue; // the demo's pretend days live only in memory: nothing to save by trimming
      for (const d of Object.values(rec.deployments)) delete d.positions;
    }
  }

  /** Every date saved for these accounts, newest first: in memory, on disk and in the backup folder. */
  async dates(accountIds) {
    const found = new Set();
    for (const id of accountIds) {
      for (const [date, rec] of this.accounts.get(id) || []) if (shown(rec)) found.add(date);
      if (!this.persist) continue;
      for (const [dir, re] of [[this.dir, FILE], [this.backupDir, BACKUP_FILE]]) {
        try {
          for (const n of await readdir(path.join(dir, id))) {
            const d = re.exec(n)?.[1];
            if (d) found.add(d);
          }
        } catch {
          // no such folder
        }
      }
    }
    return [...found].sort().reverse();
  }

  /**
   * What an account looked like on a date, with its positions: { date, updatedAt, deployments }. Older days are read from
   * disk (or the backup), since memory keeps only the newest days' positions. null when nothing is saved for it.
   */
  async day(accountId, date) {
    if (!FILE.test(`${date}.json`)) return null;
    if (this.persist) {
      for (const read of [
        async () => JSON.parse(await readFile(path.join(this.dir, accountId, `${date}.json`), 'utf8')),
        async () => JSON.parse(gunzipSync(await readFile(path.join(this.backupDir, accountId, `${date}.json.gz`))).toString('utf8')),
      ]) {
        try {
          const rec = await read();
          if (rec && typeof rec.deployments === 'object') return { date, updatedAt: rec.updatedAt || null, deployments: rec.deployments };
        } catch {
          // not there, or damaged: try the next place
        }
      }
    }
    const mem = this.accounts.get(accountId)?.get(date);
    return mem && shown(mem) ? mem : null;
  }

  /**
   * Copies every saved day older than the newest FULL_DAYS ones, with its positions, to the backup folder as .json.gz.
   * A day already backed up is left alone, the originals are never touched, and nothing here throws.
   * Returns how many days were copied this time.
   */
  async backupOld() {
    if (!this.persist) return 0;
    let copied = 0;
    let ids;
    try {
      ids = await readdir(this.dir);
    } catch {
      return 0;
    }
    for (const id of ids) {
      try {
        const dates = (await readdir(path.join(this.dir, id))).map((n) => FILE.exec(n)?.[1]).filter(Boolean).sort();
        for (const date of dates.slice(0, Math.max(0, dates.length - FULL_DAYS))) {
          try {
            const target = path.join(this.backupDir, id, `${date}.json.gz`);
            if (await stat(target).then(() => true, () => false)) continue;
            const text = await readFile(path.join(this.dir, id, `${date}.json`), 'utf8');
            JSON.parse(text); // never back up a half-written file
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(`${target}.tmp`, gzipSync(text));
            await rename(`${target}.tmp`, target);
            copied += 1;
          } catch (err) {
            console.error(`[positions] backup of ${id} ${date} skipped: ${err.message}`);
          }
        }
      } catch (err) {
        console.error(`[positions] backup of ${id} skipped: ${err.message}`);
      }
    }
    return copied;
  }

  /** Days made up for the demo: they count towards a month's P&L but are never shown as a saved copy, nor written. */
  seed(accountId, entries) {
    const days = this.days(accountId);
    for (const { date, trading, dep } of entries) {
      let rec = days.get(date);
      if (!rec) days.set(date, (rec = { date, updatedAt: null, seeded: true, deployments: {} }));
      rec.deployments[dep.id] = { ...dep, trading: Boolean(trading) };
      this.ledger.put(accountId, date, dep, trading);
    }
  }

  /**
   * What an account looked like when last saved: its deployments (newest day wins for each one, looking back a
   * few days) and when. null if nothing is saved.
   */
  latest(accountId) {
    const days = this.days(accountId);
    const dates = [...days.keys()].filter((d) => !days.get(d).seeded).sort().reverse().slice(0, FULL_DAYS);
    if (!dates.length) return null;
    const deployments = {};
    let savedAt = null;
    for (const date of dates) {
      const rec = days.get(date);
      for (const [id, d] of Object.entries(rec.deployments)) deployments[id] ??= { ...d, savedDate: date };
      if (rec.updatedAt && (!savedAt || rec.updatedAt > savedAt)) savedAt = rec.updatedAt;
    }
    return { savedAt, deployments: Object.values(deployments) };
  }

  /**
   * Saves what the account looks like now. entries: [{ date, trading, dep }], with the deployment as
   * the dashboard holds it (positions in dep.positions). Returns when the files are written.
   */
  save(accountId, entries, at = Date.now()) {
    const days = this.days(accountId);
    const touched = new Set();
    let ledgerChanged = false;
    for (const { date, trading, dep } of entries) {
      if (!dep?.id) continue;
      let rec = days.get(date);
      if (!rec) days.set(date, (rec = { date, updatedAt: null, deployments: {} }));
      const before = rec.deployments[dep.id];
      rec.deployments[dep.id] = { ...dep, trading: Boolean(trading), firstPnl: before ? before.firstPnl : dep.pnl ?? null };
      rec.updatedAt = new Date(at).toISOString();
      touched.add(date);
      ledgerChanged = this.ledger.put(accountId, date, dep, trading) || ledgerChanged;
    }
    if (ledgerChanged) this.ledger.write(accountId);
    this.trim(accountId);
    if (!this.persist || !touched.size) return this.writes;
    this.backupDay();
    // writes go one after the other, so two cycles never write the same file at once
    const jobs = [...touched].map((date) => ({ date, text: JSON.stringify(days.get(date)) }));
    this.writes = this.writes.then(async () => {
      try {
        await mkdir(path.join(this.dir, accountId), { recursive: true });
        for (const { date, text } of jobs) await writeFileAtomic(path.join(this.dir, accountId, `${date}.json`), text);
      } catch (err) {
        console.error(`[positions] could not save ${accountId}: ${err.message}`);
      }
    });
    return this.writes;
  }

  /**
   * A deployment's P&L so far in a month ("2026-12"): the last Today's P&L seen on each trading day
   * saved, added up. A day counts only if it is a trading day, and not if its P&L is exactly the last
   * saved day's (Tradetron showing yesterday's again on a holiday). null when no day is saved yet.
   * { key, pnl, days, since }
   */
  month(accountId, depId, key) {
    const days = this.days(accountId);
    let pnl = 0;
    let counted = 0;
    let since = null;
    let prev = null;
    // Tradetron's own report of a day wins; one brought in from a sheet counts where the dashboard saved none itself
    const brought = new Map(this.ledger.imported(accountId, depId));
    for (const date of [...new Set([...days.keys(), ...brought.keys()])].sort()) {
      const own = days.get(date)?.deployments[depId];
      const other = brought.get(date);
      const d = other && (other.from === 2 || !own) ? { pnl: other.pnl, imported: true } : own;
      if (!d || d.pnl == null) continue;
      const carried = !d.imported && d.pnl !== 0 && prev != null && d.pnl === prev;
      prev = d.pnl;
      if (!date.startsWith(`${key}-`) || d.trading === false || carried) continue;
      pnl += d.pnl;
      counted += 1;
      since ??= date;
    }
    return counted ? { key, pnl: round2(pnl), days: counted, since } : null;
  }

  async flush() {
    await this.writes;
    await this.ledger.writes;
  }
}
