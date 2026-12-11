import { mkdir, readFile } from 'node:fs/promises';
import { writeFileAtomic } from './notifications.js';
import path from 'node:path';
import { dateKey } from './usage.js';

/**
 * Samples the combined reported P&L while the dashboard runs, so the browser can draw
 * today's P&L curve. One file per day in .cache/. Tradetron's API has no intraday history,
 * so the curve only covers the time this dashboard was running.
 */
export class PnlHistory {
  constructor(dir, timeZone, { minIntervalMs = 60_000, persist = true } = {}) {
    this.dir = dir;
    this.timeZone = timeZone;
    this.minIntervalMs = minIntervalMs;
    this.persist = persist;
    this.date = dateKey(timeZone);
    this.points = [];
    this.saveTimer = null;
  }

  file() {
    return path.join(this.dir, `history-${this.date}.json`);
  }

  async load() {
    if (!this.persist) return;
    try {
      const saved = JSON.parse(await readFile(this.file(), 'utf8'));
      if (Array.isArray(saved.points)) this.points = saved.points;
    } catch {
      // nothing saved for today yet
    }
  }

  rollover() {
    const today = dateKey(this.timeZone);
    if (today !== this.date) {
      this.date = today;
      this.points = [];
    }
  }

  /** accounts: [{ id, deployments: [{ pnl, currency, isPaper }] }] */
  sample(accounts, now = Date.now()) {
    this.rollover();
    const last = this.points[this.points.length - 1];
    if (last && now - last.t < this.minIntervalMs) return;

    const point = { t: now, live: {}, paper: {}, byAccount: {} };
    let any = false;
    for (const a of accounts) {
      const acc = { live: {}, paper: {} };
      for (const d of a.deployments) {
        if (d.pnl == null) continue;
        any = true;
        const bucket = d.isPaper ? 'paper' : 'live';
        point[bucket][d.currency] = round2((point[bucket][d.currency] || 0) + d.pnl);
        acc[bucket][d.currency] = round2((acc[bucket][d.currency] || 0) + d.pnl);
      }
      point.byAccount[a.id] = acc;
    }
    if (!any) return;
    this.points.push(point);
    this.scheduleSave();
  }

  seed(points) {
    this.points = points;
  }

  get() {
    this.rollover();
    return { date: this.date, timeZone: this.timeZone, points: this.points };
  }

  scheduleSave() {
    if (!this.persist || this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      try {
        await mkdir(this.dir, { recursive: true });
        await writeFileAtomic(this.file(), JSON.stringify({ date: this.date, points: this.points }));
      } catch (err) {
        console.warn(`Could not save P&L history: ${err.message}`);
      }
    }, 3000);
    this.saveTimer.unref?.();
  }
}

const round2 = (n) => Math.round(n * 100) / 100;
