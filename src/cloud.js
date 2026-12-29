/**
 * The saved trading data, copied to Supabase so the website (Vercel, which has no lasting disk) can show it.
 *
 * The PC publishes: daily P&L, positions, orders, the list of strategies and when each account was last
 * fetched, one row per file in the table dashboard_files. API keys, passwords and Tradetron sign-ins are
 * never sent. The table has row level security and no policies, so only the project's secret key reads it.
 * The website pulls the rows into its temporary data folder and reads them as the PC reads its own.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './notifications.js';

const TABLE = 'rest/v1/dashboard_files';
/** The only files that travel, either way. */
const ALLOWED = /^(?:(?:ledger|orders)\/[\w-][\w.-]*\.json|positions\/[\w-][\w.-]*\/\d{4}-\d{2}-\d{2}\.json|(?:connections|deployments)\.json)$/;
const BATCH_BYTES = 1_500_000;
const PAGE = 100;

/** { url, key } from the environment (the website) or supabase.local.json (the PC); null when not set up. */
export async function cloudSettings(root) {
  let file = {};
  try {
    file = JSON.parse(await readFile(path.join(root, 'supabase.local.json'), 'utf8'));
  } catch {
    // none: the environment may still have it
  }
  const url = (process.env.SUPABASE_URL || file.url || '').trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SECRET_KEY || file.secretKey || '').trim();
  return /^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(url) && key ? { url, key } : null;
}

export async function callCloud({ url, key }, query, { method = 'GET', body, headers = {}, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${url}/${TABLE}${query}`, {
    method,
    body,
    // the older service_role keys are tokens and go in Authorization too; the new secret keys do not
    headers: { apikey: key, ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}), ...headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Supabase answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

const names = async (dir) => {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
};

/** What there is to publish for these accounts: [[path, JSON text]]. Sign-ins are left out of connections.json. */
async function filesToPublish(dataDir, accountIds) {
  const wanted = [];
  for (const id of accountIds) {
    wanted.push(`ledger/${id}.json`, `orders/${id}.json`);
    for (const n of await names(path.join(dataDir, 'positions', id))) wanted.push(`positions/${id}/${n}`);
  }
  wanted.push('deployments.json');
  const out = [];
  for (const file of wanted) {
    if (!ALLOWED.test(file)) continue;
    try {
      const text = await readFile(path.join(dataDir, file), 'utf8');
      JSON.parse(text);
      out.push([file, text]);
    } catch {
      // not there (yet)
    }
  }
  try {
    const { accounts = {} } = JSON.parse(await readFile(path.join(dataDir, 'connections.json'), 'utf8'));
    const safe = {};
    for (const id of accountIds) if (accounts[id]?.fetchedAt) safe[id] = { fetchedAt: accounts[id].fetchedAt, note: accounts[id].note || null };
    out.push(['connections.json', JSON.stringify({ accounts: safe })]);
  } catch {
    // never connected
  }
  return out;
}

export class Publisher {
  constructor({ dataDir, settings, accountIds, fetchImpl = fetch }) {
    this.dataDir = dataDir;
    this.settings = settings;
    this.accountIds = accountIds;
    this.fetchImpl = fetchImpl;
    this.file = path.join(dataDir, 'published.json');
    this.saved = { at: null, hashes: {} };
    this.running = null;
    this.error = null;
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (saved.url === this.settings.url) this.saved = { at: saved.at, hashes: saved.hashes || {} };
    } catch {
      // nothing published yet
    }
  }

  status() {
    return { at: this.saved.at, running: Boolean(this.running), error: this.error };
  }

  /** Sends what changed since the last time. One run at a time: a second call waits for the first. */
  publish() {
    this.running ??= this.run()
      .catch((err) => {
        this.error = err.message;
        throw err;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  async run() {
    this.error = null;
    const started = new Date().toISOString();
    const files = await filesToPublish(this.dataDir, this.accountIds);
    let batch = [];
    let size = 0;
    let sent = 0;
    const send = async () => {
      if (!batch.length) return;
      await callCloud(this.settings, '?on_conflict=path', {
        method: 'POST',
        fetchImpl: this.fetchImpl,
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: `[${batch.map((r) => r.row).join(',')}]`,
      });
      for (const r of batch) this.saved.hashes[r.file] = r.hash;
      sent += batch.length;
      batch = [];
      size = 0;
      await this.persist();
    };
    for (const [file, text] of files) {
      const hash = createHash('sha256').update(text).digest('hex');
      if (this.saved.hashes[file] === hash) continue;
      const row = `{"path":${JSON.stringify(file)},"updated_at":${JSON.stringify(started)},"content":${text}}`;
      if (size + row.length > BATCH_BYTES) await send();
      batch.push({ file, hash, row });
      size += row.length;
    }
    await send();
    this.saved.at = new Date().toISOString();
    await this.persist();
    return { sent, total: files.length, at: this.saved.at };
  }

  async persist() {
    await mkdir(this.dataDir, { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify({ url: this.settings.url, ...this.saved }));
  }
}

/** The time of the newest published row, or '' when nothing is published. */
export async function newestPublished(settings, { fetchImpl = fetch } = {}) {
  const rows = await (await callCloud(settings, '?select=updated_at&order=updated_at.desc&limit=1', { fetchImpl })).json();
  return rows[0]?.updated_at || '';
}

/** Writes every published file into dataDir; returns how many. */
export async function pullPublished(settings, dataDir, { fetchImpl = fetch } = {}) {
  let count = 0;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await (await callCloud(settings, `?select=path,content&order=path&limit=${PAGE}&offset=${offset}`, { fetchImpl })).json();
    for (const { path: file, content } of rows) {
      if (!ALLOWED.test(file)) continue;
      const to = path.join(dataDir, file);
      await mkdir(path.dirname(to), { recursive: true });
      await writeFileAtomic(to, JSON.stringify(content));
      count += 1;
    }
    if (rows.length < PAGE) return count;
  }
}
