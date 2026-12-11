import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** YYYY-MM-DD in the given time zone. */
export function dateKey(timeZone, d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Counts API calls per account per day and keeps the count on disk, so restarting the
 * dashboard does not forget how much of Tradetron's daily allowance has been used.
 */
export class UsageStore {
  constructor(file, timeZone, { persist = true } = {}) {
    this.file = file;
    this.timeZone = timeZone;
    this.persist = persist;
    this.data = { date: dateKey(timeZone), counts: {} };
    this.saveTimer = null;
  }

  async load() {
    if (!this.persist) return;
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (saved && saved.date === dateKey(this.timeZone) && saved.counts) this.data = saved;
    } catch {
      // first run, nothing saved yet
    }
  }

  rollover() {
    const today = dateKey(this.timeZone);
    if (this.data.date !== today) this.data = { date: today, counts: {} };
  }

  count(id) {
    this.rollover();
    return this.data.counts[id] || 0;
  }

  increment(id) {
    this.rollover();
    this.data.counts[id] = (this.data.counts[id] || 0) + 1;
    this.scheduleSave();
  }

  scheduleSave() {
    if (!this.persist || this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      try {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(this.file, JSON.stringify(this.data));
      } catch (err) {
        console.warn(`Could not save API usage counts: ${err.message}`);
      }
    }, 2000);
    this.saveTimer.unref?.();
  }
}
