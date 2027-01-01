import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** "Alex" -> "alex"; null if it can't be a username. */
export function normalizeUsername(value) {
  const u = String(value ?? '').trim().toLowerCase();
  return USERNAME_RE.test(u) ? u : null;
}

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';

export const DEFAULTS = {
  // Tradetron Developer API (read-only keys that start with "ttk_").
  baseUrl: 'https://tradetron.tech/api/v1',
  host: '127.0.0.1',
  port: 4300,
  // How often each account is refreshed while the market is open, and outside market hours.
  refreshSeconds: 30,
  offHoursRefreshSeconds: 900,
  // false: accounts refresh only while someone has their page open (or a script asks the local API),
  // so a closed dashboard uses no API calls. true: refresh all the time the dashboard runs.
  refreshWhenClosed: false,
  // on this PC: read every account once after its market closes, also with no page open, so the reports miss no day
  endOfDayRead: true,
  // With sign-in on (accounts have a "username"): true lets programs on this PC call /api/... without
  // a username and password, and see every account. The pages under /u/<username>/ still need
  // sign-in, and a server (Vercel, Docker, HOST=0.0.0.0) ignores this. See README.
  localNoAuth: false,
  // true: no password is asked for, anywhere (this PC, Vercel, Docker). Whoever opens /u/<username>/ sees that person's
  // accounts, so the username in the address is the only key: use ones nobody can guess. There is still no page at /.
  noPasswords: false,
  // When an account's list of strategies is read (it also holds status, capital and Today's P&L as Tradetron reports them):
  //   'scheduled': before each of its markets opens (listBeforeOpenMinutes) and listAfterOpenMinutes after it opens, on
  //                start, and when you ask (Refresh accounts). In between only the positions of its strategies are
  //                read, and a strategy's P&L is added up from its legs.
  //   'always':    with every refresh, as before.
  listRefresh: 'scheduled',
  listBeforeOpenMinutes: 30,
  listAfterOpenMinutes: 120,
  // An open page nobody uses for this long stops refreshing until it is used again. 0: never.
  idlePauseMinutes: 5,
  // Deployments with no open positions only get their positions re-read this often.
  closedDeploymentRefreshMinutes: 15,
  // Engine notifications are read this often (Tradetron keeps only the last 24 hours, so the
  // dashboard stores them). Needs keys with "Engine notifications" (events:read) ticked.
  notificationsRefreshSeconds: 120,
  // Where notifications are stored and where "Save to exports folder" writes files.
  dataDir: 'data',
  exportDir: 'exports',
  // Tradetron allows 12 calls a minute and 10,000 a day per key. Stay under both.
  callsPerMinute: 11,
  dailyCallBudget: 9000,
  // When each market is open: an account is refreshed fast while the market of any of its strategies is.
  marketHours: [
    { name: 'India (NSE)', timezone: 'Asia/Kolkata', days: WEEKDAYS, start: '09:00', end: '15:45' },
    { name: 'US (NYSE)', timezone: 'America/New_York', days: WEEKDAYS, start: '09:30', end: '16:15' },
  ],
  // Where "today" starts and ends for the intraday P&L curve: this computer's time zone.
  timezone: LOCAL_TZ,
  // Day boundary for counting calls against the daily budget (assumed midnight IST, Tradetron's home).
  usageTimezone: 'Asia/Kolkata',
  // Fields asked for on GET /me/deployments. If the key lacks pnl:read the dashboard
  // retries without the P&L fields and shows a warning.
  deploymentFields: 'deployment_id,name,deployment_type,status,broker,open_positions,total_positions,capital,pnl,all_pnl,currency_code',
  accounts: [],
};

const PNL_FIELDS = new Set(['capital', 'pnl', 'all_pnl', 'last_pnl', 'currency_code']);

export function fieldsWithoutPnl(fields) {
  return fields
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f && !PNL_FIELDS.has(f))
    .join(',');
}

/** "India", "IN", "NSE", "INR" -> 'IN'; "US", "USA", "NYSE", "USD" -> 'US'. */
export function normalizeMarket(value) {
  const v = String(value || '').trim().toUpperCase();
  if (['IN', 'INDIA', 'NSE', 'BSE', 'MCX', 'INR'].includes(v)) return 'IN';
  if (['US', 'USA', 'NYSE', 'NASDAQ', 'USD'].includes(v)) return 'US';
  return null;
}

function slugify(name, used) {
  let base = String(name || 'account')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'account';
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

/** accounts.json may give one session object or a list of them. */
function normalizeMarketHours(value) {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : DEFAULTS.marketHours;
  return list.map((s) => ({ timezone: 'Asia/Kolkata', days: WEEKDAYS, start: '09:00', end: '15:45', ...s }));
}

function mergeDefaults(raw) {
  const merged = {
    ...DEFAULTS,
    ...raw,
    marketHours: normalizeMarketHours(raw.marketHours),
  };
  // TT_DATA_DIR lets a second copy (e.g. a test run) keep its own store.
  merged.dataDir = path.resolve(ROOT, process.env.TT_DATA_DIR || merged.dataDir);
  // on a server, keep everything on its one disk (TT_DATA_DIR): exports and the cache go there too
  merged.exportDir = path.resolve(ROOT, process.env.TT_EXPORT_DIR || (process.env.TT_DATA_DIR ? path.join(merged.dataDir, 'exports') : merged.exportDir));
  merged.cacheDir = path.resolve(ROOT, process.env.TT_CACHE_DIR || (process.env.TT_DATA_DIR ? path.join(merged.dataDir, '.cache') : '.cache'));
  if (process.env.TT_TIMEZONE) merged.timezone = process.env.TT_TIMEZONE;
  merged.onDemand = merged.refreshWhenClosed !== true;
  return merged;
}

/**
 * Loads accounts.json (or the file named by TT_CONFIG). Never throws: a problem is
 * returned as `setupError` so the dashboard can explain it in the browser.
 */
export async function loadConfig({ demo = false } = {}) {
  if (demo) {
    return {
      ...mergeDefaults({}),
      demo: true,
      refreshSeconds: 10,
      offHoursRefreshSeconds: 10,
      closedDeploymentRefreshMinutes: 1,
      listRefresh: 'always', // the demo has no API limits, and its numbers move with every refresh
      callsPerMinute: 600,
      dailyCallBudget: 1_000_000,
      accounts: [],
    };
  }

  const file = process.env.TT_CONFIG
    ? path.resolve(process.env.TT_CONFIG)
    : path.join(ROOT, 'accounts.json');

  let raw;
  // On a server there is no accounts.json: its whole text is in the TT_ACCOUNTS_JSON setting (a secret).
  const fromEnv = process.env.TT_ACCOUNTS_JSON;
  if (fromEnv != null && fromEnv.trim() !== '') {
    try {
      raw = parseJsonSetting(fromEnv);
    } catch (err) {
      return { ...mergeDefaults({}), accounts: [], setupError: `The TT_ACCOUNTS_JSON setting is not valid JSON: ${err.message}. Paste the whole accounts.json there.` };
    }
    return finish(raw, 'TT_ACCOUNTS_JSON');
  }
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    const setupError =
      err.code === 'ENOENT'
        ? `No accounts file found at ${file}. Copy accounts.example.json to accounts.json and add one Developer API key per Tradetron account.`
        : `Could not read ${file}: ${err.message}`;
    return { ...mergeDefaults({}), accounts: [], setupError };
  }
  return finish(raw, file);
}

/** A JSON setting: the JSON itself, or the same in base64 (some hosts mangle quotes or new lines). */
export function parseJsonSetting(text) {
  const t = String(text).trim();
  return JSON.parse(t.startsWith('{') || t.startsWith('[') ? t : Buffer.from(t, 'base64').toString('utf8'));
}

function finish(raw, file) {
  const config = mergeDefaults(raw);
  const used = new Set();
  const problems = [];
  const entries = (Array.isArray(raw.accounts) ? raw.accounts : []).filter((a) => a && a.enabled !== false);
  // A fixed "id" keeps an account's saved notifications and history when its name changes.
  // Reserve those first, so a name-based id never takes one of them.
  const explicitId = new Map();
  entries.forEach((a, i) => {
    if (a.id == null || a.id === '') return;
    const id = String(a.id).trim().toLowerCase();
    const label = String(a.name || `Account ${i + 1}`);
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      problems.push(`"${label}": id "${a.id}" can only use letters, digits, - and _. Using one made from the name instead.`);
    } else if (used.has(id)) {
      problems.push(`"${label}": id "${id}" is used by another account too. Using one made from the name instead.`);
    } else {
      used.add(id);
      explicitId.set(a, id);
    }
  });
  config.accounts = entries
    .map((a, i) => {
      const name = String(a.name || `Account ${i + 1}`);
      let apiKey = a.apiKey || '';
      if (!apiKey && a.apiKeyEnv) apiKey = process.env[a.apiKeyEnv] || '';
      apiKey = String(apiKey).trim().replace(/^["']|["']$/g, '');
      // A common paste slip: keeping the template's "ttk_" in front of the copied key.
      while (/^ttk_ttk_/i.test(apiKey)) apiKey = apiKey.slice(4);
      if (/paste|your_key|xxxx/i.test(apiKey)) {
        problems.push(`"${name}": still has the placeholder key. Paste the ttk_ key from Tradetron (Creator Hub → Developer API).`);
        apiKey = '';
      } else if (!apiKey) {
        problems.push(
          a.apiKeyEnv
            ? `"${name}": environment variable ${a.apiKeyEnv} is empty.`
            : `"${name}": no apiKey set.`,
        );
      } else if (!apiKey.startsWith('ttk_')) {
        problems.push(`"${name}": the key does not start with "ttk_". Use a Developer API key, not the signal auth-token.`);
      }
      if (a.market && !normalizeMarket(a.market)) {
        problems.push(`"${name}": market "${a.market}" is not recognised. Use "India" or "US".`);
      }
      // "accountOrder" sorts first among the keys, so it stays on top when a formatter sorts them;
      // "order" is still read for files written before.
      const orderKey = a.accountOrder != null && a.accountOrder !== '' ? 'accountOrder' : 'order';
      let order = null;
      if (a[orderKey] != null && a[orderKey] !== '') {
        order = Number(a[orderKey]);
        if (!Number.isFinite(order)) {
          problems.push(`"${name}": ${orderKey} "${a[orderKey]}" is not a number, so the account is listed after the numbered ones.`);
          order = null;
        }
      }
      // "set": a group label (1, 2, 10 ...) to filter the accounts by
      const set = a.set == null || String(a.set).trim() === '' ? null : String(a.set).trim();
      // "username": whose account it is ("alex"), or a list for an account several people share.
      // When any account has one, each person signs in at /u/<username>/ and sees only their own.
      const given = a.username == null || a.username === '' ? [] : Array.isArray(a.username) ? a.username : [a.username];
      const usernames = [];
      for (const u of given) {
        const ok = normalizeUsername(u);
        if (!ok) problems.push(`"${name}": username "${u}" can only use letters, digits, - and _ (up to 32), starting with a letter or digit.`);
        else if (!usernames.includes(ok)) usernames.push(ok);
      }
      return { id: explicitId.get(a) || slugify(name, used), name, apiKey, market: normalizeMarket(a.market), order, set, usernames, connect: a.connect === true, fileIndex: i };
    })
    // shown in "order" (smallest first); accounts without one come after, as they are in the file
    .sort((x, y) => (x.order ?? Infinity) - (y.order ?? Infinity) || x.fileIndex - y.fileIndex)
    .map(({ fileIndex, ...a }) => a);

  if (!config.accounts.length) {
    config.setupError = `${file} has no accounts. Add at least one { "name": ..., "apiKey": "ttk_..." } entry.`;
  }
  // With usernames, an account without a (valid) one is shown to nobody rather than to everyone.
  config.users = [...new Set(config.accounts.flatMap((a) => a.usernames))].sort();
  if (config.users.length) {
    for (const a of config.accounts) {
      if (!a.usernames.length) problems.push(`"${a.name}": no "username", so nobody sees it. Add "username": "${config.users[0]}" (or whose it is).`);
    }
  }
  // only a real true turns it on ("true" or 1 in the file would be a slip, not a decision)
  config.localNoAuth = raw.localNoAuth === true;
  if (raw.localNoAuth != null && typeof raw.localNoAuth !== 'boolean') {
    problems.push(`localNoAuth "${raw.localNoAuth}" must be true or false, without quotes. Leaving it off.`);
  }
  config.noPasswords = raw.noPasswords === true;
  if (raw.noPasswords != null && typeof raw.noPasswords !== 'boolean') {
    problems.push(`noPasswords "${raw.noPasswords}" must be true or false, without quotes. Leaving it off.`);
  }
  config.listRefresh = raw.listRefresh === 'always' ? 'always' : 'scheduled';
  if (raw.listRefresh != null && !['scheduled', 'always'].includes(raw.listRefresh)) {
    problems.push(`listRefresh "${raw.listRefresh}" is not "scheduled" or "always". Using "scheduled".`);
  }
  for (const key of ['listBeforeOpenMinutes', 'listAfterOpenMinutes']) {
    const n = Number(raw[key] ?? DEFAULTS[key]);
    if (!(n >= 0)) problems.push(`${key} "${raw[key]}" is not a number of minutes. Using ${DEFAULTS[key]}.`);
    config[key] = n >= 0 ? n : DEFAULTS[key];
  }
  const idle = Number(raw.idlePauseMinutes ?? DEFAULTS.idlePauseMinutes);
  if (!(idle >= 0)) problems.push(`idlePauseMinutes "${raw.idlePauseMinutes}" is not a number of minutes. Using ${DEFAULTS.idlePauseMinutes}.`);
  config.idlePauseMinutes = idle >= 0 ? idle : DEFAULTS.idlePauseMinutes;
  config.configWarnings = problems;
  config.configFile = file;
  config.configFromEnv = file === 'TT_ACCOUNTS_JSON';
  return config;
}
