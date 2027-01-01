import path from 'node:path';
import { fieldsWithoutPnl, ROOT } from './config.js';
import { BudgetExhaustedError, RateLimiter } from './limiter.js';
import { traceLegs } from './legtrace.js';
import { normalizeDeploymentsPage, normalizePositions } from './normalize.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { DeploymentRegistry, exportName, fileStamp, freePath, localTime, marketOfCurrency, NotificationStore, parseImport, parseTime, renderFile, safeFileName } from './notifications.js';
import { BUCKETS, deploymentKind, PnlHistory } from './history.js';
import { planImport } from './import-history.js';
import { UsageStore } from './usage.js';
import { dateIn, isTradingDay, PositionStore } from './positions.js';
import { parseOption } from './quotes.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Is "now" inside any of the configured market sessions (one object or a list)? */
export function isMarketOpen(marketHours, now = new Date()) {
  return [].concat(marketHours || []).some((s) => {
    try {
      return isSessionOpen(s, now);
    } catch {
      return false; // e.g. a mistyped time zone
    }
  });
}

/** Each configured session with its name, its market and whether it is open now. */
export function marketSessions(marketHours, now = new Date()) {
  return [].concat(marketHours || []).map((s) => ({ name: s.name || s.timezone, market: sessionMarket(s), open: isMarketOpen(s, now) }));
}

/** 'IN' or 'US' for a session, by its time zone, else its name; null if neither says. */
function sessionMarket(s) {
  if (/^Asia\/(Kolkata|Calcutta)$/i.test(s.timezone)) return 'IN';
  if (/^(America|US)\//i.test(s.timezone)) return 'US';
  if (/india|nse|mcx/i.test(s.name)) return 'IN';
  return /\bus\b|nyse|new york/i.test(s.name) ? 'US' : null;
}

/** The sessions a market trades in; all of them when the market isn't known or has none of its own. */
function sessionsOf(marketHours, market) {
  const all = [].concat(marketHours || []);
  const own = market ? all.filter((s) => sessionMarket(s) === market) : [];
  return own.length ? own : all;
}

/** When the next of these sessions opens, in ms since 1970; Infinity if none ever does. */
export function nextOpening(marketHours, now = new Date()) {
  const times = [].concat(marketHours || []).flatMap((s) => {
    try {
      const { weekday, minutes } = localClock(s.timezone, now);
      const thisMinute = Math.floor(now.getTime() / 60_000);
      return [0, 1, 2, 3, 4, 5, 6, 7]
        .filter((d) => s.days.includes(DAYS[(DAYS.indexOf(weekday) + d) % 7]) && (d > 0 || toMinutes(s.start) > minutes))
        .map((d) => (thisMinute + d * 1440 + toMinutes(s.start) - minutes) * 60_000);
    } catch {
      return []; // e.g. a mistyped time zone
    }
  });
  return Math.min(...times.filter(Number.isFinite), Infinity);
}

/**
 * The moments (ms since 1970) at which an account's list of strategies is due, for yesterday and today: each session's
 * opening less `before` minutes, and its opening plus `after` minutes, on the days the market trades.
 */
export function listSlots(marketHours, now = new Date(), { before = 30, after = 120 } = {}) {
  return [].concat(marketHours || []).flatMap((s) => {
    try {
      const { weekday, minutes } = localClock(s.timezone, now);
      const thisMinute = Math.floor(now.getTime() / 60_000);
      return [-1, 0]
        .filter((d) => s.days.includes(DAYS[(DAYS.indexOf(weekday) + d + 7) % 7]))
        .flatMap((d) => [-before, after].map((shift) => (thisMinute + d * 1440 + toMinutes(s.start) + shift - minutes) * 60_000));
    } catch {
      return []; // e.g. a mistyped time zone
    }
  });
}

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
};

/** Weekday and minutes since midnight in a time zone. */
function localClock(timeZone, now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { weekday: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function isSessionOpen(s, now) {
  const { weekday, minutes } = localClock(s.timezone, now);
  return s.days.includes(weekday) && minutes >= toMinutes(s.start) && minutes <= toMinutes(s.end);
}

/** The part of a read positions answer that is shown and saved. */
const positionsOf = (p) => ({ fetchedAt: p.fetchedAt, error: p.error, legs: p.legs, recognised: p.recognised, hidden: Boolean(p.hidden), locked: Boolean(p.locked), kept: Boolean(p.kept), asOf: p.asOf || null });

/** How often to read the list again while some positions are locked (see listDue). */
const LOCKED_RECHECK_MS = 3 * 60_000;

/** How long after the close the day's last read is made. */
const CAPTURE_AFTER_MIN = 20;

const legsKey = (d) => `${d.pnl}|${d.openPositions}`;

const KIND_LABELS = { auto: 'Live Auto', offline: 'Live Offline', paper: 'Paper' };

/** deployment_type=auto,offline ("Live Auto", "LIVE OFFLINE" and paper work too): a set of kinds, or null for all. */
function deploymentKinds(param) {
  const wanted = String(param || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) return null;
  return new Set(
    wanted.map((w) => {
      const kind = /paper/i.test(w) ? 'paper' : /offline/i.test(w) ? 'offline' : /auto/i.test(w) ? 'auto' : null;
      if (!kind) throw Object.assign(new Error(`deployment_type "${w}" is not auto, offline or paper`), { status: 400 });
      return kind;
    }),
  );
}

class AccountWorker {
  constructor(account, config, { client, usage, onUpdate, store, registry, saved = null }) {
    this.account = account;
    this.config = config;
    this.client = client;
    this.onUpdate = onUpdate;
    this.store = store;
    this.registry = registry;
    this.saved = saved; // the PositionStore: what was last read is kept on disk
    this.savedAt = null; // when what we hold was read, if it came from disk and nothing newer has arrived
    this.dirty = false; // something new was read since it was last saved
    this.offline = false; // the last try could not reach Tradetron at all
    this.notif = { lastFetchedAt: null, lastFetchedMs: 0, latestAt: null, lastAdded: 0, error: null, missingScope: false };
    this.notifPromise = null;
    this.limiter = new RateLimiter({
      id: account.id,
      callsPerMinute: config.callsPerMinute,
      dailyBudget: config.dailyCallBudget,
      usage,
    });
    this.fields = config.deploymentFields;
    this.status = 'loading';
    this.error = null;
    this.warning = null;
    this.lastUpdated = null;
    this.nextRefreshAt = null;
    this.deployments = new Map(); // id -> normalized deployment
    this.loginCurrencies = null; // currencies in the login's own list: the region it is set to now
    this.bothRegions = false; // the last list covered both regions (see fetchCreated)
    this.noCreatorList = false; // this key can't read the creator list
    this.positions = new Map(); // id -> { fetchedAt, error, legs, recognised }
    this.legsFor = new Map(); // id -> the P&L and open legs in the list when its positions were read
    this.raw = { deployments: [], positions: new Map() };
    this.forced = new Set();
    this.forceAll = false;
    this.forceList = false; // a manual refresh of the account: read its list of strategies again
    this.listAtMs = 0; // when the list of strategies was last read
    this.wake = null;
    this.lastForcedCycle = 0;
    this.backoffUntil = 0;
    this.inflight = null; // the cycle running now (on-demand mode)
    this.askedAt = 0; // when a page or script last asked for this account (on-demand mode)
  }

  sessionsFor(d) {
    // without pnl:read there is no currency to go by (see fetchCreated)
    const currency = this.fields.split(',').includes('currency_code') ? d.currency : null;
    return sessionsOf(this.config.marketHours, marketOfCurrency(currency, this.account.market || null));
  }

  /** The market sessions that matter to this account: those of the strategies it has. */
  sessions() {
    const own = new Set([...this.deployments.values()].flatMap((d) => this.sessionsFor(d)));
    return own.size ? [...own] : this.config.marketHours;
  }

  refreshEveryMs() {
    return (isMarketOpen(this.sessions()) ? this.config.refreshSeconds : this.config.offHoursRefreshSeconds) * 1000;
  }

  /** Is something last read at `ms` from before a break, when nobody had the page open? */
  isOld(ms) {
    return Date.now() - ms > Math.max(5 * 60_000, 2 * this.refreshEveryMs());
  }

  /** The list is being read for the first time, or again after a break: what we hold is not worth showing yet. */
  catchingUp() {
    if (!this.inflight) return false;
    return this.lastUpdated ? this.status === 'ok' && this.isOld(Date.parse(this.lastUpdated)) : this.status === 'loading';
  }

  noKey() {
    if (this.account.apiKey) return false;
    this.status = 'error';
    this.error = 'No API key configured for this account (see accounts.json). It is not being polled.';
    return true;
  }

  /** One cycle; returns how long to wait before the next one. */
  async step() {
    const started = Date.now();
    let backoffMs = 0;
    try {
      await this.cycle();
      this.offline = false;
    } catch (err) {
      backoffMs = this.handleError(err);
      this.offline = err.kind === 'network';
    }
    await this.savePositions();
    this.backoffUntil = backoffMs ? Date.now() + backoffMs : 0;
    this.onUpdate(this);
    const every = this.refreshEveryMs();
    const pending = this.forceAll || this.forced.size > 0;
    // a long wait outside market hours ends when the market opens
    const next = Math.min(started + every, nextOpening(this.sessions(), new Date(started)));
    const wait = pending && !backoffMs ? 2000 : Math.max(backoffMs, next - Date.now(), 2000);
    this.nextRefreshAt = new Date(Date.now() + wait).toISOString();
    return wait;
  }

  async run() {
    if (this.noKey()) return this.onUpdate(this);
    for (;;) await this.sleepOrWake(await this.step());
  }

  /**
   * On-demand mode has no loop: each request from a page starts a cycle when one is due (or a manual
   * refresh was asked for, at most every 10 seconds). Returns the running cycle, if any.
   */
  refreshIfDue(now = Date.now()) {
    this.askedAt = now;
    if (this.inflight) return this.inflight;
    if (this.noKey()) return null;
    const due = !this.nextRefreshAt || now >= Date.parse(this.nextRefreshAt);
    const asked = (this.forceAll || this.forced.size > 0) && now >= this.backoffUntil && now - this.lastForcedCycle >= 10_000;
    if (!due && !asked) return null;
    if (asked) this.lastForcedCycle = now;
    this.inflight = this.step().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  sleepOrWake(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }

  /** listOnly: read the list of strategies (new ones get their positions anyway), not every strategy's positions too. */
  requestRefresh(deploymentId, { listOnly = false } = {}) {
    if (deploymentId) this.forced.add(String(deploymentId));
    else {
      if (!listOnly) this.forceAll = true;
      this.forceList = true;
    }
    // Manual refreshes start a cycle at most every 10s; the rate limiter still applies.
    if (!this.wake || this.status === 'rate_limited' || this.status === 'budget') return;
    const delay = Math.max(0, this.lastForcedCycle + 10_000 - Date.now());
    clearTimeout(this.forceTimer);
    this.forceTimer = setTimeout(() => {
      if (!this.wake) return;
      this.lastForcedCycle = Date.now();
      this.wake();
    }, delay);
  }

  async call(pathAndQuery, options) {
    await this.limiter.acquire();
    return this.client.get(pathAndQuery, options);
  }

  /** Every page of a list of deployments. */
  async fetchPages(path, fields) {
    const rows = [];
    for (let page = 1; ; page++) {
      const body = await this.call(`${path}?page=${page}&fields=${encodeURIComponent(fields)}`);
      this.raw.deployments.push(body);
      const { deployments, lastPage } = normalizeDeploymentsPage(body);
      rows.push(...deployments);
      if (page >= lastPage || page >= 50) return rows;
    }
  }

  /**
   * The login's strategies of both regions. Its own list only has the region it is set to on
   * Tradetron; the creator list adds the other one, for the strategies it created.
   */
  async fetchDeployments() {
    this.raw.deployments = [];
    let mine;
    try {
      mine = await this.fetchPages('/me/deployments', this.fields);
    } catch (err) {
      // A key without pnl:read may be refused when it asks for P&L fields: retry without them.
      const withoutPnl = fieldsWithoutPnl(this.fields);
      if (err.status !== 403 || withoutPnl === this.fields) throw err;
      this.fields = withoutPnl;
      this.warning = 'This key has no pnl:read scope, so P&L and capital are hidden. Create a key with deployments:read and pnl:read.';
      mine = await this.fetchPages('/me/deployments', this.fields);
    }
    this.loginCurrencies = new Set(mine.map((d) => d.currency));
    const created = await this.fetchCreated();
    this.bothRegions = created != null;
    if (!created) return mine;
    const here = new Set(mine.map((d) => d.id));
    const own = new Set(created.map((d) => d.id));
    return [...mine.map((d) => ({ ...d, own: own.has(d.id) })), ...created.filter((d) => !here.has(d.id)).map((d) => ({ ...d, otherRegion: true }))];
  }

  /** The strategies this login created and deployed, in both regions; null if the key can't read that list. */
  async fetchCreated() {
    // without P&L fields there is no currency either, so no telling which region a strategy is of
    if (this.noCreatorList || !this.fields.split(',').includes('currency_code')) return null;
    try {
      return (await this.fetchPages('/creator/deployments', `${this.fields},own`)).filter((d) => d.own === true);
    } catch (err) {
      // A key's scopes are fixed when it is made, so there is no point asking again until restart.
      if (![403, 404, 422].includes(err.status)) throw err;
      this.noCreatorList = true;
      return null;
    }
  }

  /** The positions read earlier today for a deployment (in memory, or saved on disk), or null: yesterday's are not today's. */
  sameDayLegs(d) {
    const p = this.positions.get(d.id);
    if (!p?.legs?.length || !p.fetchedAt) return null;
    const zone = this.zoneOf(d);
    return dateIn(zone, Date.parse(p.fetchedAt)) === dateIn(zone, Date.now()) ? { ...p, saved: p.saved } : null;
  }

  /** Can't be read now: Tradetron gives the positions of India strategies only to a login set to India. */
  positionsLocked(d) {
    return Boolean(d.otherRegion) && marketOfCurrency(d.currency, this.account.market || null) !== 'US';
  }

  /**
   * Is it time to read the list of strategies? On start, when asked, and at the scheduled moments (see listRefresh in
   * config.js). Strategies deployed in between show up at the next of these or on Refresh accounts.
   */
  listDue(now, force = false) {
    if (force || !this.listAtMs || this.config.listRefresh === 'always') return true;
    // Positions marked unreadable ("the login is set to US") depend on a setting that can change any minute, and only a new list shows it:
    // look again every few minutes while their market is open, so a login put back to India is noticed without a manual refresh.
    if (now - this.listAtMs >= LOCKED_RECHECK_MS && [...this.deployments.values()].some((d) => this.positionsLocked(d) && isMarketOpen(this.sessionsFor(d), new Date(now)))) return true;
    const slots = listSlots(this.sessions(), new Date(now), { before: this.config.listBeforeOpenMinutes, after: this.config.listAfterOpenMinutes });
    return slots.some((t) => t > this.listAtMs && t <= now);
  }

  /**
   * Between lists a strategy's P&L and open legs come from its positions: the sum of its legs, when the answer holds all of
   * them (a partial one would give a wrong total, so the listed figure stays). Status and capital stay as listed.
   */
  applyLegs(d, legs, { recognised, hidden, listed = false }) {
    if (!recognised || hidden || !legs.length || legs.some((l) => l.pnl == null)) return;
    // In the cycle that also read the list, the list's figure stands, except a 0 that the legs contradict: after a session Tradetron
    // reports today's P&L of a strategy as 0 while its positions still hold the day's. Only once today's session has begun, so that
    // yesterday's legs, which Tradetron keeps until the next session, are never taken for today's.
    if (listed && ((d.pnl != null && d.pnl !== 0) || !this.sessionStartedToday(d))) return;
    if (d.totalPositions != null && legs.length < d.totalPositions) return;
    d.pnl = Math.round(legs.reduce((sum, l) => sum + l.pnl, 0) * 100) / 100;
    d.openPositions = legs.filter((l) => l.status === 'open').length;
    if (d.totalPositions == null || legs.length > d.totalPositions) d.totalPositions = legs.length;
    d.pnlFromLegs = true;
  }

  /** Has a session of this deployment's market begun today (in its own time zone)? */
  sessionStartedToday(d, now = Date.now()) {
    return this.sessionsFor(d).some((s) => {
      const { weekday, minutes } = localClock(s.timezone, now);
      return s.days.includes(weekday) && minutes >= toMinutes(s.start);
    });
  }

  positionsDue(d, now, forceAll, forced) {
    if (forceAll || forced.has(d.id)) return true;
    const p = this.positions.get(d.id);
    if (!p) return true;
    // The other market can keep this account at the fast pace. A strategy whose own market is closed
    // is then still read at the slow one, unless the list shows that something moved.
    const still = !p.error && !p.locked && this.legsFor.get(d.id) === legsKey(d) && !isMarketOpen(this.sessionsFor(d));
    if (still && now - p.fetchedAtMs + this.refreshEveryMs() < this.config.offHoursRefreshSeconds * 1000) return false;
    if (d.openPositions == null || d.openPositions > 0) return true;
    return this.dueNear(p.fetchedAtMs, now, this.config.closedDeploymentRefreshMinutes * 60_000);
  }

  /**
   * Due on the refresh nearest to `every` after `lastMs`, not the one after it: a read ends a little
   * later in its cycle than the check runs, so "every minute" with a 30-second refresh would be 90 seconds.
   */
  dueNear(lastMs, now, every) {
    return now - lastMs + this.refreshEveryMs() / 2 >= every;
  }

  async cycle() {
    // Take the manual-refresh requests made so far; later ones wait for the next cycle.
    const forceAll = this.forceAll;
    const forceList = this.forceList;
    const forced = new Set(this.forced);
    this.forceAll = false;
    this.forceList = false;
    this.forced.clear();

    const listed = this.listDue(Date.now(), forceList);
    if (listed) {
      try {
        await this.readList();
      } catch (err) {
        // a list that could not be read (rate limit, network) is still wanted: ask again, don't wait for the next scheduled read
        if (forceList || !this.listAtMs) this.forceList = true;
        this.forceAll ||= forceAll;
        for (const id of forced) this.forced.add(id);
        throw err;
      }
    } else this.touch();
    await this.readPositions(forceAll, forced, listed);
    if (this.notificationsDue(Date.now(), forceAll)) {
      await this.fetchNotifications();
      this.onUpdate(this);
    }
  }

  /** Nothing new from the list: the account is still up to date as of now (its positions are read next). */
  touch() {
    this.status = 'ok';
    this.error = null;
    this.lastUpdated = new Date().toISOString();
    this.savedAt = null;
    this.dirty = true;
    this.onUpdate(this);
  }

  /** Reads the account's list of strategies: new ones appear, removed ones go, status, capital and P&L are as Tradetron reports them. */
  async readList() {
    const list = await this.fetchDeployments();
    this.listAtMs = Date.now();
    const seen = new Set();
    for (const d of list) {
      if (!d.id) continue;
      seen.add(d.id);
      this.deployments.set(d.id, d);
      this.registry?.remember(this.account.id, d);
    }
    this.registry?.noteList(this.account.id, [...seen].map((id) => this.deployments.get(id)), { currencies: this.loginCurrencies, bothRegions: this.bothRegions });
    for (const id of [...this.deployments.keys()]) {
      if (!seen.has(id)) {
        this.deployments.delete(id);
        this.positions.delete(id);
        this.legsFor.delete(id);
        this.raw.positions.delete(id);
      }
    }
    // The list itself is already worth showing while positions load.
    this.status = 'ok';
    this.error = null;
    this.lastUpdated = new Date().toISOString();
    this.savedAt = null;
    this.dirty = true;
    this.onUpdate(this);
  }

  async readPositions(forceAll, forced, listed) {
    const now = Date.now();
    const due = [...this.deployments.values()]
      .filter((d) => this.positionsDue(d, now, forceAll, forced))
      .sort((a, b) => Number(forced.has(b.id)) - Number(forced.has(a.id)) || (b.openPositions || 0) - (a.openPositions || 0));

    for (const d of due) {
      this.legsFor.set(d.id, legsKey(d));
      if (d.inlineLegs) {
        this.positions.set(d.id, { fetchedAt: new Date().toISOString(), fetchedAtMs: Date.now(), error: null, legs: d.inlineLegs, recognised: true });
        continue;
      }
      if (this.positionsLocked(d)) {
        // Tradetron will not say now: show what was read earlier today, if anything, instead of nothing
        const kept = this.sameDayLegs(d);
        this.positions.set(d.id, kept ? { ...kept, fetchedAtMs: Date.now(), error: null, locked: true, kept: true } : { fetchedAt: null, fetchedAtMs: Date.now(), error: null, legs: [], recognised: true, locked: true });
        continue;
      }
      try {
        const body = await this.call(`/me/deployments/${encodeURIComponent(d.id)}/positions`, { us: Boolean(d.otherRegion) });
        this.raw.positions.set(d.id, body);
        const norm = normalizePositions(body);
        const { recognised, hidden, asOf } = norm;
        const earlier = norm.legs.length ? null : this.sameDayLegs(d);
        if (earlier) {
          // an empty answer (the login is set to the other region, or Tradetron is between sessions): keep what was read earlier today
          this.positions.set(d.id, { ...earlier, fetchedAtMs: Date.now(), error: null, hidden, kept: true });
          this.legsFor.set(d.id, legsKey(d));
          this.onUpdate(this);
          continue;
        }
        const legs = traceLegs(this.positions.get(d.id)?.legs, norm.legs); // the orders worked out from what each read shows
        this.positions.set(d.id, { fetchedAt: new Date().toISOString(), fetchedAtMs: Date.now(), error: null, legs, recognised, hidden, asOf });
        this.applyLegs(d, legs, { recognised, hidden, listed });
        this.legsFor.set(d.id, legsKey(d));
        this.dirty = true;
      } catch (err) {
        // Account-wide problems stop the cycle; anything else stays on this deployment.
        if (err.status === 401 || err.status === 429 || err instanceof BudgetExhaustedError) {
          this.legsFor.delete(d.id); // not read: still due next time
          throw err;
        }
        const prev = this.positions.get(d.id);
        this.positions.set(d.id, {
          ...(prev || { legs: [], recognised: false }),
          fetchedAt: prev?.fetchedAt || null,
          fetchedAtMs: Date.now(),
          error: err.message,
        });
      }
      this.onUpdate(this);
    }
  }

  /** The saved copy of this account, read on start: shown until Tradetron has answered. */
  hydrate(saved) {
    if (!saved || this.deployments.size) return;
    for (const rec of saved.deployments) {
      const { positions, savedDate: _d, trading: _t, firstPnl: _f, ...dep } = rec;
      if (!dep.id) continue;
      this.deployments.set(dep.id, dep);
      if (positions) {
        // fetchedAtMs 0: the first live cycle reads every deployment's positions again, as it did before
        this.positions.set(dep.id, { ...positions, fetchedAtMs: 0, saved: true });
      }
    }
    this.savedAt = saved.savedAt;
  }

  /** The time zone of a deployment's market: its sessions', else the usual one for its currency. */
  zoneOf(d) {
    return this.sessionsFor(d)[0]?.timezone || (d.currency === 'USD' ? 'America/New_York' : d.currency === 'INR' ? 'Asia/Kolkata' : this.config.timezone);
  }

  /** Writes what was read to disk (once per cycle), never what only came from disk. */
  async savePositions() {
    if (!this.saved || !this.dirty || !this.lastUpdated) return;
    this.dirty = false;
    const now = Date.now();
    const entries = [...this.deployments.values()].map(({ inlineLegs, ...d }) => {
      const sessions = this.sessionsFor(d);
      const date = dateIn(this.zoneOf(d), now);
      const p = this.positions.get(d.id);
      return {
        date,
        trading: isTradingDay(sessions, date),
        dep: { ...d, positions: p && !p.saved ? positionsOf(p) : null },
      };
    });
    // a deployment whose positions were not read this run keeps the ones saved before
    const days = this.saved.days(this.account.id);
    for (const e of entries) {
      if (e.dep.positions) continue;
      const old = days.get(e.date)?.deployments[e.dep.id]?.positions;
      const p = this.positions.get(e.dep.id);
      e.dep.positions = old ?? (p ? positionsOf(p) : null);
    }
    await this.saved.save(this.account.id, entries, now);
  }

  /** A deployment's P&L so far this month, from the days saved. */
  monthOf(d) {
    if (!this.saved) return null;
    return this.saved.month(this.account.id, d.id, dateIn(this.zoneOf(d)).slice(0, 7));
  }

  notificationsDue(now, force) {
    if (!this.store || this.notif.missingScope) return false;
    if (force || !this.notif.lastFetchedMs) return true;
    return this.dueNear(this.notif.lastFetchedMs, now, this.config.notificationsRefreshSeconds * 1000);
  }

  /** Which deployment a notification is about, for storing its name and market with it. */
  describeDeployment(depId) {
    const d = this.deployments.get(String(depId)) || this.registry?.get(depId);
    return d
      ? { deployment_name: d.name, market: marketOfCurrency(d.currency, this.account.market || null) }
      : {};
  }

  /**
   * Reads notifications since the newest one stored (Tradetron keeps 24 hours), following
   * next_cursor pages, and stores the new ones. One run at a time per account.
   */
  fetchNotifications() {
    if (!this.store || !this.account.apiKey) return Promise.resolve(0);
    if (this.notifPromise) return this.notifPromise;
    this.notifPromise = (async () => {
      const latest = await this.store.latest(this.account.id);
      const floor = Date.now() - 24 * 3600_000 + 60_000;
      const sinceMs = Math.max(floor, latest ? Date.parse(latest) - 120_000 : 0);
      const since = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const items = [];
      let cursor = null;
      try {
        for (let page = 0; page < 20; page++) {
          const q = new URLSearchParams({ since, limit: '500' });
          if (cursor) q.set('cursor', cursor);
          const body = await this.call(`/me/notifications?${q}`);
          const data = body?.data || {};
          items.push(...(Array.isArray(data.notifications) ? data.notifications : []));
          cursor = data.truncated && data.next_cursor ? String(data.next_cursor) : null;
          if (!cursor) break;
        }
      } catch (err) {
        if (err.status === 401 || err.status === 429 || err instanceof BudgetExhaustedError) throw err;
        this.notif.error = err.message;
        if (err.status === 403) {
          // Scopes are fixed when a key is made, so there is no point asking again until restart.
          this.notif.missingScope = true;
          this.notif.error = /events:read/i.test(err.message)
            ? 'This key cannot read notifications: create a key with "Engine notifications on your deployments" (events:read) ticked.'
            : err.message;
        }
        this.notif.lastFetchedMs = Date.now();
        return 0;
      }
      const fresh = await this.store.merge(this.account, items, (id) => this.describeDeployment(id));
      this.notif.lastFetchedAt = new Date().toISOString();
      this.notif.lastFetchedMs = Date.now();
      this.notif.lastAdded = fresh.length;
      this.notif.latestAt = (await this.store.latest(this.account.id)) || this.notif.latestAt;
      this.notif.error = null;
      return fresh.length;
    })().finally(() => {
      this.notifPromise = null;
    });
    return this.notifPromise;
  }

  /** Records the error and returns how long to wait before trying again. */
  handleError(err) {
    if (err instanceof BudgetExhaustedError) {
      this.status = 'budget';
      this.error = err.message;
      return 30 * 60_000;
    }
    if (err.status === 429) {
      this.status = 'rate_limited';
      this.error = err.message;
      this.limiter.pause(err.retryAfter || 60);
      return (err.retryAfter || 60) * 1000;
    }
    this.status = 'error';
    this.error = err.message;
    if (err.status === 401 || err.status === 403) return 5 * 60_000;
    return 30_000;
  }

  snapshot() {
    return {
      id: this.account.id,
      name: this.account.name,
      order: this.account.order ?? null,
      set: this.account.set ?? null,
      market: this.account.market || null,
      status: this.status,
      error: this.error,
      warning: this.warning,
      // until Tradetron has answered, the time the saved copy was made
      lastUpdated: this.lastUpdated || this.savedAt,
      fromSaved: !this.lastUpdated && Boolean(this.savedAt),
      connect: this.connect ? this.connect.status(this.account.id) : null,
      offline: this.offline,
      nextRefreshAt: this.nextRefreshAt,
      // when the list of strategies was last read from Tradetron (status, capital and P&L as it reports them)
      listAt: this.listAtMs ? new Date(this.listAtMs).toISOString() : null,
      usage: this.limiter.stats(),
      notifications: {
        lastFetchedAt: this.notif.lastFetchedAt,
        latestAt: this.notif.latestAt,
        lastAdded: this.notif.lastAdded,
        error: this.notif.error,
        missingScope: this.notif.missingScope,
      },
      deployments: [...this.deployments.values()].map(({ inlineLegs, ...d }) => {
        const p = this.positions.get(d.id);
        const shown = {
          ...d,
          month: this.monthOf(d),
          positions: p ? { ...positionsOf(p), saved: Boolean(p.saved) } : null,
        };
        return this.connect ? this.connect.today(this.account.id, shown, this.zoneOf(d)) : shown;
      }),
    };
  }
}

export class Dashboard {
  constructor(config, { clientFactory, persist = true, historyIntervalMs = 60_000, keepAlive = null }) {
    this.config = config;
    // on Vercel: keeps the host running a refresh after the answer has gone (its waitUntil)
    this.keepAlive = keepAlive;
    const cacheDir = config.cacheDir || path.join(ROOT, '.cache');
    this.usage = new UsageStore(path.join(cacheDir, 'usage.json'), config.usageTimezone, { persist });
    this.history = new PnlHistory(cacheDir, config.timezone, { persist, minIntervalMs: historyIntervalMs });
    this.notifications = new NotificationStore(path.join(config.dataDir || path.join(ROOT, 'data'), 'notifications'), { persist });
    this.registry = new DeploymentRegistry(path.join(config.dataDir || path.join(ROOT, 'data'), 'deployments.json'), { persist });
    this.positions = new PositionStore(path.join(config.dataDir || path.join(ROOT, 'data'), 'positions'), { persist });
    this.workers = config.accounts.map(
      (account) =>
        new AccountWorker(account, config, {
          client: clientFactory(account),
          usage: this.usage,
          store: this.notifications,
          registry: this.registry,
          saved: this.positions,
          onUpdate: () => this.onUpdate(),
        }),
    );
  }

  /**
   * The dashboard as one person sees it: only the accounts that list their username. Every request
   * method (state, history, notifications, import, export, raw, refresh) goes through this.workers,
   * so on this view none of them can reach another person's accounts.
   */
  forUser(username) {
    const view = Object.create(this);
    view.username = username;
    view.workers = this.workers.filter((w) => (w.account.usernames || []).includes(username));
    return view;
  }

  /** The dashboard as the /u/favorites/ page sees it: only the accounts that have a star or a starred strategy. */
  forFavorites(favorites) {
    const view = Object.create(this);
    view.username = 'favorites';
    const ids = favorites.accountIds();
    view.workers = this.workers.filter((w) => ids.has(w.account.id));
    return view;
  }

  /** Accounts by id or name (comma-separated, case-insensitive). Empty means all. */
  resolveAccounts(param) {
    const wanted = String(param || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!wanted.length) return this.workers;
    return wanted.map((w) => {
      const hit = this.workers.find((x) => x.account.id === w.toLowerCase() || x.account.name.toLowerCase() === w.toLowerCase());
      if (!hit) {
        throw Object.assign(new Error(`No account "${w}". Accounts: ${this.workers.map((x) => `${x.account.id} (${x.account.name})`).join(', ')}`), { status: 404 });
      }
      return hit;
    });
  }

  /** Deployment ids from ids or exact deployment names (comma-separated). */
  resolveDeployments(param, workers) {
    const wanted = String(param || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!wanted.length) return null;
    const ids = new Set();
    for (const w of wanted) {
      if (/^\d+$/.test(w)) {
        ids.add(w);
        continue;
      }
      const known = workers.flatMap((x) => [...x.deployments.values(), ...this.registry.forAccount(x.account.id)]);
      const hits = known.filter((d) => String(d.name || '').toLowerCase() === w.toLowerCase());
      if (!hits.length) throw Object.assign(new Error(`No deployment named "${w}". Use its id or exact name (see /api/accounts).`), { status: 404 });
      for (const d of hits) ids.add(String(d.id));
    }
    return ids;
  }

  /** A deployment by id: from the current lists, else from the deployments seen before. */
  findDeployment(id) {
    for (const w of this.workers) {
      const d = w.deployments.get(String(id));
      if (d) return { worker: w, d };
    }
    const known = this.registry.get(id);
    const worker = known && this.workers.find((w) => w.account.id === known.account_id);
    return worker ? { worker, d: { id: String(id), ...known }, listed: false } : null;
  }

  /**
   * Notifications from the local store. params: account, deployment, strategy, since, until,
   * hours, market, module, category, sub_category, kind, churn, q, order, limit, offset, refresh.
   */
  async queryNotifications(params) {
    const get = (k) => params.get(k) ?? '';
    const list = (k) => {
      const v = get(k).split(',').map((s) => s.trim()).filter(Boolean);
      return v.length ? new Set(v) : null;
    };
    let workers = this.resolveAccounts(get('account'));
    const deploymentIds = this.resolveDeployments(get('deployment'), workers);
    // A deployment alone is enough: search the accounts that hold it.
    if (deploymentIds && !get('account')) {
      const owners = new Set([...deploymentIds].map((id) => this.findDeployment(id)?.worker).filter(Boolean));
      if (owners.size) workers = [...owners];
    }
    const market = String(get('market')).toUpperCase();
    if (market && !['IN', 'US'].includes(market)) throw Object.assign(new Error('market must be IN or US'), { status: 400 });
    const depKinds = deploymentKinds(get('deployment_type'));

    // asked to, or nobody had the page open for a while: read what is new before answering
    const late = (w) => this.config.onDemand && w.status === 'ok' && !w.notif.missingScope && w.isOld(w.notif.lastFetchedMs);
    const behind = /^(1|true|yes)$/i.test(get('refresh')) ? workers : workers.filter(late);
    if (behind.length) {
      let timer;
      const timeout = new Promise((resolve) => (timer = setTimeout(resolve, 45_000)));
      await Promise.race([Promise.allSettled(behind.map((w) => w.fetchNotifications())), timeout]);
      clearTimeout(timer);
    }

    const sinceMs = get('hours') ? Date.now() - Number(get('hours')) * 3_600_000 : parseTime(get('since'));
    const untilMs = parseTime(get('until'), { end: true });
    const limit = Math.min(Math.max(Number(get('limit')) || 10_000, 1), 200_000);
    const tz = this.config.timezone;
    const enrich = (r) => {
      const found = r.deployment_id != null ? this.findDeployment(r.deployment_id) : null;
      if (found) {
        r.deployment_name ??= found.d.name;
        r.market ??= marketOfCurrency(found.d.currency, found.worker.account.market || null);
      }
      r.market ??= this.workers.find((w) => w.account.id === r.account_id)?.account.market || null;
      r.at_local = localTime(r.at, tz);
      return r;
    };
    const { total, rows, facets, first, last } = await this.notifications.query(
      {
        accountIds: workers.map((w) => w.account.id),
        deploymentIds,
        strategy: get('strategy') || null,
        sinceMs,
        untilMs,
        market: market || null,
        // the type switch on the page (Live Auto / Live Offline): by the strategy's type, listed now or remembered
        keep: depKinds ? (r) => depKinds.has(deploymentKind(r.deployment_id != null ? this.findDeployment(r.deployment_id)?.d : null)) : null,
        modules: list('module'),
        categories: list('category'),
        subCategories: list('sub_category'),
        kinds: list('kind'),
        churn: /^(1|true|yes)$/i.test(get('churn')) ? true : /^(0|false|no)$/i.test(get('churn')) ? false : null,
        q: get('q') || null,
        order: get('order') === 'asc' ? 'asc' : 'desc',
        limit,
        offset: Number(get('offset')) || 0,
      },
      enrich,
    );

    // Default file name: Account_Strategy_from_to (times in this PC's zone).
    let strategyName = null;
    let accountName = workers.length === 1 ? workers[0].account.name : null;
    const depNames = new Set(rows.map((r) => r.deployment_name).filter(Boolean));
    if (deploymentIds && deploymentIds.size === 1) {
      const id = [...deploymentIds][0];
      const found = this.findDeployment(id);
      strategyName = found?.d.name || rows[0]?.deployment_name || `Deployment ${id}`;
      accountName = found?.worker.account.name || rows[0]?.account_name || accountName;
    } else if (get('strategy') && depNames.size === 1) strategyName = [...depNames][0];
    else if (depKinds?.size === 1) strategyName = `All ${KIND_LABELS[[...depKinds][0]]} strategies`;
    if (!accountName) accountName = market ? `All ${market === 'IN' ? 'India' : 'US'} accounts` : 'All accounts';
    const now = Date.now();
    const fromMs = sinceMs ?? (first ? Date.parse(first) : now);
    const toMs = untilMs != null ? Math.min(untilMs, now) : sinceMs != null ? now : last ? Date.parse(last) : now;
    const defaultName = exportName({ account: accountName, strategy: strategyName, fromMs, toMs, timeZone: tz });

    return {
      count: rows.length,
      total,
      truncated: total > rows.length,
      timezone: tz,
      default_filename: defaultName,
      account_label: accountName,
      export_range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
      first_at: first,
      last_at: last,
      filters: {
        account: workers.length === this.workers.length ? null : workers.map((w) => w.account.id),
        deployment: deploymentIds ? [...deploymentIds] : null,
        since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
        until: untilMs != null ? new Date(untilMs).toISOString() : null,
        market: market || null,
        deployment_type: depKinds ? [...depKinds] : null,
      },
      facets,
      collection: workers.map((w) => ({
        account_id: w.account.id,
        account_name: w.account.name,
        last_fetched_at: w.notif.lastFetchedAt,
        latest_at: w.notif.latestAt,
        error: w.notif.error,
      })),
      notifications: rows,
    };
  }

  /**
   * "Export all": one file per strategy (Account_Strategy_from_to.<format>) in a new folder
   * <accounts>_<from>_<to> under dir. Uses the same filters as queryNotifications, except that
   * it always covers every strategy of the selected account(s).
   */
  async exportAll(params, { format = 'csv', dir }) {
    const p = new URLSearchParams(params);
    for (const k of ['deployment', 'strategy', 'offset', 'refresh']) p.delete(k);
    p.set('limit', '200000');
    p.set('order', 'asc');
    const result = await this.queryNotifications(p);
    const tz = this.config.timezone;
    const fromMs = Date.parse(result.export_range.from);
    const toMs = Date.parse(result.export_range.to);
    if (!result.notifications.length) return { folder: null, files: [], total: 0, export_range: result.export_range };

    const groups = new Map();
    for (const r of result.notifications) {
      const k = `${r.account_id}|${r.deployment_id}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    await mkdir(dir, { recursive: true });
    const folder = await freePath(dir, safeFileName(`${result.account_label}_${fileStamp(fromMs, tz)}_${fileStamp(toMs, tz)}`));
    await mkdir(folder, { recursive: true });

    const files = [];
    const sorted = [...groups.values()].sort((a, b) =>
      `${a[0].account_name}|${a[0].deployment_name || ''}`.localeCompare(`${b[0].account_name}|${b[0].deployment_name || ''}`),
    );
    for (const rows of sorted) {
      const r0 = rows[0];
      const strategy = r0.deployment_name || `Deployment ${r0.deployment_id}`;
      const name = exportName({ account: r0.account_name, strategy, fromMs, toMs, timeZone: tz });
      const file = await freePath(folder, name, format);
      await writeFile(file, renderFile(rows, format), 'utf8');
      files.push({ file: path.basename(file), account: r0.account_name, deployment_id: r0.deployment_id, strategy, rows: rows.length });
    }
    return { folder, files, total: result.total, export_range: result.export_range };
  }

  /**
   * Import a log copied from the Tradetron website for one deployment (the Developer API only
   * sends status changes; the website also lists Entry/Exit/Repair/Tranching lines).
   * body: { deployment: id or exact name, data: the pasted JSON text or the parsed answer }
   */
  async importNotifications({ deployment, data } = {}) {
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    if (deployment == null || String(deployment).trim() === '') throw bad('Pick the strategy this log belongs to.');
    const ids = this.resolveDeployments(String(deployment), this.workers);
    if (!ids || ids.size !== 1) throw bad('Pick one strategy for the log.');
    const id = [...ids][0];
    const found = this.findDeployment(id);
    if (!found) throw bad(`Deployment ${id} is not one this dashboard has seen. Pick the strategy from the list.`, 404);

    const { records, skipped } = parseImport(data);
    const mine = records.filter((r) => r.deployment_id == null || String(r.deployment_id) === String(id));
    const otherStrategy = records.length - mine.length;
    if (!mine.length) {
      throw bad(
        otherStrategy
          ? `All ${otherStrategy} notifications in it belong to another strategy, not ${found.d.name || id}.`
          : 'No notifications found in what was pasted.',
      );
    }

    const w = found.worker;
    const described = w.describeDeployment(id);
    const name = found.d.name ?? described.deployment_name ?? null;
    const market = described.market ?? marketOfCurrency(found.d.currency, w.account.market || null);
    const depId = /^\d+$/.test(id) ? Number(id) : id;
    const recs = mine.map(({ at, deployment_id: _ignored, module, category, sub_category, message, ...extra }) => ({
      at,
      account_id: w.account.id,
      account_name: w.account.name,
      deployment_id: depId,
      deployment_name: name,
      market,
      module,
      category,
      sub_category,
      message,
      ...extra,
    }));
    const fresh = await this.notifications.add(w.account.id, recs);
    const byType = {};
    for (const r of fresh) byType[r.sub_category || r.category || 'Other'] = (byType[r.sub_category || r.category || 'Other'] || 0) + 1;
    const times = mine.map((r) => r.at).sort();
    return {
      account_id: w.account.id,
      account_name: w.account.name,
      deployment_id: depId,
      deployment_name: name,
      market,
      received: records.length,
      added: fresh.length,
      already_saved: mine.length - fresh.length,
      other_strategy: otherStrategy,
      skipped,
      added_by_type: byType,
      first_at: times[0],
      last_at: times.at(-1),
    };
  }

  /**
   * Deployments seen before that Tradetron's lists no longer return because the login is set to the
   * other region now (and the creator list doesn't have them: no creator:read, or made by someone
   * else). One of the same market as the login's list is not in another region: it was deleted, so it
   * is left out, also later when the login is set to the other region (see noteList).
   * (With nothing listed now, there is no telling, so all not known to be deleted are kept.)
   */
  otherRegion(w) {
    const currencies = w.loginCurrencies ?? [...w.deployments.values()].map((d) => d.currency);
    const listedMarkets = new Set([...currencies].map((c) => marketOfCurrency(c, w.account.market || null)).filter(Boolean));
    return this.registry
      .forAccount(w.account.id)
      .filter((d) => !d.gone && !w.deployments.has(d.id))
      .map((d) => ({ ...d, market: marketOfCurrency(d.currency, w.account.market || null) }))
      .filter((d) => !listedMarkets.size || !d.market || !listedMarkets.has(d.market));
  }

  /** Accounts and their deployments, for scripts that need ids. */
  listAccounts() {
    return this.workers.map((w) => ({
      id: w.account.id,
      name: w.account.name,
      order: w.account.order ?? null,
      set: w.account.set ?? null,
      market: w.account.market || null,
      status: w.status,
      error: w.error,
      notifications: { last_fetched_at: w.notif.lastFetchedAt, latest_at: w.notif.latestAt, error: w.notif.error },
      deployments: [...w.deployments.values()].map((d) => ({
        id: d.id,
        name: d.name,
        type: d.type,
        status: d.status,
        broker: d.broker,
        currency: d.currency,
        market: marketOfCurrency(d.currency, w.account.market || null),
        is_paper: Boolean(d.isPaper),
      })),
      // Seen before, not in Tradetron's current lists because the account is set to the other region now.
      seen_before: this.otherRegion(w).map((d) => ({ id: d.id, name: d.name, type: d.type, currency: d.currency, market: d.market, last_seen: d.last_seen })),
    }));
  }

  async start() {
    await this.usage.load();
    await this.history.load();
    await this.registry.load();
    // open with what was saved last: shown until Tradetron answers, and when it can't be reached
    await this.positions.load(this.workers.map((w) => w.account.id));
    for (const w of this.workers) w.hydrate(this.positions.latest(w.account.id));
    if (this.config.onDemand) {
      // pages start the refreshes (see refreshDue); the one read they can't be counted on for is the day's last
      if (this.config.endOfDayRead && !this.config.hosted && !this.config.demo) {
        this.captureTimer = setInterval(() => this.captureEndOfDay(), 5 * 60_000);
        this.captureTimer.unref?.();
      }
      return;
    }
    for (const w of this.workers) {
      w.run().catch((err) => console.error(`[${w.account.name}] worker stopped:`, err));
    }
  }

  /**
   * On-demand mode (config.onDemand: the default, and always on Vercel): refresh this view's accounts
   * that are due. An open page asks every few seconds, so its accounts refresh at the usual pace, and
   * nothing is fetched while no page is open. The first time, and after a break, wait (up to waitMs)
   * for the lists of deployments, so the page opens with current data; positions keep loading after
   * the answer, and the page's next polls pick them up.
   */
  async refreshDue({ waitMs = 9000, accountId = null } = {}) {
    const workers = accountId ? this.workers.filter((w) => w.account.id === accountId) : this.workers;
    const runs = workers.map((w) => w.refreshIfDue()).filter(Boolean);
    if (!runs.length) return;
    this.keepAlive?.(Promise.allSettled(runs));
    const end = Date.now() + waitMs;
    while (workers.some((w) => w.catchingUp()) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  }

  onUpdate() {
    // Wait until every account has answered (or failed) once, so the curve never shows a partial total.
    // On demand, only the accounts someone is looking at count, once all of them are up to date.
    const onDemand = this.config.onDemand;
    const counted = onDemand ? this.workers.filter((w) => Date.now() - w.askedAt < 5 * 60_000) : this.workers;
    if (counted.some((w) => (onDemand ? w.catchingUp() : !w.lastUpdated && w.status === 'loading'))) return;
    const ready = counted.filter((w) => w.lastUpdated);
    if (ready.length) this.history.sample(ready.map((w) => ({ id: w.account.id, deployments: [...w.deployments.values()] })));
  }

  /** Live broker prices (this PC only): a QuoteService from src/quotes.js, or null. */
  setQuotes(service) {
    this.quotes = service;
  }

  /** Adds `live` to the open legs the brokers priced, and the underlyings' prices; asks for what a page now shows. */
  addLivePrices(accounts) {
    const q = this.quotes;
    const indices = { INR: {}, USD: {} };
    const ask = { INR: new Set(), USD: new Set() };
    const legsOf = (d) => (d.positions?.legs || []).filter((l) => l.status === 'open');
    for (const a of accounts) {
      for (const d of a.deployments) {
        const cur = d.currency === 'USD' ? 'USD' : 'INR';
        if (!q.enabled(cur)) continue;
        for (const l of legsOf(d)) {
          ask[cur].add(l.symbol);
          const o = parseOption(l.symbol);
          if (o) ask[cur].add(o.underlying);
        }
      }
    }
    for (const cur of Object.keys(ask)) q.want(cur, [...ask[cur]]);
    for (const a of accounts) {
      for (const d of a.deployments) {
        if (!d.positions?.legs?.length) continue;
        const cur = d.currency === 'USD' ? 'USD' : 'INR';
        d.positions = {
          ...d.positions,
          legs: d.positions.legs.map((l) => {
            const live = l.status === 'open' ? q.get(cur, l.symbol) : null;
            const o = parseOption(l.symbol);
            const under = o && q.get(cur, o.underlying);
            if (under) indices[cur][o.underlying] = { price: under.price, at: under.at };
            return live ? { ...l, live } : l;
          }),
        };
      }
    }
    return { indices, status: q.status() };
  }

  /** The state of the accounts, or of one account (accountId): what GET /api/state and GET /api/accounts/{id}/state answer. */
  getState({ accountId = null } = {}) {
    let warnings = this.config.configWarnings || [];
    if (this.username != null) {
      // leave out warnings about accounts this person doesn't see
      const mine = new Set(this.workers.map((w) => w.account.name));
      const others = this.config.accounts.map((a) => a.name).filter((n) => !mine.has(n));
      warnings = warnings.filter((w) => !others.some((n) => w.startsWith(`"${n}":`)));
    }
    const accounts = this.workers.filter((w) => !accountId || w.account.id === accountId).map((w) => w.snapshot());
    const live = this.quotes ? this.addLivePrices(accounts) : null;
    return {
      demo: Boolean(this.config.demo),
      hosted: Boolean(this.config.hosted),
      publish: this.publisher ? this.publisher.status() : null,
      user: this.username ?? null,
      setupError: this.config.setupError || null,
      configWarnings: warnings,
      generatedAt: new Date().toISOString(),
      settings: {
        refreshSeconds: this.config.refreshSeconds,
        offHoursRefreshSeconds: this.config.offHoursRefreshSeconds,
        notificationsRefreshSeconds: this.config.notificationsRefreshSeconds,
        // with refreshWhenClosed the refreshes don't depend on the page, so pausing it saves nothing
        idlePauseMinutes: this.config.onDemand ? this.config.idlePauseMinutes : 0,
        marketOpen: isMarketOpen(this.config.marketHours),
        sessions: marketSessions(this.config.marketHours),
        marketHours: this.config.marketHours,
      },
      accounts,
      live,
    };
  }

  getHistory() {
    const h = this.history.get();
    if (this.username == null) return h;
    // one person's curve: their accounts only, totals added up again from those
    const ids = new Set(this.workers.map((w) => w.account.id));
    const add = (a, b) => Math.round(((a || 0) + b) * 100) / 100;
    const points = [];
    for (const p of h.points) {
      const point = { t: p.t, ...Object.fromEntries(BUCKETS.map((b) => [b, {}])), byAccount: {} };
      let any = false;
      for (const [id, acc] of Object.entries(p.byAccount || {})) {
        if (!ids.has(id)) continue;
        point.byAccount[id] = acc;
        for (const bucket of BUCKETS) {
          for (const [cur, v] of Object.entries(acc?.[bucket] || {})) {
            point[bucket][cur] = add(point[bucket][cur], v);
            any = true;
          }
        }
      }
      if (any) points.push(point);
    }
    return { ...h, points };
  }

  /** For the launcher: is it running, and is anything wrong. No names, no amounts. */
  getStatus({ signIn = false } = {}) {
    return {
      app: 'tradetron-dashboard',
      demo: Boolean(this.config.demo),
      setupError: this.config.setupError || null,
      signIn,
      accounts: this.workers.map((w) => ({ status: w.status })),
    };
  }

  findWorker(accountId) {
    return this.workers.find((w) => w.account.id === accountId);
  }

  requestRefresh(accountId, deploymentId) {
    const targets = accountId ? [this.findWorker(accountId)].filter(Boolean) : this.workers;
    // All accounts at once would be one burst of calls from this computer, which Tradetron answers with rate limits: spread them out.
    const spread = !accountId && !deploymentId && targets.length > 3 ? this.config.refreshSpreadMs ?? 1500 : 0;
    targets.forEach((w, i) => {
      if (spread && i) setTimeout(() => w.requestRefresh(deploymentId, { listOnly: true }), i * spread).unref?.();
      else w.requestRefresh(deploymentId, { listOnly: Boolean(spread) });
    });
    return targets.length;
  }

  /**
   * One account's refresh, or one of its strategies' (just its positions, nothing else is read).
   * Returns false when there is no such account or strategy.
   */
  refreshOne(accountId, deploymentId = null) {
    const w = this.findWorker(accountId);
    if (!w || (deploymentId && !w.deployments.has(String(deploymentId)))) return false;
    w.requestRefresh(deploymentId ? String(deploymentId) : null);
    return true;
  }

  /** The second connection to Tradetron (see connect.js): this PC only, and only accounts with "connect": true. */
  setConnect(connect) {
    this.connect = connect;
    for (const w of this.workers) w.connect = w.account.connect ? connect : null;
  }

  /** What connect.js needs to know of an account's strategies. */
  connectDeployments(accountId) {
    const w = this.findWorker(accountId);
    if (!w) return [];
    const known = new Map();
    const saved = this.positions.ledger.accounts.get(accountId);
    // strategies since removed from the account: their past P&L can still be read, their orders cannot
    const capitalOf = (id) => Object.keys(saved.days).sort().reverse().map((date) => saved.days[date][id]?.[1]).find((c) => c != null) ?? null;
    for (const [id, d] of Object.entries(saved?.deployments || {})) known.set(id, { ...d, id, capital: capitalOf(id), removed: w.deployments.size > 0 });
    for (const d of w.deployments.values()) known.set(String(d.id), d);
    return [...known.values()]
      .filter((d) => /^\d+$/.test(String(d.id)))
      .map((d) => ({ id: String(d.id), name: d.name, type: d.type, currency: d.currency, isPaper: d.isPaper, capital: d.capital ?? null, removed: Boolean(d.removed), zone: w.zoneOf(d), sessions: w.sessionsFor(d) }));
  }

  /** The accounts of this view that may be connected, by id. */
  connectable(accountId) {
    return this.connect ? this.workers.find((w) => w.account.id === accountId && w.account.connect) : null;
  }

  /** Orders often while a market is open, seldom otherwise. */
  syncConnected() {
    // one account at a time, so many connected accounts do not all call Tradetron at once
    this.syncingAll ||= (async () => {
      for (const w of this.workers) {
        if (!w.connect?.status(w.account.id).connected) continue;
        const every = (isMarketOpen(w.sessions()) ? 10 : 60) * 60_000;
        if (Date.now() - w.connect.state(w.account.id).lastSync >= every) await w.connect.sync(w.account.id);
      }
    })().finally(() => (this.syncingAll = null));
  }

  /** The daily P&L of this view's accounts, every day saved: what the Reports tab is worked out from. */
  reportData() {
    return {
      generatedAt: new Date().toISOString(),
      accounts: this.workers.map((w) => ({
        id: w.account.id,
        name: w.account.name,
        order: w.account.order ?? null,
        market: w.account.market || null,
        deployments: this.positions.ledger.series(w.account.id),
      })),
    };
  }

  /**
   * Past daily P&L from a sheet or CSV (see import-history.js): { text, account, dryRun }. Only into this view's accounts.
   */
  async importHistory({ text, account = '', dryRun = false }) {
    const ledger = this.positions.ledger;
    const accounts = this.workers.map((w) => {
      const known = new Map();
      for (const d of this.registry.forAccount(w.account.id)) known.set(String(d.id), { ...d, id: String(d.id), isPaper: /paper/i.test(`${d.type || ''} ${d.broker || ''}`) });
      for (const [id, d] of Object.entries(ledger.accounts.get(w.account.id)?.deployments || {})) known.set(id, { ...known.get(id), ...d, id });
      for (const d of w.deployments.values()) known.set(String(d.id), { ...d, id: String(d.id), current: true });
      return { id: w.account.id, name: w.account.name, market: w.account.market || null, deployments: [...known.values()] };
    });
    const plan = planImport(text, accounts, { defaultAccount: account, today: dateIn(this.config.timezone) });
    const counts = { added: 0, updated: 0, same: 0, kept: 0 };
    const touched = new Set();
    for (const r of plan.rows) {
      const did = ledger.putImported(r.accountId, r.date, r.dep, r.pnl, r.capital, { dryRun });
      counts[did] += 1;
      if (!dryRun && (did === 'added' || did === 'updated')) touched.add(r.accountId);
    }
    for (const id of touched) await ledger.write(id);
    const dates = plan.rows.map((r) => r.date).sort();
    return {
      dryRun: Boolean(dryRun),
      rows: plan.rows.length,
      ...counts,
      from: dates[0] || null,
      to: dates.at(-1) || null,
      accounts: new Set(plan.rows.map((r) => r.accountId)).size,
      errorCount: plan.errors.length,
      errors: plan.errors.slice(0, 20),
      newCount: plan.newNames.length,
      newNames: plan.newNames.slice(0, 20),
      monthFirst: plan.monthFirst,
    };
  }

  /** Takes every imported day of this view's accounts out again. */
  async removeImportedHistory() {
    let removed = 0;
    for (const w of this.workers) {
      const n = this.positions.ledger.removeImported(w.account.id);
      if (n) await this.positions.ledger.write(w.account.id);
      removed += n;
    }
    return { removed };
  }

  /**
   * On demand, nothing is read while no page is open, so a day nobody looked would be missing from the reports.
   * A while after each market closes, read once every account that has not been read since (this PC only).
   */
  captureDue(now = new Date()) {
    const due = [];
    for (const w of this.workers) {
      if (!w.account.apiKey || w.inflight || w.backoffUntil > now.getTime()) continue; // a rate limit is waited out
      for (const s of w.sessions()) {
        const { weekday, minutes } = localClock(s.timezone, now);
        const late = minutes - toMinutes(s.end) - CAPTURE_AFTER_MIN;
        if (!s.days.includes(weekday) || late < 0) continue;
        const closedAt = now.getTime() - (minutes - toMinutes(s.end)) * 60_000;
        const read = Date.parse(this.positions.days(w.account.id).get(dateIn(s.timezone, now.getTime()))?.updatedAt || w.lastUpdated || 0);
        if (read >= closedAt) continue;
        due.push(w);
        break;
      }
    }
    return due;
  }

  /** Publishing to Supabase (see cloud.js): this PC only, by the button or once after each market's close. */
  setPublisher(publisher) {
    this.publisher = publisher;
  }

  publishEndOfDay(now = new Date()) {
    if (!this.publisher) return null;
    const published = Date.parse(this.publisher.saved.at || '') || 0;
    const due = this.workers.some((w) =>
      w.sessions().some((s) => {
        const { weekday, minutes } = localClock(s.timezone, now);
        const since = minutes - toMinutes(s.end);
        // a little after the end-of-day reads, so they are in what is sent
        return s.days.includes(weekday) && since >= CAPTURE_AFTER_MIN + 10 && published < now.getTime() - since * 60_000;
      }),
    );
    if (!due) return null;
    return this.publisher.publish().then(
      (r) => console.log(`[publish] end of day: ${r.sent} of ${r.total} file(s) sent`),
      (err) => console.error(`[publish] ${err.message}`),
    );
  }

  captureEndOfDay() {
    const due = this.captureDue();
    // spread out, as Refresh accounts does, so Tradetron does not see one burst
    due.forEach((w, i) => {
      setTimeout(() => {
        w.forceList = true;
        w.nextRefreshAt = null;
        w.refreshIfDue()?.catch((err) => console.error(`[${w.account.name}] end-of-day read failed:`, err.message));
      }, i * (this.config.refreshSpreadMs ?? 1500)).unref?.();
    });
    if (due.length) console.log(`[reports] end-of-day read of ${due.length} account(s)`);
  }

  /** The dates for which positions are saved on this computer (this view's accounts), newest first. */
  async savedPositionDates() {
    const dates = new Set(await this.positions.dates(this.workers.map((w) => w.account.id)));
    for (const w of this.workers) {
      if (!w.connect) continue;
      for (const date of w.connect.dates(w.account.id, this.connectDeployments(w.account.id))) if (date < dateIn(w.zoneOf({}))) dates.add(date);
    }
    return [...dates].sort().reverse();
  }

  /**
   * The positions saved on a date, for the accounts of this view, shaped like the accounts of getState() so the page can show
   * them as it shows today's. Tradetron lists no closed position of an earlier day, so this is the only copy of them.
   * Each strategy has the last values this dashboard read that day.
   */
  async savedPositions(date) {
    const accounts = [];
    for (const w of this.workers) {
      const rec = await this.positions.day(w.account.id, date);
      if (!rec && !w.connect) continue;
      const deployments = Object.values(rec?.deployments || {})
        .filter((d) => d.positions)
        .map(({ trading: _t, firstPnl: _f, savedDate: _s, positions, ...d }) => ({ ...d, month: null, positions: { ...positions, saved: false } }));
      const shown = w.connect ? w.connect.dayView(w.account.id, date, deployments.map((d) => w.connect.withOrders(w.account.id, d, w.zoneOf(d))), this.connectDeployments(w.account.id)) : deployments;
      if (!shown.length) continue;
      accounts.push({ id: w.account.id, name: w.account.name, order: w.account.order ?? null, market: w.account.market || null, status: 'ok', error: null, warning: null, lastUpdated: rec?.updatedAt || null, savedDate: date, deployments: shown });
    }
    return { date, generatedAt: new Date().toISOString(), accounts };
  }

  getRaw(accountId, deploymentId) {
    const w = this.findWorker(accountId);
    if (!w) return null;
    if (deploymentId) return w.raw.positions.get(String(deploymentId)) ?? null;
    return w.raw.deployments;
  }
}
