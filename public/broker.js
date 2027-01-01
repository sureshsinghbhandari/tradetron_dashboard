/* The Broker Token tab: the broker logins saved on this PC, and making today's Tradetron token from them.
 * The password and authenticator secret are sent to the server when saved and never come back. */

export function createBrokerTab({ esc, hosted, stamp: when, render, fetchImpl = (...a) => fetch(...a) }) {
  let data = null;
  let password = ''; // the dashboard password, asked for on a server; kept only while the page is open
  let locked = ''; // why the password is asked for
  let closed = ''; // why the tab can't be used here
  let online = false;
  let stamp = 0;
  let loading = false;
  let asked = 0;
  let editing = null; // a login's id, 'new', or null
  let note = ''; // the last error or answer of an action
  const busy = new Set();
  const codes = new Map();
  const saved = new Set(); // logins whose time was just saved

  const changed = () => {
    stamp += 1;
    render();
  };

  /** The server's broker addresses; body given = POST. */
  async function call(path, body) {
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    if (password) headers.Authorization = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${location.pathname.split('/')[2] || ''}:${password}`)))}`;
    const res = await fetchImpl(`api/broker-logins${path}`, { method: body ? 'POST' : 'GET', cache: 'no-store', headers, body: body ? JSON.stringify(body) : undefined });
    const answer = await res.json().catch(() => ({}));
    if (res.ok) return body ? answer.data : answer;
    throw Object.assign(new Error(answer.error || `HTTP ${res.status}`), { status: res.status, needPassword: answer.needPassword });
  }

  function load(force = false) {
    if (loading || (!force && Date.now() - asked < 60_000)) return;
    loading = true;
    asked = Date.now();
    call('')
      .then((body) => {
        const next = body.logins;
        const same = !locked && !closed && JSON.stringify(next) === JSON.stringify(data) && online === body.online;
        locked = closed = '';
        online = body.online;
        data = next;
        if (!same) changed();
      })
      .catch((err) => {
        const before = `${locked}\n${closed}\n${note}`;
        if (err.needPassword || err.status === 401) {
          locked = password ? 'Wrong password, or too many tries.' : err.message;
          password = '';
          data = null;
        } else if (hosted() && (err.status === 400 || err.status === 403)) closed = err.message;
        else {
          note = `Could not read the broker logins: ${err.message}`;
          data ??= [];
        }
        if (before !== `${locked}\n${closed}\n${note}`) changed();
      })
      .finally(() => {
        loading = false;
      });
  }

  function form(login) {
    const saved = login.id ? 'Saved: leave empty to keep it' : '';
    const field = (label, name, type, value, hint) =>
      `<label><span>${label}</span><input name="${name}" type="${type}" value="${esc(value)}" placeholder="${esc(hint)}" autocomplete="${type === 'password' ? 'new-password' : 'off'}" spellcheck="false"></label>`;
    return `<form class="broker-form" data-id="${esc(login.id || '')}">
      ${field('Name', 'name', 'text', login.name || '', 'My Finvasia')}
      ${field('Tradetron login address', 'authUrl', 'url', login.authUrl || '', 'https://finvasiav4.broker.tradetron.tech/auth/…')}
      ${field('Broker user ID', 'userId', 'text', login.userId || '', 'FA12345')}
      ${field('Broker password', 'password', 'password', '', saved)}
      ${field('Authenticator secret key', 'totpSecret', 'password', '', saved || 'The long key, not the 6-digit code')}
      ${login.id ? '' : '<label><span>Automatic daily run at (IST, India time)</span><input name="runAt" type="time" value="08:30"></label>'}
      <div class="broker-actions">
        <button class="btn primary" type="submit">Save</button>
        <button class="btn" type="button" data-action="broker-cancel">Cancel</button>
      </div>
    </form>`;
  }

  /** The automatic run of one login, on its card. */
  function autoRun(l) {
    if (!online) return '<p class="muted">Automatic daily run: not set up (needs Supabase, see the README).</p>';
    return `<form class="broker-form broker-time" data-id="${esc(l.id)}">
      <label><span><b>Automatic daily run (GitHub Actions)</b> at, IST (India time)</span>
        <span class="broker-actions"><input name="runAt" type="time" value="${esc(l.runAt)}"><button class="btn" type="submit">Save time</button>
          <span class="muted">${saved.has(l.id) ? 'Saved' : l.runAt ? 'On' : 'Off'}</span></span></label>
      <p class="muted">GitHub checks every 15 minutes and often starts late, so leave some margin. Empty the time to turn it off.</p>
    </form>`;
  }

  function card(l) {
    if (editing === l.id) return `<div class="card broker-card">${form(l)}</div>`;
    const running = busy.has(l.id) || l.running;
    const last = l.lastRun
      ? `<p class="broker-last ${l.lastRun.ok ? 'ok' : 'bad'}"><b>${l.lastRun.ok ? 'Token sent' : 'Failed'}</b> ${esc(when(l.lastRun.at))}. ${esc(l.lastRun.message)}</p>`
      : '<p class="broker-last muted">Not run yet.</p>';
    const id = esc(l.id);
    return `<div class="card broker-card">
      <div class="broker-head"><b>${esc(l.name)}</b> <span class="muted">${esc(l.userId)}</span></div>
      <p class="muted broker-url">${esc(l.authUrl)}</p>
      ${last}
      <div class="broker-actions">
        <button class="btn primary" type="button" data-action="broker-run" data-value="${id}" ${running ? 'disabled' : ''}>${running ? 'Signing in…' : 'Generate token now'}</button>
        <button class="btn" type="button" data-action="broker-code" data-value="${id}" title="Compare it with your authenticator app">Show code</button>
        ${codes.has(l.id) ? `<span class="broker-code">${esc(codes.get(l.id))}</span>` : ''}
        <span class="grow"></span>
        <button class="btn ghost" type="button" data-action="broker-edit" data-value="${id}">Edit</button>
        <button class="btn ghost" type="button" data-action="broker-remove" data-value="${id}">Remove</button>
      </div>
      ${autoRun(l)}
    </div>`;
  }

  function html() {
    const head = '<div class="broker-intro"><h2>Broker Token</h2><p class="muted">NSE needs a new broker token every day. This signs in to Finvasia (Shoonya) for you and sends the token to Tradetron.</p></div>';
    const notice = (text) => `<div class="notice info"><span class="icon">i</span><div>${esc(text)}</div></div>`;
    if (closed) return `<div class="broker">${head}${notice(closed)}</div>`;
    if (locked) {
      return `<div class="broker">${head}${notice(locked)}<div class="card broker-card"><form class="broker-form broker-unlock">
        <label><span>Dashboard password</span><input name="password" type="password" autocomplete="current-password" required></label>
        <div class="broker-actions"><button class="btn primary" type="submit">Unlock</button></div>
      </form></div></div>`;
    }
    if (!data) return `<div class="broker">${head}<p class="muted">Loading…</p></div>`;
    return `<div class="broker">${head}
      ${note ? `<div class="notice info"><span class="icon">i</span><div>${esc(note)}</div></div>` : ''}
      ${data.map(card).join('')}
      ${editing === 'new' ? `<div class="card broker-card">${form({})}</div>` : '<div><button class="btn" type="button" data-action="broker-add">Add broker login</button></div>'}
    </div>`;
  }

  /** Runs one action; its error is shown in the tab. */
  async function act(work) {
    note = '';
    try {
      await work();
    } catch (err) {
      note = err.message;
    }
    asked = 0;
    changed();
    load(true);
  }

  function onAction(action, id) {
    if (!action.startsWith('broker-')) return false;
    if (action === 'broker-add' || action === 'broker-edit' || action === 'broker-cancel') {
      editing = action === 'broker-add' ? 'new' : action === 'broker-edit' ? id : null;
      note = '';
      changed();
    } else if (action === 'broker-run') {
      busy.add(id);
      changed();
      act(() => call('/run', { id })).finally(() => {
        busy.delete(id);
        changed();
      });
    } else if (action === 'broker-code') {
      act(async () => {
        const { code, seconds } = await call('/code', { id });
        codes.set(id, `${code} (${seconds}s)`);
        setTimeout(() => {
          codes.delete(id);
          changed();
        }, seconds * 1000);
      });
    } else if (action === 'broker-remove') {
      const login = data?.find((l) => l.id === id);
      if (confirm(`Remove the broker login "${login?.name}" ?`)) act(() => call('/remove', { id }));
    }
    return true;
  }

  function onSubmit(ev) {
    const el = ev.target;
    if (!el.classList?.contains('broker-form')) return;
    ev.preventDefault();
    if (el.classList.contains('broker-unlock')) {
      password = el.elements.password.value;
      locked = '';
      changed();
      return load(true);
    }
    const id = el.dataset.id || undefined;
    // the card's time form sends the rest as saved; an empty password and secret keep what is saved
    const kept = el.classList.contains('broker-time') ? data?.find((l) => l.id === id) : null;
    const body = { ...(kept && { name: kept.name, authUrl: kept.authUrl, userId: kept.userId }), id, ...Object.fromEntries(new FormData(el)) };
    note = '';
    // a refused save keeps the form and what was typed: only the message is added
    call('', body)
      .then(() => {
        if (kept) saved.add(id);
        else editing = null;
        asked = 0;
        changed();
        load(true);
      })
      .catch((err) => {
        let msg = el.querySelector('.broker-error');
        if (!msg) el.append((msg = Object.assign(document.createElement('p'), { className: 'broker-error' })));
        msg.textContent = err.message;
      });
  }

  return { load, html, onAction, onSubmit, stamp: () => stamp };
}
