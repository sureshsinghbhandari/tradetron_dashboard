/**
 * The daily broker token: signs in to Shoonya (Finvasia) the way its own login page does, which sends
 * the browser back to Tradetron with a code, and Tradetron makes the day's token from it.
 *
 *   1. Tradetron's /auth/<id> address redirects to Shoonya with the app's client_id
 *   2. QuickAuth: user ID, SHA-256 of the password, and the authenticator code
 *   3. GetAuthCode: redirects back to Tradetron
 *
 * These are the login page's own requests, not a published API, so Shoonya may change them.
 * The password and authenticator secret are only ever sent to api.shoonya.com, and are never logged.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { callCloud } from './cloud.js';
import { writeFileAtomic } from './notifications.js';

const SHOONYA = 'https://api.shoonya.com';
const API = `${SHOONYA}/NorenWClientAPI/`;
const APK_VERSION = 'W2_20260827'; // the login page's own version string
const APP_KEY_SALT = 'S3cur3!d';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/* ---------- authenticator code (RFC 6238) */

/** The secret key from "add authenticator", or the whole otpauth:// address behind its QR code. */
export function cleanSecret(value) {
  let s = String(value || '').trim();
  if (/^otpauth:\/\//i.test(s)) s = new URL(s).searchParams.get('secret') || '';
  s = s.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{16,}$/.test(s)) {
    throw bad('The authenticator secret is the long key of letters A-Z and digits 2-7 (not the 6-digit code).');
  }
  return s;
}

function base32(secret) {
  let bits = '';
  for (const c of secret) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
}

export function totp(secret, now = Date.now(), digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const mac = createHmac('sha1', base32(cleanSecret(secret))).update(counter).digest();
  const at = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

/* ---------- the sign-in */

/** Only a Tradetron broker address, as copied from Tradetron's "Generate token" link. */
export function cleanAuthUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw bad('Paste the whole login address, starting with https://');
  }
  if (url.protocol !== 'https:' || !/\.broker\.tradetron\.(tech|com)$/.test(url.hostname)) {
    throw bad('The login address must be a Tradetron broker address, such as https://finvasiav4.broker.tradetron.tech/auth/1234567');
  }
  return url.href;
}

const isTradetron = (url) => url.protocol === 'https:' && /(^|\.)tradetron\.(tech|com)$/.test(url.hostname);

/** The text of Tradetron's last page, short, without long codes. */
const pageText = (html) =>
  String(html)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[A-Za-z0-9_-]{24,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/**
 * Makes the day's token for one login. Resolves with what Tradetron answered; throws with the reason.
 * Nothing is retried: repeated wrong sign-ins can lock a broker account.
 */
export async function generateToken(login, { fetchImpl = fetch, now = () => Date.now(), wait = sleep } = {}) {
  const userId = String(login.userId || '').trim().toUpperCase();
  const jar = new Map(); // Tradetron's cookies, per host
  const get = async (url, init = {}) => {
    const cookies = jar.get(url.hostname);
    const res = await fetchImpl(url.href, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: { 'User-Agent': USER_AGENT, ...(cookies ? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...init.headers },
    });
    for (const line of res.headers.getSetCookie?.() || []) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      if (i > 0) {
        if (!jar.has(url.hostname)) jar.set(url.hostname, new Map());
        jar.get(url.hostname).set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    }
    return res;
  };
  const location = (res, from) => (res.status >= 300 && res.status < 400 && res.headers.get('location') ? new URL(res.headers.get('location'), from) : null);

  // 1. which Shoonya app Tradetron wants signed in
  let url = new URL(cleanAuthUrl(login.authUrl));
  let shoonya = null;
  for (let hop = 0; hop < 5 && !shoonya; hop++) {
    const res = await get(url);
    const next = location(res, url);
    if (!next) throw new Error(`Tradetron did not redirect to Shoonya (HTTP ${res.status}). Check the login address.`);
    if (next.origin === SHOONYA) shoonya = next;
    else if (isTradetron(next)) url = next;
    else throw new Error(`Tradetron redirected to ${next.hostname}, not Shoonya. Only Shoonya (Finvasia) logins are supported.`);
  }
  const appKey = shoonya?.searchParams.get('client_id') || shoonya?.searchParams.get('api_key');
  if (!appKey) throw new Error('No Shoonya app key in the login address Tradetron gave.');
  const state = shoonya.searchParams.get('state');

  const post = async (endpoint, body, type) =>
    get(new URL(API + endpoint), { method: 'POST', body, headers: { 'Content-Type': type, Origin: SHOONYA, Referer: `${SHOONYA}/OAuthlogin/` } });
  const answerOf = async (res) => {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { emsg: `HTTP ${res.status}` };
    }
  };

  // 2. sign in; a code about to run out is waited out
  const left = 30_000 - (now() % 30_000);
  if (left < 4000) await wait(left + 500);
  const auth = await post(
    'QuickAuth',
    `jData=${JSON.stringify({
      apkversion: APK_VERSION,
      uid: userId,
      pwd: sha256(String(login.password)),
      factor2: totp(login.totpSecret, now()),
      appkey: sha256(`${userId}|${APP_KEY_SALT}`),
      imei: randomUUID(),
      addldivinf: USER_AGENT,
      app_key: appKey,
      source: 'API',
      vc: 'NOREN_API',
    })}`,
    'application/x-www-form-urlencoded',
  );
  const session = await answerOf(auth);
  if (session.stat !== 'Ok' || !session.susertoken) throw new Error(`Shoonya refused the sign-in: ${session.emsg || `HTTP ${auth.status}`}`);

  // 3. ask for the code, sent the way the page's own form sends it (text/plain)
  const request = { app_key: appKey, ...(state ? { state } : {}) };
  const code = await post('GetAuthCode', `jData=${JSON.stringify(request)}&jKey=${session.susertoken}\r\n`, 'text/plain');
  url = location(code, new URL(API));
  if (!url) throw new Error(`Shoonya gave no authorisation code: ${(await answerOf(code)).emsg || `HTTP ${code.status}`}`);

  // follow it back to Tradetron, and nowhere else
  for (let hop = 0; hop < 8; hop++) {
    if (!isTradetron(url)) throw new Error(`Shoonya sent the code to ${url.hostname}, not Tradetron, so it was not followed.`);
    const res = await get(url);
    const next = location(res, url);
    if (next) {
      url = next;
      continue;
    }
    const text = pageText(await res.text());
    if (!res.ok || /\b(error|failed|failure|invalid|expired|denied|unsuccessful)\b/i.test(text)) {
      throw new Error(`Tradetron did not accept it (HTTP ${res.status}): ${text || 'no message'}`);
    }
    return { message: text ? `Tradetron answered: ${text}` : 'Sent to Tradetron.' };
  }
  throw new Error('Too many redirects on the way back to Tradetron.');
}

/* ---------- the daily run time, India time */

export const DEFAULT_RUN_AT = '08:30';
const IST_MS = 5.5 * 3_600_000; // India has no summer time
const LATE_MS = 4 * 3_600_000; // GitHub starts scheduled runs late; after this the day is left alone

const istDay = (now) => new Date(now + IST_MS).toISOString().slice(0, 10);

/** Whether a scheduled check at `now` should sign this login in: its time has come, and not done today. */
export function isDue(login, now = Date.now()) {
  const runAt = login.runAt ?? DEFAULT_RUN_AT;
  if (!runAt) return false;
  const day = istDay(now);
  const late = now - Date.parse(`${day}T${runAt}:00+05:30`);
  return late >= 0 && late < LATE_MS && login.autoDay !== day;
}

/* ---------- where the saved logins live */

export const parseLogins = (text) => {
  const parsed = JSON.parse(text);
  return Array.isArray(parsed?.logins) ? parsed.logins : [];
};

/** broker-logins.local.json on this PC, as plain text. read(): null when there is none yet. */
export function fileSource(file) {
  return {
    async read() {
      try {
        return parseLogins(await readFile(file, 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        // never the parser's own message: it can quote the text, passwords included
        throw new Error(`${path.basename(file)} can't be read: ${err.code || 'it is not valid JSON'}`);
      }
    },
    async write(logins) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, JSON.stringify({ logins }, null, 2) + '\n');
    },
    remove: () => rm(file, { force: true }),
  };
}

/** The key that locks the online copy: TT_BROKER_KEY, else broker-key.local, made on first use. */
export async function brokerKey(file, env = process.env.TT_BROKER_KEY) {
  if (env?.trim()) return env.trim();
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const key = randomBytes(32).toString('base64url');
  await writeFile(file, key + '\n', { flag: 'wx' });
  return key;
}

const ROW = 'broker-logins.enc'; // the website's download skips it (see ALLOWED in cloud.js)
const cipherKey = (key) => createHash('sha256').update(`broker-logins\n${key}`).digest();

export function seal(logins, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(key), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ logins }), 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function unseal(box, key) {
  try {
    const open = createDecipheriv('aes-256-gcm', cipherKey(key), Buffer.from(box.iv, 'base64'));
    open.setAuthTag(Buffer.from(box.tag, 'base64'));
    return parseLogins(Buffer.concat([open.update(Buffer.from(box.data, 'base64')), open.final()]).toString('utf8'));
  } catch {
    throw new Error('The saved broker logins can\'t be unlocked: TT_BROKER_KEY is not the key they were saved with.');
  }
}

/** One encrypted row in the Supabase table the dashboard already uses, so the daily run reads what the page saved. */
export function cloudSource({ settings, key, fetchImpl = fetch }) {
  return {
    async read() {
      const rows = await (await callCloud(settings, `?select=content&path=eq.${ROW}`, { fetchImpl })).json();
      return rows.length ? unseal(rows[0].content, key) : null;
    },
    async write(logins) {
      await callCloud(settings, '?on_conflict=path', {
        method: 'POST',
        fetchImpl,
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        // an old date, so the website does not take a change here for newly published data
        body: JSON.stringify([{ path: ROW, updated_at: '1970-01-01T00:00:00Z', content: seal(logins, key) }]),
      });
    },
  };
}

/* ---------- the saved logins */

export class BrokerLogins {
  /**
   * source: where they are kept (none: in memory, as in the demo). earlier: a file whose logins move to
   * source the first time it is empty. canRun: false in the demo, which signs in nowhere.
   */
  constructor({ source = null, earlier = null, online = false, canRun = true, run = generateToken } = {}) {
    this.source = source;
    this.earlier = earlier;
    this.online = online;
    this.canRun = canRun;
    this.generate = run;
    this.logins = [];
    this.running = new Set();
    this.queue = Promise.resolve();
  }

  /** Read every time, so what the daily run or another copy saved shows. */
  async load() {
    if (!this.source) return this.logins;
    let found = await this.source.read();
    if (found === null && this.earlier) {
      found = await this.earlier.read();
      if (found) {
        await this.source.write(found);
        await this.earlier.remove(); // no plain-text copy left behind
      }
    }
    this.logins = found || [];
    return this.logins;
  }

  /** One change at a time, on what is saved now. */
  change(fn) {
    const done = this.queue.then(async () => {
      await this.load();
      const out = fn(this.logins);
      await this.source?.write(this.logins);
      return out;
    });
    this.queue = done.catch(() => {});
    return done;
  }

  /** owner: the signed-in person, who only sees their own; null (sign-in off) sees all. */
  mine(logins, owner) {
    return owner == null ? logins : logins.filter((l) => l.owner === owner);
  }

  find(logins, id, owner) {
    const login = this.mine(logins, owner).find((l) => l.id === id);
    if (!login) throw bad('No such broker login.', 404);
    return login;
  }

  /** What the page gets: never the password or the secret. */
  async list(owner = null) {
    await this.load();
    return this.mine(this.logins, owner).map(({ id, name, userId, authUrl, runAt = DEFAULT_RUN_AT, lastRun }) => ({ id, name, userId, authUrl, runAt, lastRun: lastRun || null, running: this.running.has(id) }));
  }

  /** Adds, or with an id changes; an empty password or secret keeps the saved one. */
  save(input, owner = null) {
    const text = (v) => String(v ?? '').trim();
    return this.change((logins) => {
      const old = input.id ? this.find(logins, input.id, owner) : null;
      const runAt = input.runAt === undefined ? old?.runAt ?? DEFAULT_RUN_AT : text(input.runAt).slice(0, 5);
      if (runAt && !/^([01]\d|2[0-3]):[0-5]\d$/.test(runAt)) throw bad('Give the run time as hours and minutes, such as 08:30.');
      const next = {
        id: old?.id || randomUUID(),
        owner: old ? old.owner : owner,
        name: text(input.name),
        authUrl: cleanAuthUrl(input.authUrl),
        userId: text(input.userId).toUpperCase(),
        password: String(input.password || old?.password || ''),
        totpSecret: text(input.totpSecret) ? cleanSecret(input.totpSecret) : old?.totpSecret || '',
        runAt,
        // a new time may run again today
        autoDay: old && (old.runAt ?? DEFAULT_RUN_AT) === runAt ? old.autoDay : undefined,
        lastRun: old?.lastRun || null,
      };
      if (!next.name || !next.userId || !next.password || !next.totpSecret) throw bad('Fill in the name, user ID, password and authenticator secret.');
      if (old) logins[logins.indexOf(old)] = next;
      else logins.push(next);
      return { id: next.id };
    });
  }

  remove(id, owner = null) {
    return this.change((logins) => {
      logins.splice(logins.indexOf(this.find(logins, id, owner)), 1);
      return { removed: id };
    });
  }

  /** The authenticator code of this moment, to compare with the phone's before signing in. */
  async code(id, owner = null) {
    await this.load();
    const now = Date.now();
    return { code: totp(this.find(this.logins, id, owner).totpSecret, now), seconds: Math.ceil((30_000 - (now % 30_000)) / 1000) };
  }

  /** Marks today's automatic run as taken, before signing in, so a failure is not tried again. */
  claim(id, now = Date.now()) {
    return this.change((logins) => {
      const login = logins.find((l) => l.id === id);
      if (!login || !isDue(login, now)) return false;
      login.autoDay = istDay(now);
      return true;
    });
  }

  /** Makes the token now and keeps how it went. A failure is an answer too, not an error. */
  async run(id, owner = null) {
    if (!this.canRun) throw bad('The demo signs in nowhere.');
    await this.load();
    const login = this.find(this.logins, id, owner);
    if (this.running.has(id)) throw bad('Already running for this login.', 409);
    this.running.add(id);
    try {
      let lastRun;
      try {
        const { message } = await this.generate(login);
        lastRun = { at: new Date().toISOString(), ok: true, message };
      } catch (err) {
        lastRun = { at: new Date().toISOString(), ok: false, message: err.message };
      }
      await this.change((logins) => {
        const now = logins.find((l) => l.id === id);
        if (now) now.lastRun = lastRun;
      });
      return lastRun;
    } finally {
      this.running.delete(id);
    }
  }
}
