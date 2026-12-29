/* The Broker Token tab: the broker logins saved on this PC, and making today's Tradetron token from them.
 * The password and authenticator secret are sent to the server when saved and never come back. */

export function createBrokerTab({ getJSON, postJSON, esc, hosted, stamp: when, render }) {
  let data = null;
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

  function load(force = false) {
    if (hosted() || loading || (!force && Date.now() - asked < 60_000)) return;
    loading = true;
    asked = Date.now();
    getJSON('api/broker-logins')
      .then((body) => {
        const next = body.logins;
        const same = JSON.stringify(next) === JSON.stringify(data) && online === body.online;
        online = body.online;
        data = next;
        if (!same) changed();
      })
      .catch((err) => {
        note = `Could not read the broker logins: ${err.message}`;
        data ??= [];
        changed();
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
      <div class="broker-actions">
        <button class="btn primary" type="submit">Save</button>
        <button class="btn" type="button" data-action="broker-cancel">Cancel</button>
      </div>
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
    </div>`;
  }

  function html() {
    const head = '<div class="broker-intro"><h2>Broker Token</h2><p class="muted">NSE needs a new broker token every day. This signs in to Finvasia (Shoonya) for you and sends the token to Tradetron.</p></div>';
    if (hosted()) return `<div class="broker">${head}<div class="notice info"><span class="icon">i</span><div>Broker passwords are kept on your PC only. Open the dashboard there to add or change logins. The daily run happens in GitHub Actions.</div></div></div>`;
    if (!data) return `<div class="broker">${head}<p class="muted">Loading…</p></div>`;
    return `<div class="broker">${head}
      ${note ? `<div class="notice info"><span class="icon">i</span><div>${esc(note)}</div></div>` : ''}
      ${data.map(card).join('')}
      ${editing === 'new' ? `<div class="card broker-card">${form({})}</div>` : '<div><button class="btn" type="button" data-action="broker-add">Add broker login</button></div>'}
      ${daily()}
    </div>`;
  }

  function daily() {
    const title = '<b>Daily at 8:30 AM IST (GitHub Actions)</b>';
    if (online) {
      return `<div class="card broker-card">${title}
        <p>Logins are saved encrypted in your Supabase, where the daily run reads them: <b>adding or changing one needs nothing else</b>.</p>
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
      act(() => postJSON('api/broker-logins/run', { id })).finally(() => {
        busy.delete(id);
        changed();
      });
    } else if (action === 'broker-code') {
      act(async () => {
        const { code, seconds } = await postJSON('api/broker-logins/code', { id });
        codes.set(id, `${code} (${seconds}s)`);
        setTimeout(() => {
          codes.delete(id);
          changed();
        }, seconds * 1000);
      });
    } else if (action === 'broker-remove') {
      const login = data?.find((l) => l.id === id);
      if (confirm(`Remove the broker login "${login?.name}" from this PC?`)) act(() => postJSON('api/broker-logins/remove', { id }));
    }
    return true;
  }

  function onSubmit(ev) {
    const el = ev.target;
    if (!el.classList?.contains('broker-form')) return;
    ev.preventDefault();
    const body = { id: el.dataset.id || undefined, ...Object.fromEntries(new FormData(el)) };
    note = '';
    // a refused save keeps the form and what was typed: only the message is added
    postJSON('api/broker-logins', body)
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
