/**
 * People and passwords, for when several people use one dashboard.
 *
 * Each account in accounts.json may say whose it is with "username" (a name, or a list of names for
 * a shared account). Each username then gets its own page at /u/<username>/ that shows only its own
 * accounts, behind a password. Without any "username" the dashboard works as before, with no sign-in.
 *
 * Passwords are never stored: passwords.json (next to accounts.json) keeps a scrypt hash per
 * username. Sign-ins are kept in data/sessions.json as hashes of random tokens, so a restart does
 * not sign anyone out and the file is useless to whoever reads it. Where there is no disk to keep
 * them on (Vercel), a sign-in is instead a signed cookie (sessionSecret), checked without storage.
 */
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeUsername, parseJsonSetting, USERNAME_RE } from './config.js';
import { writeFileAtomic } from './notifications.js';

export { normalizeUsername, USERNAME_RE };

const scrypt = promisify(scryptCb);
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export const MIN_PASSWORD = 6;
export const SESSION_DAYS = 30; // "Stay signed in"
export const SHORT_SESSION_HOURS = 12;
const LOCK_AFTER = 5; // wrong passwords in a row
const LOCK_MS = 60_000; // the first lock; each next one doubles, up to MAX_LOCK_MS
const MAX_LOCK_MS = 15 * 60_000;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, expected] = parts;
  const want = Buffer.from(expected, 'base64');
  let got;
  try {
    got = await scrypt(String(password), Buffer.from(salt, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: 128 * Number(N) * Number(r) * 2 });
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** "Basic base64(user:pass)" -> { username, password } or null. */
export function parseBasicAuth(header) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(header || ''));
  if (!m) return null;
  const text = Buffer.from(m[1], 'base64').toString('utf8');
  const i = text.indexOf(':');
  return i < 0 ? null : { username: text.slice(0, i), password: text.slice(i + 1) };
}

export class Auth {
  /**
   * users: the usernames found in accounts.json. passwordsFile / sessionsFile: where the hashes live.
   * persist: false keeps everything in memory (tests, demo).
   */
  constructor({ users = [], passwordsFile, passwordsJson = null, sessionsFile, persist = true, sessionSecret = null, now = () => Date.now() }) {
    this.users = new Set(users);
    this.passwordsFile = passwordsFile;
    // on a server: the text of passwords.json from a setting (TT_PASSWORDS_JSON); read once, never written
    this.passwordsJson = passwordsJson;
    this.sessionsFile = sessionsFile;
    this.persist = persist;
    // signed sign-ins (no sessions file): the token carries who and until when, with an HMAC
    this.sessionSecret = sessionSecret;
    this.now = now;
    this.passwords = {}; // username -> scrypt string
    this.passwordsStamp = null; // file time when last read
    this.sessions = {}; // sha256(token) -> { username, expires }
    this.failures = new Map(); // username -> { count, until }
  }

  get enabled() {
    return this.users.size > 0;
  }

  async load() {
    await this.reloadPasswords();
    if (!this.persist) return;
    try {
      this.sessions = JSON.parse(await readFile(this.sessionsFile, 'utf8')).sessions || {};
    } catch {
      this.sessions = {};
    }
    this.dropExpired();
  }

  /**
   * Reads passwords.json again if it changed (set-password.js writes it while the dashboard runs).
   * A changed or removed password signs that person out everywhere.
   */
  async reloadPasswords() {
    if (this.passwordsJson != null) {
      if (this.passwordsStamp === null) {
        this.passwords = parseJsonSetting(this.passwordsJson).users || {};
        this.passwordsStamp = 'setting';
      }
      return;
    }
    if (!this.persist) return;
    let stamp = null;
    try {
      stamp = (await stat(this.passwordsFile)).mtimeMs;
    } catch {
      // no file yet
    }
    if (stamp === this.passwordsStamp) return;
    let next = {};
    try {
      next = JSON.parse(await readFile(this.passwordsFile, 'utf8')).users || {};
    } catch {
      next = {};
    }
    const changed = Object.keys({ ...this.passwords, ...next }).filter((u) => this.passwords[u] !== next[u]);
    const first = this.passwordsStamp === null;
    this.passwords = next;
    this.passwordsStamp = stamp;
    if (!first && changed.length) {
      for (const [k, v] of Object.entries(this.sessions)) if (changed.includes(v.username)) delete this.sessions[k];
      await this.saveSessions();
    }
  }

  hasPassword(username) {
    return Boolean(this.passwords[username]);
  }

  /** Sets a password (set-password.js, tests). Signs that person out everywhere. */
  async setPassword(username, password) {
    if (this.passwordsJson != null) throw new Error('Passwords come from the TT_PASSWORDS_JSON setting here: change them there.');
    if (!this.users.has(username)) throw Object.assign(new Error(`No account in accounts.json has "username": "${username}".`), { status: 404 });
    if (String(password).length < MIN_PASSWORD) throw Object.assign(new Error(`Use at least ${MIN_PASSWORD} characters.`), { status: 400 });
    if (this.persist) {
      // start from the file, so a password set meanwhile for someone else is kept
      try {
        this.passwords = JSON.parse(await readFile(this.passwordsFile, 'utf8')).users || {};
      } catch {
        this.passwords = {};
      }
    }
    this.passwords[username] = await hashPassword(password);
    for (const [k, v] of Object.entries(this.sessions)) if (v.username === username) delete this.sessions[k];
    if (this.persist) {
      await mkdir(path.dirname(this.passwordsFile), { recursive: true });
      await writeFileAtomic(this.passwordsFile, JSON.stringify({ users: this.passwords }, null, 2) + '\n');
      this.passwordsStamp = (await stat(this.passwordsFile)).mtimeMs;
    }
  }

  /** Too many wrong passwords: milliseconds left to wait, else 0. */
  lockedFor(username) {
    const f = this.failures.get(username);
    return f && f.until > this.now() ? f.until - this.now() : 0;
  }

  /** true / false; throws (status 429) while locked after repeated wrong passwords. */
  async checkPassword(username, password) {
    const wait = this.lockedFor(username);
    if (wait) throw Object.assign(new Error(`Too many wrong passwords. Try again in ${Math.ceil(wait / 1000)} seconds.`), { status: 429 });
    await this.reloadPasswords();
    const ok = this.users.has(username) && (await verifyPassword(password, this.passwords[username]));
    if (ok) {
      this.failures.delete(username);
      return true;
    }
    const f = this.failures.get(username) || { count: 0, until: 0, locks: 0 };
    f.count++;
    if (f.count >= LOCK_AFTER) {
      f.count = 0;
      f.until = this.now() + Math.min(LOCK_MS * 2 ** f.locks, MAX_LOCK_MS);
      f.locks++;
    }
    this.failures.set(username, f);
    return false;
  }

  /**
   * A new sign-in; returns the token for the cookie (only its hash is kept). remember: keep it for
   * SESSION_DAYS, else for SHORT_SESSION_HOURS (the cookie also ends when the browser closes).
   */
  async createSession(username, { remember = false } = {}) {
    const ms = remember ? SESSION_DAYS * 86_400_000 : SHORT_SESSION_HOURS * 3_600_000;
    if (this.sessionSecret) {
      const body = Buffer.from(JSON.stringify({ u: username, e: this.now() + ms })).toString('base64url');
      return `${body}.${this.sign(username, body)}`;
    }
    const token = randomBytes(32).toString('base64url');
    this.sessions[sha256(token)] = { username, expires: this.now() + ms };
    await this.saveSessions();
    return token;
  }

  /** The username a sign-in token belongs to, or null. */
  sessionUser(token) {
    if (!token) return null;
    if (this.sessionSecret) return this.signedUser(String(token));
    const s = this.sessions[sha256(token)];
    if (!s || s.expires < this.now() || !this.users.has(s.username) || !this.passwords[s.username]) return null;
    return s.username;
  }

  /**
   * The key includes the person's password hash, so a new password ends their sign-ins, and the
   * secret, so nobody can make a token without the server's settings.
   */
  sign(username, body) {
    const key = createHmac('sha256', this.sessionSecret).update(`${username}\n${this.passwords[username] || ''}`).digest();
    return createHmac('sha256', key).update(body).digest('base64url');
  }

  signedUser(token) {
    const [body, sig, extra] = token.split('.');
    if (!body || !sig || extra !== undefined) return null;
    let claim;
    try {
      claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    const u = claim?.u;
    if (typeof u !== 'string' || !this.users.has(u) || !this.passwords[u] || !(claim.e > this.now())) return null;
    const want = Buffer.from(this.sign(u, body));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got) ? u : null;
  }

  async endSession(token) {
    if (!token || this.sessionSecret) return; // a signed cookie ends when the browser deletes it
    delete this.sessions[sha256(token)];
    await this.saveSessions();
  }

  dropExpired() {
    const now = this.now();
    for (const [k, s] of Object.entries(this.sessions)) if (s.expires < now) delete this.sessions[k];
  }

  async saveSessions() {
    if (!this.persist) return;
    this.dropExpired();
    await mkdir(path.dirname(this.sessionsFile), { recursive: true });
    await writeFileAtomic(this.sessionsFile, JSON.stringify({ sessions: this.sessions }) + '\n');
  }
}
