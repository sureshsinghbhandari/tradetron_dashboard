/**
 * Favorites: the accounts and strategies someone starred, kept in one file (data/favorites.json) so the
 * /u/favorites/ page can show what was starred on any person's page. A strategy is "<account id>:<deployment id>".
 */
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './notifications.js';

export const FAVORITES_USER = 'favorites';

export class Favorites {
  constructor(file) {
    this.file = file;
    this.accounts = new Set();
    this.deps = new Set();
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const j = JSON.parse(await readFile(this.file, 'utf8'));
      for (const a of Array.isArray(j.accounts) ? j.accounts : []) this.accounts.add(String(a));
      for (const d of Array.isArray(j.deps) ? j.deps : []) this.deps.add(String(d));
    } catch {
      // no file yet
    }
  }

  /** The account ids with a star or a starred strategy. */
  accountIds() {
    return new Set([...this.accounts, ...[...this.deps].map((k) => k.split(':')[0])]);
  }

  /** What one view (a list of account ids) may see. */
  forAccounts(ids) {
    const ok = new Set(ids);
    return { accounts: [...this.accounts].filter((a) => ok.has(a)), deps: [...this.deps].filter((k) => ok.has(k.split(':')[0])) };
  }

  async set(kind, id, on, ids) {
    const key = String(id || '');
    const account = kind === 'account' ? key : key.split(':')[0];
    if (!['account', 'dep'].includes(kind) || !key || !new Set(ids).has(account)) {
      throw Object.assign(new Error('No such account or strategy.'), { status: 404 });
    }
    const set = kind === 'account' ? this.accounts : this.deps;
    if (on) set.add(key);
    else set.delete(key);
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, JSON.stringify({ accounts: [...this.accounts], deps: [...this.deps] }, null, 2) + '\n');
    } catch {
      // a server that cannot write keeps them until it restarts
    }
  }
}
