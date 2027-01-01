/**
 * The dashboard's web server: the page, the local API and, when accounts.json gives accounts a
 * "username", one signed-in page per person at /u/<username>/ that sees only that person's accounts.
 */
import { SIGN_OUT } from './connect.js';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, normalizeUsername } from './config.js';
import { parseBasicAuth, parseCookies, SESSION_DAYS } from './auth.js';
import { Favorites, FAVORITES_USER } from './favorites.js';
import { freePath, renderFile, safeFileName } from './notifications.js';
import { openApiSpec } from './openapi.js';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

/** Tradetron-style envelope for the public local API. */
const ok = (res, data, status = 200, headers) => sendJson(res, status, { success: true, data }, headers);
const fail = (res, status, error, extra = {}) => sendJson(res, status, { success: false, error, ...extra });

const notFound = (res) => res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');

function redirect(res, to) {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }).end();
}

/** Content-Disposition with a readable UTF-8 name and an ASCII fallback. */
function attachment(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function formatOf(value) {
  const f = String(value || 'json').toLowerCase();
  if (!['json', 'csv', 'jsonl'].includes(f)) throw Object.assign(new Error('format must be json, csv or jsonl'), { status: 400 });
  return f;
}

const TYPES_BY_FORMAT = { csv: 'text/csv; charset=utf-8', jsonl: 'application/x-ndjson; charset=utf-8', json: 'application/json; charset=utf-8' };

function renderNotifications(result, format, { file = false } = {}) {
  if (format === 'json' && !file) return { type: TYPES_BY_FORMAT.json, body: JSON.stringify({ success: true, data: result }, null, 2) };
  return { type: TYPES_BY_FORMAT[format], body: renderFile(result.notifications, format) };
}

/**
 * Shows the exports folder in Explorer (or Finder / the file manager). With a file or folder
 * inside it (as Save and Export all return), that one is selected. Nothing outside it is opened.
 */
async function openExports(root, target, { launch = true } = {}) {
  await mkdir(root, { recursive: true });
  let pick = null;
  if (target) {
    const full = path.resolve(root, String(target));
    if (!full.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
      throw Object.assign(new Error('Only files inside the exports folder can be shown.'), { status: 400 });
    }
    try {
      await stat(full);
      pick = full;
    } catch {
      // gone (moved or deleted): just open the folder
    }
  }
  const run = (cmd, args, opts = {}) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', ...opts });
    child.on('error', (err) => console.error(`Could not open the exports folder: ${err.message}`));
    child.unref();
  };
  if (!launch) {
    // tests
  } else if (process.platform === 'win32') {
    // explorer wants /select,"C:\path" as one argument; Windows file names cannot contain quotes
    run('explorer.exe', [pick ? `/select,"${pick}"` : `"${root}"`], { windowsVerbatimArguments: true });
  } else if (process.platform === 'darwin') run('open', pick ? ['-R', pick] : [root]);
  else run('xdg-open', [pick ? path.dirname(pick) : root]);
  return { folder: root, selected: pick };
}

/** Filters sent by the page as { filters: {…} } become query parameters. */
function filtersToParams(filters) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters || {})) if (v != null && v !== '') params.set(k, String(v));
  return params;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const boundToLoopback = (h) => LOOPBACK.has(h) || h === '127.0.0.1';

/** What the sign-in tab shows: how it went, then on to Tradetron's sign-out. */
function signedInPage(note, signOut) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const on = signOut ? `<meta http-equiv="refresh" content="${note.startsWith('Not') ? 12 : 3};url=${esc(signOut)}">` : '';
  const then = signOut ? '<p>Signing this browser out of Tradetron, so you can connect the next account…</p>' : '';
  return `<!doctype html><meta charset="utf-8">${on}<title>Tradetron sign-in</title><body style="font:16px system-ui;margin:40px;max-width:640px"><p>${esc(note)}</p>${then}`;
}

/**
 * Only answer requests addressed to this machine by name (blocks DNS-rebinding pages), and
 * only accept POSTs from this dashboard's own page or from scripts (no browser Origin).
 */
function allowed(req, host, publicServer = false) {
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const name = hostHeader.replace(/:\d+$/, '');
  if (boundToLoopback(host) && !(LOOPBACK.has(name) || name.endsWith('.localhost'))) return 'Host not allowed';
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    // behind a host's proxy the address the visitor used may arrive as X-Forwarded-Host
    const forwardedHost = publicServer ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase() : '';
    if (origin) {
      try {
        const o = new URL(origin).host.toLowerCase();
        if (o !== hostHeader && (!forwardedHost || o !== forwardedHost)) return 'Cross-site request refused';
      } catch {
        return 'Cross-site request refused';
      }
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return 'Send JSON (Content-Type: application/json)';
  }
  return null;
}

async function readBody(req, max = 10_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error(`Too much data in one request (over ${Math.round(max / 1_000_000) || max / 1000} ${max >= 1_000_000 ? 'MB' : 'KB'}).`), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function serveStatic(res, rel) {
  const file = path.resolve(PUBLIC, decodeURIComponent(rel).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
}

/** The sign-in cookie of one person; its Path keeps it to that person's pages. */
const cookieName = (username) => `ttdash_${username.replace(/-/g, '_')}`;
function sessionCookie(username, token, { remember = false, secure = false } = {}) {
  const parts = [`${cookieName(username)}=${token}`, `Path=/u/${username}/`, 'HttpOnly', 'SameSite=Strict'];
  if (remember) parts.push(`Max-Age=${SESSION_DAYS * 86_400}`);
  if (secure) parts.push('Secure'); // only ever sent over HTTPS
  return parts.join('; ');
}
const clearCookie = (username, secure = false) => `${cookieName(username)}=; Path=/u/${username}/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

/** The protocol the visitor used, as told by the host's proxy (only trusted on a server). */
const forwardedProto = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();

/**
 * dashboard: the Dashboard. auth: an Auth (sign-in is on when any account has a username).
 * launchExplorer: false in tests, so "Open exports folder" opens nothing.
 */
export function createHandler({ dashboard, config, auth, host, port, launchExplorer = true, publicServer = false, brokers = null, sidFetcher = null }) {
  const favorites = new Favorites(path.join(config.dataDir, 'favorites.json'));
  return async (req, res) => {
    const signIn = auth.enabled;
    // noPasswords (accounts.json): /u/<username>/ opens with no password, on any host. The username in the address is
    // the only key; the address / alone is still no page and its API still needs a sign-in.
    const passwordless = signIn && config.noPasswords === true;
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    // on a server: HTTPS only (the host's proxy says how the visitor came in)
    const secure = publicServer && forwardedProto(req) === 'https';
    if (publicServer && forwardedProto(req) === 'http') {
      res.writeHead(301, { Location: `https://${req.headers['x-forwarded-host'] || req.headers.host}${req.url}` }).end();
      return;
    }
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (publicServer) res.setHeader('X-Robots-Tag', 'noindex, nofollow'); // keep it out of search engines
    const refused = allowed(req, host, publicServer);
    if (refused) return fail(res, 403, refused);
    try {
      // Tradetron sends the browser back here after "Connect"; only a sign-in started here is accepted (see connect.js)
      if (req.method === 'GET' && url.pathname === '/connect/callback' && dashboard.connect) {
        let note = 'Connected. You can close this tab and go back to the dashboard.';
        let signOut = null;
        try {
          signOut = (await dashboard.connect.finish(url.searchParams)).signOut;
        } catch (err) {
          note = `Not connected: ${err.message}`;
          signOut = err.signOut || null;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        return res.end(signedInPage(note, signOut));
      }

      // ---- whose page: /u/<username>/… (with sign-in on), or the whole dashboard at / (sign-in off)
      let pathname = url.pathname;
      let pageUser = null;
      const m = /^\/u\/([^/]*)(\/.*)?$/.exec(pathname);
      if (m) {
        if (!signIn) return redirect(res, '/');
        let raw = m[1];
        try {
          raw = decodeURIComponent(raw);
        } catch {
          // keep as is: fails the check below
        }
        pageUser = normalizeUsername(raw);
        if (!pageUser || (passwordless && !auth.users.has(pageUser) && pageUser !== FAVORITES_USER)) return fail(res, 404, 'No such page.');
        if (pageUser !== m[1] || m[2] == null) return redirect(res, `/u/${pageUser}${m[2] || '/'}${url.search}`);
        pathname = m[2];
      }
      const base = pageUser ? `/u/${pageUser}` : '';
      // localNoAuth (accounts.json): on this PC only, a call to /api/... with no sign-in at all sees every
      // account. Not under /u/<username>/ (that is someone's page), and never on a server, whatever the
      // setting says. Credentials that are sent still count: they see their own accounts, a wrong one is refused.
      const noAuthHere = signIn && !pageUser && !publicServer && !config.hosted && config.localNoAuth === true;

      // ---- who is asking: the page's sign-in cookie, or a script's username and password (Basic)
      let who = null;
      if (signIn) {
        await auth.reloadPasswords();
        const basic = parseBasicAuth(req.headers.authorization);
        if (basic) {
          const u = normalizeUsername(basic.username);
          if (!u || (pageUser && u !== pageUser) || !(await auth.checkPassword(u, basic.password))) {
            return fail(res, 401, 'Wrong username or password.');
          }
          who = u;
        } else if (pageUser) {
          const token = parseCookies(req.headers.cookie)[cookieName(pageUser)];
          if (auth.sessionUser(token) === pageUser) who = pageUser;
          else if (passwordless && (auth.users.has(pageUser) || pageUser === FAVORITES_USER)) who = pageUser; // noPasswords: the address is the key
        }
      }

      // ---- the Swagger page and its API description are for the PC only, never on a server (Vercel)
      if (config.hosted && (pathname === '/docs' || pathname.startsWith('/docs/') || pathname === '/api/openapi.json')) {
        return notFound(res);
      }

      // ---- open to everyone: the launcher's status (no names), the API description, sign-in and sign-out
      if (pathname === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, dashboard.getStatus({ signIn }));
      }
      if (pathname === '/api/openapi.json' && req.method === 'GET') {
        return sendJson(res, 200, openApiSpec({ origin: `http://${req.headers.host || `localhost:${port}`}${base}`, signIn, localNoAuth: noAuthHere }));
      }
      if (pathname === '/api/login' && req.method === 'POST') {
        if (!signIn) return fail(res, 400, 'Sign-in is off: no account in accounts.json has a "username".');
        const body = await readBody(req);
        // the address says whose page it is; "username" in the body only for calls to /api/login
        const u = pageUser || normalizeUsername(body.username);
        const wrong = pageUser ? 'Wrong password.' : 'Wrong username or password.';
        if (!u || !auth.users.has(u)) return fail(res, 401, wrong);
        if (!auth.hasPassword(u)) {
          return fail(
            res,
            409,
            config.hosted
              ? `No password is set for ${u} on this server yet. Set it on your PC (start-dashboard.bat, option 3), then copy passwords.json into the server's TT_PASSWORDS_JSON setting.`
              : `No password is set for ${u} yet. On this PC, run start-dashboard.bat and choose 3 (Set a password).`,
          );
        }
        if (!(await auth.checkPassword(u, String(body.password ?? '')))) return fail(res, 401, wrong);
        const remember = Boolean(body.remember);
        const token = await auth.createSession(u, { remember });
        return ok(res, { username: u, page: `/u/${u}/` }, 200, { 'Set-Cookie': sessionCookie(u, token, { remember, secure }) });
      }
      if (pathname === '/api/logout' && req.method === 'POST') {
        if (pageUser) {
          await auth.endSession(parseCookies(req.headers.cookie)[cookieName(pageUser)]);
          return ok(res, { signed_out: true, page: `/u/${pageUser}/` }, 200, { 'Set-Cookie': clearCookie(pageUser, secure) });
        }
        return ok(res, { signed_out: false });
      }

      // ---- with sign-in on there is no page at /: each person opens their own address, and
      // nothing here names who uses the dashboard
      // (the Swagger page at /docs is not one of them: it names nobody, and it is not served on a server)
      const isPage = ['/', '/index.html', '/login.html'].includes(pathname);
      if (req.method === 'GET' && isPage && signIn && !pageUser) return notFound(res);

      // ---- the page: the dashboard once signed in, else the password form
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return serveStatic(res, signIn && !who ? 'login.html' : 'index.html');
      }
      if (req.method === 'GET' && pathname === '/login.html') return serveStatic(res, signIn ? 'login.html' : 'index.html');
      if (req.method === 'GET' && pathname === '/docs') return redirect(res, `${base}/docs/`);
      if (req.method === 'GET' && pathname === '/docs/') return serveStatic(res, 'docs/index.html');

      if (pathname.startsWith('/api/')) {
        if (signIn && !who && !noAuthHere) {
          return fail(res, 401, pageUser ? 'Signed out. Reload the page to sign in again.' : 'Sign in: send your dashboard username and password (HTTP Basic), or use your own page.');
        }
        // with sign-in on, everything below sees only this person's accounts and export folder
        // (with localNoAuth and no sign-in: every account, and the exports folder itself)
        await favorites.load();
        const scope = signIn && who ? (who === FAVORITES_USER && !auth.users.has(who) ? dashboard.forFavorites(favorites) : dashboard.forUser(who)) : dashboard;
        const exportDir = signIn && who ? path.join(config.exportDir, who) : config.exportDir;
        // nothing is fetched while no page is open: a page asking is what refreshes its accounts
        // (an address under /api/accounts/<id>/ is about that account only: only that one is refreshed)
        // (reading saved positions asks Tradetron for nothing, so it refreshes nothing)
        if (config.onDemand && !pathname.startsWith('/api/positions') && !pathname.startsWith('/api/reports') && !pathname.startsWith('/api/connect') && !pathname.startsWith('/api/broker-logins')) {
          const only = /^\/api\/accounts\/([^/]+)\//.exec(pathname);
          await scope.refreshDue({ accountId: only ? decodeURIComponent(only[1]) : null });
        }
        // broker logins hold passwords: with sign-in on each person sees their own
        if (pathname.startsWith('/api/broker-logins')) {
          if (!brokers) return fail(res, 400, config.hosted ? 'To use this here, add SUPABASE_URL, SUPABASE_SECRET_KEY and TT_BROKER_KEY to the server\'s settings, then redeploy.' : 'Broker logins are not available here.');
          if (signIn && !who) return fail(res, 401, 'Open your own page to use your broker logins.');
          // on the internet a password is asked for, unless noPasswords opens the whole page, broker logins too
          if ((config.hosted || publicServer) && !passwordless) {
            if (!signIn) return fail(res, 403, 'Turn on sign-in to use broker logins on a server.');
            if (!auth.hasPassword(who)) return fail(res, 403, `Set a password for ${who} (TT_PASSWORDS_JSON) to use broker logins on a server.`);
            const proven = Boolean(parseBasicAuth(req.headers.authorization)) || auth.sessionUser(parseCookies(req.headers.cookie)[cookieName(who)]) === who;
            if (!proven) return fail(res, 403, 'Enter your dashboard password to use the broker logins.', { needPassword: true });
          }
          return await brokerApi(req, res, pathname, signIn ? who : null);
        }
        if (pathname === '/api/favorites') {
          const ids = scope.workers.map((w) => w.account.id);
          if (req.method === 'POST') {
            const body = await readBody(req);
            await favorites.set(body.kind, body.id, body.on !== false, ids);
          }
          return sendJson(res, 200, favorites.forAccounts(ids));
        }
        return await api(req, res, pathname, url, scope, exportDir);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      return serveStatic(res, pathname);
    } catch (err) {
      if (err instanceof SyntaxError) return fail(res, 400, `Bad JSON: ${err.message}`);
      return fail(res, err.status && err.status < 500 ? err.status : 500, err.message);
    }
  };

  async function brokerApi(req, res, pathname, owner) {
    if (pathname === '/api/broker-logins' && req.method === 'GET') return sendJson(res, 200, { logins: await brokers.list(owner), online: brokers.online });
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (pathname === '/api/broker-logins') return ok(res, await brokers.save(body, owner));
      if (pathname === '/api/broker-logins/remove') return ok(res, await brokers.remove(body.id, owner));
      if (pathname === '/api/broker-logins/code') return ok(res, await brokers.code(body.id, owner));
      if (pathname === '/api/broker-logins/run') return ok(res, await brokers.run(body.id, owner));
    }
    return fail(res, 404, `No such endpoint: ${req.method} ${pathname}.`);
  }

  async function api(req, res, pathname, url, dash, exportDir) {
    if (pathname === '/api/accounts' && req.method === 'GET') {
      return ok(res, { accounts: dash.listAccounts() });
    }
    if (pathname === '/api/notifications' && req.method === 'GET') {
      const format = formatOf(url.searchParams.get('format'));
      const result = await dash.queryNotifications(url.searchParams);
      const download = /^(1|true|yes)$/i.test(url.searchParams.get('download') || '');
      const { type, body } = renderNotifications(result, format, { file: download });
      const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Total-Count': String(result.total) };
      if (download) {
        const name = safeFileName(url.searchParams.get('filename') || result.default_filename);
        headers['Content-Disposition'] = attachment(`${name}.${format}`);
      }
      res.writeHead(200, headers);
      return res.end(body);
    }
    if (pathname === '/api/notifications/save' && req.method === 'POST') {
      const body = await readBody(req);
      const params = filtersToParams(body.filters);
      if (!params.has('limit')) params.set('limit', '200000');
      const format = formatOf(body.format || 'csv');
      const result = await dash.queryNotifications(params);
      const name = safeFileName(body.filename || result.default_filename);
      await mkdir(exportDir, { recursive: true });
      const file = await freePath(exportDir, name, format);
      await writeFile(file, renderNotifications(result, format, { file: true }).body, 'utf8');
      return ok(res, { path: file, file: path.basename(file), rows: result.count, total: result.total }, 201);
    }
    if (pathname === '/api/exports/open' && req.method === 'POST') {
      if (config.hosted) return fail(res, 400, 'The exports folder is on the server, so it cannot be opened here. Use Download instead.');
      const body = await readBody(req);
      return ok(res, await openExports(exportDir, body.path || null, { launch: launchExplorer }));
    }
    if (pathname === '/api/notifications/import' && req.method === 'POST') {
      const body = await readBody(req, 50_000_000);
      const result = await dash.importNotifications(body);
      return ok(res, result, result.added ? 201 : 200);
    }
    if (pathname === '/api/notifications/export-all' && req.method === 'POST') {
      const body = await readBody(req);
      const result = await dash.exportAll(filtersToParams(body.filters), { format: formatOf(body.format || 'csv'), dir: exportDir });
      return ok(res, result, result.files.length ? 201 : 200);
    }
    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, dash.getState());
    }
    // one account, or one of its strategies: nothing else is read from Tradetron
    const one = /^\/api\/accounts\/([^/]+)\/(state|refresh|deployments\/([^/]+)\/refresh)$/.exec(pathname);
    if (one) {
      const accountId = decodeURIComponent(one[1]);
      if (!dash.findWorker(accountId)) return fail(res, 404, 'No such account.');
      if (one[2] === 'state' && req.method === 'GET') return sendJson(res, 200, dash.getState({ accountId }));
      if (one[2] !== 'state' && req.method === 'POST') {
        const depId = one[3] ? decodeURIComponent(one[3]) : null;
        if (!dash.refreshOne(accountId, depId)) return fail(res, 404, 'No such strategy in this account.');
        return sendJson(res, 202, { queued: 1, account: accountId, deployment: depId });
      }
      return fail(res, 405, 'Use GET for /state and POST for /refresh.');
    }
    // positions saved on this computer, for the page's date picker
    if (pathname === '/api/positions/dates' && req.method === 'GET') {
      return sendJson(res, 200, { dates: await dash.savedPositionDates() });
    }
    if (pathname === '/api/positions' && req.method === 'GET') {
      const date = url.searchParams.get('date') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, 'Pass date=YYYY-MM-DD.');
      return sendJson(res, 200, await dash.savedPositions(date));
    }
    if (pathname === '/api/publish' && req.method === 'POST') {
      if (!dash.publisher) return fail(res, 400, 'Publishing is set up on the PC only: put the Supabase secret key in supabase.local.json, then restart.');
      return ok(res, await dash.publisher.publish());
    }
    const connecting = /^\/api\/connect\/([^/]+)\/(start|sync|disconnect)$/.exec(pathname);
    if (connecting && req.method === 'POST') {
      const id = decodeURIComponent(connecting[1]);
      if (config.hosted || !dash.connectable(id)) return fail(res, 404, 'This account cannot be connected (this PC only, with "connect": true in accounts.json).');
      if (connecting[2] === 'start') return ok(res, { url: await dash.connect.begin(id) });
      if (connecting[2] === 'disconnect') await dash.connect.disconnect(id);
      else await dash.connect.sync(id, { pnl: true });
      return ok(res, { ...dash.connect.status(id), ...(connecting[2] === 'disconnect' ? { url: SIGN_OUT } : {}) });
    }
    // External / shared strategy SIDs: fetch data via Connect OAuth token
    // External / shared strategy SIDs
    const extSidCookie = /^\/api\/accounts\/([^/]+)\/external-sids\/cookie$/.exec(pathname);
    if (extSidCookie && sidFetcher && req.method === 'POST') {
      const accountId = decodeURIComponent(extSidCookie[1]);
      if (!dash.findWorker(accountId)) return fail(res, 404, 'No such account.');
      if (config.hosted || publicServer) return fail(res, 400, 'External SIDs are on this PC only.');
      const body = await readBody(req, 100_000);
      if (!body.cookie) return fail(res, 400, 'Send { cookie: "..." }');
      await sidFetcher.saveCookie(accountId, body.cookie);
      return ok(res, { saved: true });
    }

    const extSid = /^\/api\/accounts\/([^/]+)\/external-sids(?:\/(\d+)(?:\/(fetch|counters|counter\/(\d+)|dates|date\/(\d{4}-\d{2}-\d{2})))?)?$/.exec(pathname);
    if (extSid && sidFetcher) {
      const accountId = decodeURIComponent(extSid[1]);
      if (!dash.findWorker(accountId)) return fail(res, 404, 'No such account.');
      if (config.hosted || publicServer) return fail(res, 400, 'External SIDs are on this PC only.');
      const sid = extSid[2];
      const sub = extSid[3];
      const counterArg = extSid[4];
      const dayArg = extSid[5];

      // GET  /api/accounts/:id/external-sids  → list all SIDs with summaries + cookie status
      if (!sid && req.method === 'GET') {
        const sids = await sidFetcher.getSids(accountId);
        const list = await Promise.all(sids.map((s) => sidFetcher.summary(accountId, s)));
        const hasCookie = await sidFetcher.hasCookie(accountId);
        return ok(res, { sids: list, hasCookie });
      }

      // POST /api/accounts/:id/external-sids  { sid }  → add a SID
      if (!sid && req.method === 'POST') {
        const body = await readBody(req);
        const added = await sidFetcher.addSid(accountId, body.sid);
        return ok(res, { sid: added }, 201);
      }

      // DELETE /api/accounts/:id/external-sids/:sid  → remove a SID
      if (sid && !sub && req.method === 'DELETE') {
        await sidFetcher.removeSid(accountId, sid);
        return ok(res, { removed: sid });
      }

      // GET /api/accounts/:id/external-sids/:sid → summary
      if (sid && !sub && req.method === 'GET') {
        const s = await sidFetcher.summary(accountId, sid);
        return ok(res, s);
      }

      // POST /api/accounts/:id/external-sids/:sid/fetch → trigger background fetch (uses stored cookie)
      if (sid && sub === 'fetch' && req.method === 'POST') {
        const st = sidFetcher.getState(accountId, sid);
        if (st.fetching) return ok(res, { queued: false, message: 'Already fetching.' });
        sidFetcher.fetchSid(accountId, sid).catch(() => {});
        return ok(res, { queued: true });
      }

      // GET /api/accounts/:id/external-sids/:sid/counters → list fetched counters
      if (sid && sub === 'counters' && req.method === 'GET') {
        const counters = await sidFetcher.getFetchedCounters(accountId, sid);
        return ok(res, { sid, counters });
      }

      // GET .../:sid/dates → the India days with orders; GET .../:sid/date/:YYYY-MM-DD → that day's orders, flat
      if (sid && sub === 'dates' && req.method === 'GET') {
        const idx = await sidFetcher.getDateIndex(accountId, sid);
        return ok(res, { sid, dates: Object.keys(idx.dates).sort(), byDay: idx.dates });
      }
      if (sid && dayArg && req.method === 'GET') {
        return ok(res, { sid, date: dayArg, rows: await sidFetcher.getDayRows(accountId, sid, dayArg) });
      }

      // GET /api/accounts/:id/external-sids/:sid/counter/:n → one counter's data
      if (sid && counterArg && req.method === 'GET') {
        const data = await sidFetcher.getCounterData(accountId, sid, Number(counterArg));
        if (!data) return fail(res, 404, `Counter ${counterArg} not fetched yet.`);
        return ok(res, data);
      }
    }

    if (pathname === '/api/reports' && req.method === 'GET') {
      return sendJson(res, 200, dash.reportData());
    }
    if (pathname.startsWith('/api/reports/import') && req.method === 'POST') {
      if (config.hosted) return fail(res, 400, 'Import on the PC: the server has no lasting disk, so imported days would be lost.');
      if (pathname === '/api/reports/import/remove') return ok(res, await dash.removeImportedHistory());
      if (pathname === '/api/reports/import') return ok(res, await dash.importHistory(await readBody(req, 20_000_000)));
    }
    if (pathname === '/api/history' && req.method === 'GET') {
      return sendJson(res, 200, dash.getHistory());
    }
    if (pathname === '/api/refresh' && req.method === 'POST') {
      const body = await readBody(req);
      const n = dash.requestRefresh(body.accountId || null, body.deploymentId || null);
      return sendJson(res, 202, { queued: n });
    }
    if (pathname === '/api/raw' && req.method === 'GET') {
      const raw = dash.getRaw(url.searchParams.get('account'), url.searchParams.get('deployment'));
      return sendJson(res, raw == null ? 404 : 200, raw ?? { error: 'Nothing fetched yet for that account/deployment.' });
    }
    return fail(res, 404, `No such endpoint: ${req.method} ${pathname}.${config.hosted ? '' : ' See the list at docs/.'}`);
  }
}
