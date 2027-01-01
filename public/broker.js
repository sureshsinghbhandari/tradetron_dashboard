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
      <label><span>Run automatically every day at (IST, India time)</span><input name="runAt" type="time" value="${esc(login.id ? login.runAt : '08:30')}"></label>
      <p class="muted">Leave the time empty to turn the automatic run off.</p>
      <div class="broker-actions">
        <button class="btn primary" type="submit">Save</button>
        <button class="btn" type="button" data-action="broker-cancel">Cancel</button>
      </div>
    </form>`;
  }

  /** "08:30" -> "8:30 AM" */
  const clock = (t) => {
    const [h, m] = t.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  };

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
      <p>${!online ? '' : l.runAt ? `Runs daily at <b>${clock(l.runAt)} IST</b>` : 'Automatic run is off'}</p>
      ${last}
      <div class="broker-actions">
        <button class="btn primary" type="button" data-action="broker-run" data-value="${id}" ${running ? 'disabled' : ''}>${running ? 'Signing in…' : 'Generate token now'}</button>
        <button class="btn" type="button" data-action="broker-code" data-value="${id}" title="Compare it with your authenticator app">Show code</button>
        ${codes.has(l.id) ? `<span class="broker-code">${esc(codes.get(l.id))}</span>` : ''}
        <span class="grow"></span>
        <button class="btn ghost" type="button" data-action="broker-edit" data-value="${id}">Edit</button>
        <button class="btn ghost" type="button" data-action="broker-remove" data-value="${id}">Remove</button>
      </div>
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
      ${daily()}
    </div>`;
  }

  function daily() {
    const title = '<b>Automatic daily run (GitHub Actions)</b>';
    if (online) {
      return `<div class="card broker-card">${title}
        <p>Logins are saved encrypted in your Supabase, where GitHub Actions reads them: <b>adding or changing one needs nothing else</b>.</p>
        <p class="muted">Set each login’s time with <b>Edit</b>. GitHub checks every 15 minutes and often starts late, so set it well before you need the token.</p>
        <details><summary class="muted">One-time GitHub setup</summary>
          <p class="muted">In the repository, under <b>Settings → Secrets and variables → Actions</b>, add <code>SUPABASE_URL</code> and <code>SUPABASE_SECRET_KEY</code> (both from <code>supabase.local.json</code>) and <code>TT_BROKER_KEY</code>, copied with:</p>
          <pre>Get-Content broker-key.local | Set-Clipboard</pre>
        </details>
      </div>`;
    }
    return `<div class="card broker-card">${title}
      <p>Not set up yet: logins are saved on this PC only. Put your Supabase project's address and secret key in <code>supabase.local.json</code>, then restart the dashboard. Logins you have already added move there by themselves.</p>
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
    const body = { id: el.dataset.id || undefined, ...Object.fromEntries(new FormData(el)) };
    note = '';
    // a refused save keeps the form and what was typed: only the message is added
    call('', body)
      .then(() => {
        editing = null;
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
