export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export class BudgetExhaustedError extends Error {
  constructor(used, budget) {
    super(`Daily call budget reached (${used}/${budget}). Polling resumes tomorrow.`);
    this.kind = 'budget';
  }
}

/**
 * One limiter per API key. Calls are spaced evenly (60s / callsPerMinute apart), which is
 * what Tradetron's own sample does, and stop once the daily budget is used up. A 429 from
 * Tradetron pauses the key for the number of seconds it asks for.
 */
export class RateLimiter {
  constructor({ id, callsPerMinute, dailyBudget, usage }) {
    this.id = id;
    this.spacingMs = Math.ceil(60_000 / Math.max(1, callsPerMinute));
    this.dailyBudget = dailyBudget;
    this.usage = usage;
    this.lastCallAt = 0;
    this.pausedUntil = 0;
    this.recent = [];
    this.queue = Promise.resolve();
  }

  /** Resolves when the caller may make one API call. */
  acquire() {
    const turn = this.queue.then(() => this.#waitForSlot());
    // keep the chain alive even if one waiter throws
    this.queue = turn.catch(() => {});
    return turn;
  }

  async #waitForSlot() {
    for (;;) {
      const used = this.usage.count(this.id);
      if (used >= this.dailyBudget) throw new BudgetExhaustedError(used, this.dailyBudget);
      const now = Date.now();
      const readyAt = Math.max(this.pausedUntil, this.lastCallAt + this.spacingMs);
      if (readyAt <= now) {
        this.lastCallAt = now;
        this.recent.push(now);
        this.usage.increment(this.id);
        return;
      }
      await sleep(readyAt - now);
    }
  }

  pause(seconds) {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + seconds * 1000);
  }

  stats() {
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    return {
      lastMinute: this.recent.length,
      today: this.usage.count(this.id),
      dailyBudget: this.dailyBudget,
      pausedUntil: this.pausedUntil > now ? new Date(this.pausedUntil).toISOString() : null,
    };
  }
}
