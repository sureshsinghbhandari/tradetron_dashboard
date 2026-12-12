/**
 * Minimal client for Tradetron's read-only Developer API.
 *
 *   GET {baseUrl}/me/deployments?page=&fields=      scope deployments:read
 *   GET {baseUrl}/me/deployments/{id}/positions     scope deployments:read
 *   GET {baseUrl}/creator/deployments?page=&fields= scope creator:read
 *
 * The /me lists only have the region (India or US) the login is set to on Tradetron. The creator list
 * has both, for strategies the login created. Tradetron's US site answers /me for US whatever the
 * login is set to; there is no such address for India.
 *
 * Answers look like { "success": true, "data": ... } or { "success": false, "error": "..." }.
 * A Developer API key can only read: it can never trade, deploy or stop a strategy.
 */

export class TradetronError extends Error {
  constructor(message, { status = 0, retryAfter = 0, kind = 'http' } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.kind = kind;
  }
}

const HINTS = {
  401: 'The key is wrong, expired or revoked. Create a new one in Tradetron (Creator Hub → Developer API).',
  403: 'The key is missing a scope (deployments:read / pnl:read), or this IP is outside the key\'s allowlist.',
  429: 'Tradetron\'s rate limit was reached; the dashboard will wait and retry.',
};

function parseRetryAfter(res, message) {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return header;
  const m = /(\d+)\s*(?:s\b|sec|second)/i.exec(message || '');
  return m ? Number(m[1]) : 60;
}

export function createTradetronClient({ baseUrl, apiKey, timeoutMs = 20_000 }) {
  const root = baseUrl.replace(/\/+$/, '');
  const usRoot = root.replace(/^https:\/\/tradetron\.tech(?=\/|$)/, 'https://tradetron.us');
  return {
    /** us: ask Tradetron's US site (same API, same key). */
    async get(pathAndQuery, { us = false } = {}) {
      let res;
      try {
        res = await fetch((us ? usRoot : root) + pathAndQuery, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'User-Agent': 'tradetron-multi-account-dashboard/1.0',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const reason = err.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000}s` : err.cause?.code || err.message;
        throw new TradetronError(`Could not reach Tradetron (${reason}).`, { kind: 'network' });
      }

      const text = await res.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }

      if (!res.ok) {
        const msg = String((body && (body.error || body.message)) || text.slice(0, 200) || res.statusText).replace(/[.\s]+$/, '');
        // Tradetron's own message often already says what to do; only add our hint when it doesn't.
        const hint = HINTS[res.status] && !/developer api/i.test(msg) ? ` ${HINTS[res.status]}` : '';
        throw new TradetronError(`HTTP ${res.status}: ${msg}.${hint}`, {
          status: res.status,
          retryAfter: res.status === 429 ? parseRetryAfter(res, msg) : 0,
        });
      }
      if (!body) {
        throw new TradetronError('Tradetron answered with something that is not JSON.', { status: res.status, kind: 'format' });
      }
      if (body.success === false) {
        throw new TradetronError(`Tradetron error: ${body.error || 'success=false'}`, { status: res.status, kind: 'api' });
      }
      return body;
    },
  };
}
