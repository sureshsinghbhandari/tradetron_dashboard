import { access, appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

/**
 * Write a whole file so that a crash or a hard stop leaves either the old or the new contents,
 * never a cut-off file: write a temporary file next to it, then swap it in.
 */
export async function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  try {
    await rename(tmp, file);
  } catch {
    // e.g. the file is briefly locked by a virus scanner: fall back to a plain write
    await writeFile(file, text, 'utf8');
    await rm(tmp, { force: true }).catch(() => {});
  }
}
import path from 'node:path';

/**
 * Engine notifications collected from Tradetron's GET /me/notifications.
 *
 * Tradetron only answers for the last 24 hours, so the dashboard polls it and keeps every
 * notification here: one JSON-lines file per account per UTC day, under data/notifications/.
 * Nothing is ever rewritten, only appended.
 */

/** Column order for CSV exports and the API. */
export const NOTIFICATION_COLUMNS = [
  'at',
  'at_local',
  'account_id',
  'account_name',
  'deployment_id',
  'deployment_name',
  'market',
  'module',
  'category',
  'sub_category',
  'message',
  // added after the original columns, so scripts that read by position keep working
  'kind', // status, signal, order, repair, other
  'source', // "Status Change", or the engine queue such as "LocalQueues-02" (website imports)
  'condition', // e.g. "S1 R1" in "Repair Once (S1 R1) satisfied"
  'instrument',
  'qty',
  'from_status',
  'to_status',
  'churn', // a status change undone within 2 seconds (Live-Entered -> Live-Tranching -> Live-Entered)
  'origin', // api (Developer API) or website (imported website log)
];

const DAY_MS = 86_400_000;

/** Tradetron sends at ("2026-12-10 19:33:14", UTC) and at_iso (+05:30). Returns UTC ISO or null. */
export function toUtcIso(n) {
  let t = n.at_iso ? Date.parse(n.at_iso) : NaN;
  if (Number.isNaN(t) && n.at) {
    const s = String(n.at).trim();
    // a time with its own zone (this dashboard's exports) as is; Tradetron's bare "2026-12-10 19:33:14" is UTC
    t = /(z|[+-]\d\d:?\d\d)$/i.test(s) ? Date.parse(s) : Date.parse(`${s.replace(' ', 'T')}Z`);
  }
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const STATUS_RE = /^Status changed from (.+?) To (.+?)\s*$/i;
const label = (k) => (k ? k[0].toUpperCase() + k.slice(1) : null);

/** Fills the columns a stored record may lack: status from/to, kind, source, origin. */
export function deriveFields(r) {
  const m = STATUS_RE.exec(r.message || '');
  if (m) {
    r.from_status ??= m[1];
    r.to_status ??= m[2];
  }
  if (m || r.module === 'Status') {
    r.kind ??= 'status';
    r.source ??= 'Status Change';
  }
  r.origin ??= 'api';
  return r;
}

const isReverse = (a, b) => a.from_status === b.to_status && a.to_status === b.from_status;

/**
 * Flags status changes that were undone within 2 seconds (the engine flips
 * Live-Entered -> Live-Tranching -> Live-Entered around every order), like the website's "churn".
 */
export function markChurn(rows) {
  const byDep = new Map();
  for (const r of rows) {
    if (!r.from_status) continue;
    const k = String(r.deployment_id);
    if (!byDep.has(k)) byDep.set(k, []);
    byDep.get(k).push(r);
  }
  for (const list of byDep.values()) {
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const t = list.map((r) => Date.parse(r.at));
    for (let i = 0; i < list.length; i++) {
      let churn = false;
      for (let j = i - 1; !churn && j >= 0 && t[i] - t[j] <= 2000; j--) churn = isReverse(list[i], list[j]);
      for (let j = i + 1; !churn && j < list.length && t[j] - t[i] <= 2000; j++) churn = isReverse(list[i], list[j]);
      list[i].churn = churn;
    }
  }
  return rows;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

/** The website's messages use <br> between lines and may carry HTML entities. */
export function cleanMessage(s) {
  return String(s ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e) => ENTITIES[e])
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/**
 * What an engine line says:
 *   "Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100"
 *   "Tranching - #1, taking position OPTIDX_SPX_10DEC2026_PE_7100, Qty -100.0"
 *   "S2 Ex\nGet Runtime Number (...) : 2.0\n..."   (the values a condition was checked with)
 */
export function parseEngineMessage(message) {
  let m = /^(.+?) \(([^)]+)\) satisfied, taking position (\S+?),? Qty (-?\d+(?:\.\d+)?)/i.exec(message);
  if (m) return { sub_category: m[1].trim(), condition: m[2].trim(), instrument: m[3], qty: Number(m[4]) };
  m = /^Tranching - #(\d+), taking position (\S+?),? Qty (-?\d+(?:\.\d+)?)/i.exec(message);
  if (m) return { sub_category: 'Tranching', condition: `#${m[1]}`, instrument: m[2], qty: Number(m[3]) };
  if (message.includes('\n')) {
    const inst = /'instrument'[^)]*\)\s*:\s*([A-Z][A-Z0-9_.-]*)/.exec(message);
    return { sub_category: 'Condition values', condition: message.split('\n')[0].trim(), instrument: inst ? inst[1] : null };
  }
  return {};
}

/** One entry of the website's notifications answer ({timestamp, source, message, kind, ...}) as a record. */
export function fromWebsiteEntry(e) {
  let t = Date.parse(e.timestamp ?? e.at_iso ?? '');
  if (Number.isNaN(t) && e.at) t = Date.parse(toUtcIso({ at: e.at }) ?? '');
  if (Number.isNaN(t)) return null;
  const at = new Date(t).toISOString();
  const message = cleanMessage(e.message);
  if (!message) return null;
  const kind = e.kind ? String(e.kind).toLowerCase() : null;
  if (kind === 'status' || e.source === 'Status Change' || STATUS_RE.test(message)) {
    // the same fields the Developer API uses, so a status change both sources have is stored once
    return { at, module: 'Status', category: 'Notification', sub_category: 'Status Change', message, kind: 'status', source: 'Status Change', origin: 'website' };
  }
  const p = parseEngineMessage(message);
  return {
    at,
    module: 'Engine',
    category: label(kind) || 'Engine',
    sub_category: p.sub_category || label(kind) || 'Other',
    message,
    kind,
    source: e.source ?? null,
    condition: p.condition ?? null,
    instrument: p.instrument ?? null,
    qty: p.qty ?? null,
    origin: 'website',
  };
}

const KEEP = ['kind', 'source', 'condition', 'instrument', 'qty', 'origin'];

/**
 * What the user pasted or chose to import: the website's answer ({"success":true,"data":[...]}),
 * a Developer API answer, this dashboard's own JSON export, or a plain list of any of those.
 * Returns { records, skipped }; a record keeps deployment_id only if the entry had one.
 */
export function parseImport(input) {
  let data = input;
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) throw badRequest('Nothing to import: paste the JSON from the website first.');
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw badRequest(`That isn't complete JSON (${err.message}). Copy the whole Response of the notifications request, from the first { to the last }.`);
    }
  }
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.data?.notifications)
        ? data.data.notifications
        : Array.isArray(data?.notifications)
          ? data.notifications
          : null;
  if (!list) throw badRequest('No list of notifications found. Expected the website\'s answer, which looks like {"success":true,"data":[ ... ]}.');
  const records = [];
  let skipped = 0;
  for (const e of list) {
    let rec = null;
    if (e && typeof e === 'object') {
      if (e.timestamp != null || (e.module == null && e.sub_category == null)) rec = fromWebsiteEntry(e);
      else {
        const at = toUtcIso(e);
        if (at) {
          rec = { at, module: e.module ?? null, category: e.category ?? null, sub_category: e.sub_category ?? null, message: cleanMessage(e.message) };
          for (const k of KEEP) if (e[k] != null) rec[k] = e[k];
        }
      }
      if (rec && e.deployment_id != null) rec.deployment_id = e.deployment_id;
    }
    if (rec) records.push(rec);
    else skipped++;
  }
  return { records, skipped };
}

export function marketOfCurrency(currency, fallback = null) {
  if (currency === 'INR') return 'IN';
  if (currency === 'USD') return 'US';
  return fallback;
}

const dayOf = (iso) => iso.slice(0, 10);
const keyOf = (r) => [r.deployment_id, r.at, r.module, r.category, r.sub_category, r.message].join('\u0001');

export class NotificationStore {
  constructor(dir, { persist = true } = {}) {
    this.dir = dir;
    this.persist = persist;
    this.cache = new Map(); // accountId -> Map(day -> records[])
    this.writes = Promise.resolve();
  }

  /** Today and yesterday (UTC) stay in memory; older days are read from disk when asked for. */
  isHot(day, now = Date.now()) {
    return !this.persist || day >= dayOf(new Date(now - DAY_MS).toISOString());
  }

  file(accountId, day) {
    return path.join(this.dir, accountId, `${day}.jsonl`);
  }

  async readDay(accountId, day) {
    if (!this.persist) return [];
    let text;
    try {
      text = await readFile(this.file(accountId, day), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // a half-written line (e.g. power cut): skip it
      }
    }
    return out;
  }

  async day(accountId, day) {
    let acc = this.cache.get(accountId);
    if (!acc) this.cache.set(accountId, (acc = new Map()));
    if (acc.has(day)) return acc.get(day);
    const records = await this.readDay(accountId, day);
    if (this.isHot(day)) acc.set(day, records);
    return records;
  }

  evictCold() {
    for (const acc of this.cache.values()) for (const day of acc.keys()) if (!this.isHot(day)) acc.delete(day);
  }

  /** Days with anything stored for this account, oldest first. */
  async days(accountId) {
    const set = new Set(this.cache.get(accountId)?.keys() || []);
    if (this.persist) {
      try {
        for (const f of await readdir(path.join(this.dir, accountId))) {
          const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
          if (m) set.add(m[1]);
        }
      } catch {
        // nothing stored yet
      }
    }
    return [...set].sort();
  }

  /** Time of the newest notification stored in the last two days, or null. */
  async latest(accountId, now = Date.now()) {
    let best = null;
    for (const day of [dayOf(new Date(now).toISOString()), dayOf(new Date(now - DAY_MS).toISOString())]) {
      for (const r of await this.day(accountId, day)) if (!best || r.at > best) best = r.at;
    }
    return best;
  }

  /**
   * Adds Tradetron notifications that are not stored yet and returns the new records.
   * Overlapping fetches are expected: a notification is new only if this exact
   * (deployment, time, type, message) appears more often in the answer than in the store.
   */
  async merge(account, items, describe = () => ({})) {
    const recs = [];
    for (const n of items || []) {
      const at = toUtcIso(n);
      if (!at) continue;
      const depId = n.deployment_id ?? null;
      const rec = {
        at,
        account_id: account.id,
        account_name: account.name,
        deployment_id: depId,
        deployment_name: null,
        market: account.market || null,
        ...describe(depId),
        module: n.module ?? null,
        category: n.category ?? null,
        sub_category: n.sub_category ?? null,
        message: n.message ?? '',
      };
      recs.push(rec);
    }
    return this.add(account.id, recs);
  }

  /**
   * Stores ready-made records for one account, skipping ones already stored (same deployment,
   * time, type and message, counted so that true repeats in one second are kept). Returns the new ones.
   */
  async add(accountId, records) {
    this.evictCold();
    const byDay = new Map();
    for (const rec of records) {
      const day = dayOf(rec.at);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(rec);
    }

    const fresh = [];
    for (const [day, recs] of byDay) {
      const stored = await this.day(accountId, day);
      const have = new Map();
      for (const r of stored) have.set(keyOf(r), (have.get(keyOf(r)) || 0) + 1);
      const seen = new Map();
      const added = [];
      for (const r of recs) {
        const k = keyOf(r);
        const n = (seen.get(k) || 0) + 1;
        seen.set(k, n);
        if (n > (have.get(k) || 0)) added.push(r);
      }
      if (!added.length) continue;
      stored.push(...added);
      fresh.push(...added);
      if (this.persist) {
        const file = this.file(accountId, day);
        const lines = added.map((r) => JSON.stringify(r)).join('\n') + '\n';
        this.writes = this.writes
          .then(() => mkdir(path.dirname(file), { recursive: true }))
          .then(() => appendFile(file, lines, 'utf8'))
          .catch((err) => console.error(`Could not save notifications to ${file}: ${err.message}`));
      }
    }
    await this.writes;
    return fresh;
  }

  /**
   * filter: { accountIds, deploymentIds:Set, strategy, sinceMs, untilMs, market, keep(record), modules:Set,
   *           categories:Set, subCategories:Set, kinds:Set, churn: true|false|null, q,
   *           order: 'asc'|'desc', limit, offset }
   * enrich(record) may fill deployment_name / market for records stored before they were known.
   */
  async query(filter, enrich = (r) => r) {
    const { accountIds, deploymentIds, strategy, sinceMs, untilMs, market, keep, modules, categories, subCategories, kinds, churn, q } = filter;
    const sinceIso = sinceMs != null ? new Date(sinceMs).toISOString() : null;
    const untilIso = untilMs != null ? new Date(untilMs).toISOString() : null;
    const strat = strategy ? strategy.toLowerCase() : null;
    const text = q ? q.toLowerCase() : null;

    const base = [];
    for (const id of accountIds) {
      for (const day of await this.days(id)) {
        if (sinceIso && day < dayOf(sinceIso)) continue;
        if (untilIso && day > dayOf(untilIso)) continue;
        for (const stored of await this.day(id, day)) {
          if (sinceIso && stored.at < sinceIso) continue;
          if (untilIso && stored.at > untilIso) continue;
          if (deploymentIds && !deploymentIds.has(String(stored.deployment_id))) continue;
          const r = deriveFields(enrich({ ...stored }));
          if (market && r.market && r.market !== market) continue;
          if (keep && !keep(r)) continue;
          if (strat && !String(r.deployment_name || '').toLowerCase().includes(strat)) continue;
          base.push(r);
        }
      }
    }

    markChurn(base);

    // Counts per type over the time/account/deployment selection, before the type and text filters.
    const facets = { module: {}, category: {}, sub_category: {} };
    for (const r of base) for (const f of Object.keys(facets)) {
      const v = r[f] ?? '';
      facets[f][v] = (facets[f][v] || 0) + 1;
    }

    const lower = (set) => (set && set.size ? new Set([...set].map((v) => v.toLowerCase())) : null);
    const mods = lower(modules);
    const cats = lower(categories);
    const subs = lower(subCategories);
    const kindSet = lower(kinds);
    const rows = base.filter(
      (r) =>
        (churn == null || !!r.churn === churn) &&
        (!kindSet || kindSet.has(String(r.kind ?? '').toLowerCase())) &&
        (!mods || mods.has(String(r.module ?? '').toLowerCase())) &&
        (!cats || cats.has(String(r.category ?? '').toLowerCase())) &&
        (!subs || subs.has(String(r.sub_category ?? '').toLowerCase())) &&
        (!text || `${r.message} ${r.deployment_name || ''} ${r.account_name}`.toLowerCase().includes(text)),
    );
    const dir = filter.order === 'asc' ? 1 : -1;
    rows.sort((a, b) => (a.at < b.at ? -dir : a.at > b.at ? dir : 0));
    const offset = Math.max(0, filter.offset || 0);
    const limit = filter.limit ?? rows.length;
    // oldest and newest across everything that matched, not just the page returned
    const first = rows.length ? (dir === 1 ? rows[0].at : rows[rows.length - 1].at) : null;
    const last = rows.length ? (dir === 1 ? rows[rows.length - 1].at : rows[0].at) : null;
    return { total: rows.length, rows: rows.slice(offset, offset + limit), facets, first, last };
  }
}

/**
 * Every deployment the dashboard has seen, saved in data/deployments.json. Tradetron's list
 * only returns the deployments of the region an account is set to, but notifications come
 * for all of them, so names and markets are remembered here.
 */
export class DeploymentRegistry {
  constructor(file, { persist = true } = {}) {
    this.file = file;
    this.persist = persist;
    this.map = {};
    this.timer = null;
  }

  async load() {
    if (!this.persist) return;
    try {
      this.map = JSON.parse(await readFile(this.file, 'utf8')) || {};
    } catch {
      this.map = {};
    }
    this.markReplaced();
  }

  /**
   * Tradetron lists one region at a time, so a strategy missing from a list that has others in its
   * currency was deleted; so was one of the login's own when the list covers both regions. It is
   * marked (not dropped: saved notifications still look up its name), so it does not come back as
   * "other region" once the login is set to the other region.
   * currencies: those of the region the login is set to (default: all in the list).
   */
  noteList(accountId, list, { currencies = null, bothRegions = false } = {}) {
    const ids = new Set(list.map((d) => String(d.id)));
    currencies ??= new Set(list.map((d) => d.currency).filter(Boolean));
    let changed = false;
    for (const [id, v] of Object.entries(this.map)) {
      if (v.account_id !== accountId || v.gone || ids.has(id)) continue;
      if (!currencies.has(v.currency) && !(bothRegions && v.own)) continue;
      v.gone = true;
      changed = true;
    }
    if (changed) this.save();
  }

  /** The same for files saved before deletions were marked: a later day's list had others of its currency, not it. */
  markReplaced() {
    const key = (v) => `${v.account_id} ${v.currency}`;
    const latest = new Map();
    for (const v of Object.values(this.map)) {
      if (v.currency && v.last_seen > (latest.get(key(v)) || '')) latest.set(key(v), v.last_seen);
    }
    for (const v of Object.values(this.map)) {
      if (v.currency && v.last_seen < latest.get(key(v))) v.gone = true;
    }
  }

  remember(accountId, d) {
    if (!d?.id) return;
    const prev = this.map[d.id];
    const next = {
      name: d.name || prev?.name || null,
      currency: d.currency ?? prev?.currency ?? null,
      type: d.type ?? prev?.type ?? null,
      broker: d.broker ?? prev?.broker ?? null,
      account_id: accountId,
      last_seen: new Date().toISOString().slice(0, 10),
      ...(d.own || prev?.own ? { own: true } : {}), // created by this login: in the list of both regions
    };
    if (prev && !prev.gone && Object.keys(next).every((k) => prev[k] === next[k])) return;
    this.map[d.id] = next;
    this.save();
  }

  get(id) {
    return id == null ? null : this.map[String(id)] || null;
  }

  forAccount(accountId) {
    return Object.entries(this.map)
      .filter(([, v]) => v.account_id === accountId)
      .map(([id, v]) => ({ id, ...v }));
  }

  save() {
    if (!this.persist) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      mkdir(path.dirname(this.file), { recursive: true })
        .then(() => writeFileAtomic(this.file, JSON.stringify(this.map, null, 1)))
        .catch((err) => console.error(`Could not save ${this.file}: ${err.message}`));
    }, 2000);
    this.timer.unref?.();
  }
}

/* ------------------------------------------------------------------ query helpers */

/**
 * Parses since/until: "90m", "6h", "7d" (ago), "today", a date "2026-12-10" (local midnight,
 * or end of day for until), or any ISO time. Returns epoch ms, or null for empty input.
 */
export function parseTime(value, { end = false, now = Date.now() } = {}) {
  if (value == null || value === '') return null;
  const v = String(value).trim();
  const rel = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/i.exec(v);
  if (rel) {
    const unit = { m: 60_000, min: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS }[rel[2].toLowerCase()];
    return now - Number(rel[1]) * unit;
  }
  if (/^today$/i.test(v)) {
    const d = new Date(now);
    return end ? d.setHours(23, 59, 59, 999) : d.setHours(0, 0, 0, 0);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const t = Date.parse(`${v}T${end ? '23:59:59.999' : '00:00:00'}`);
    if (!Number.isNaN(t)) return t;
  }
  if (/^\d{10,13}$/.test(v)) return Number(v.length === 10 ? Number(v) * 1000 : v);
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw Object.assign(new Error(`Can't read the time "${v}". Use e.g. 2026-12-10, 2026-12-10T09:15:00+05:30, 6h or 7d.`), { status: 400 });
  return t;
}

/** "2026-12-10 14:33:14" in the given time zone. */
export function localTime(iso, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = String(v);
  // a plain number such as Qty -100 is safe and must stay a number for the spreadsheet
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  return /[",\r\n]/.test(s) || /^[=+\-@\t]/.test(s) ? `"${(/^[=+\-@\t]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows, columns = NOTIFICATION_COLUMNS) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

/** File contents for an export: CSV, a JSON array, or JSON lines. */
export function renderFile(rows, format) {
  if (format === 'csv') return toCsv(rows, NOTIFICATION_COLUMNS);
  if (format === 'jsonl') return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  return JSON.stringify(rows, null, 2);
}

/** dir/name.ext, or "name (2).ext" … so an earlier export is never overwritten. */
export async function freePath(dir, name, ext) {
  for (let i = 1; i < 1000; i++) {
    const file = path.join(dir, `${name}${i > 1 ? ` (${i})` : ''}${ext ? `.${ext}` : ''}`);
    try {
      await access(file);
    } catch {
      return file;
    }
  }
  throw new Error('Too many exports with this name');
}

/** "20261210-1433": a file-name friendly time in the given zone. */
export function fileStamp(ms, timeZone) {
  return localTime(new Date(ms).toISOString(), timeZone).replace(/[-:]/g, '').replace(' ', '-').slice(0, 13);
}

/**
 * Default export name: Account_Strategy_from_to, e.g.
 * "AcmeCC10_Sample SPX 0DTE ITM2 Buying V11_20261209-1458_20261210-1458".
 * The strategy part is shortened first if the name gets too long.
 */
export function exportName({ account, strategy, fromMs, toMs, timeZone }) {
  const clean = (s) => (s == null ? '' : safeFileName(String(s).replace(/_/g, ' '), ''));
  const times = `${fileStamp(fromMs, timeZone)}_${fileStamp(toMs, timeZone)}`;
  const acc = clean(account) || 'All accounts';
  let strat = clean(strategy) || 'All strategies';
  const room = 150 - acc.length - times.length - 2;
  if (strat.length > room) strat = strat.slice(0, Math.max(10, room)).trim();
  return `${acc}_${strat}_${times}`;
}

/** A safe Windows/macOS/Linux file name, keeping the script name readable. */
export function safeFileName(name, fallback = 'notifications') {
  const cleaned = String(name || '')
    .replace(/:/g, '-')
    .replace(/[<>"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150)
    .trim();
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) || !cleaned ? fallback : cleaned;
}
