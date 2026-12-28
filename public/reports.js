/* The Reports tab: daily, monthly, quarterly, yearly, custom period and per-strategy reports, worked out
 * from the daily P&L the server keeps (/api/reports). app.js hands in the page's own helpers. */

const TABS = [['daily', 'Daily'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['yearly', 'Yearly'], ['custom', 'Custom period'], ['strategy', 'Strategy analysis']];
const GROUPS = { strategy: 'Strategy', account: 'Account', deployment: 'Deployment' };

export function createReports(ctx) {
  const { getJSON, postJSON, money, moneyCompact, pct, tone, esc, int, xlsxBlob, niceTicks, barPath, showTip, hideTip, tipRow, ui, persistUi, render } = ctx;

  let data = null;
  let stamp = 0;
  let asked = 0;
  let failed = false;
  let sig = '';
  const picked = { daily: null, monthly: null, quarterly: null, yearly: null }; // null = the latest
  const range = { from: null, to: null };
  let subject = null; // the strategy / account / deployment analysed
  let view = null; // what is shown now, for the charts and the downloads

  function load() {
    if (Date.now() - asked < 60_000) return;
    asked = Date.now();
    getJSON('api/reports')
      .then((body) => {
        const next = JSON.stringify(body.accounts);
        failed = false;
        if (next === sig) return;
        sig = next;
        data = body;
        stamp += 1;
        render();
      })
      .catch(() => {
        failed = true;
        stamp += 1;
        render();
      });
  }

  /* ---------- the numbers */

  /** The deployments kept by the header switches and by the Account and Strategy pickers. */
  function deployments() {
    const all = shown();
    const account = all.filter((d) => d.accountId === ui.report.account);
    if (!account.length) return all; // every account (also when the picked one has nothing in this market)
    const one = account.filter((d) => String(d.id) === ui.report.strategy);
    return one.length ? one : account;
  }

  /** The Account picker, and the Strategy picker once the picked account has more than one. */
  function pickers() {
    const all = shown();
    if (!all.length) return '';
    const accounts = new Map(all.map((d) => [d.accountId, d.account]));
    const mine = all.filter((d) => d.accountId === ui.report.account);
    const option = (value, label, chosen) => `<option value="${esc(value)}" ${value === chosen ? 'selected' : ''}>${esc(label)}</option>`;
    const pick = (label, id, options) => `<label class="sort-pick"><span class="muted">${label}</span><select id="${id}">${options}</select></label>`;
    const account = pick('Account', 'repAccount', option('', 'All accounts', '') + [...accounts].map(([id, name]) => option(id, name, ui.report.account)).join(''));
    const strategy = mine.length > 1 ? pick('Strategy', 'repStrategy', option('', 'All strategies', '') + mine.map((d) => option(String(d.id), d.name || String(d.id), ui.report.strategy)).join('')) : '';
    return `<div class="rep-head">${account}${strategy}</div>`;
  }

  /** The deployments the header switches keep, each with its days: [[date, pnl, capital]]. */
  function shown() {
    const mk = ctx.currentMarket();
    const text = ui.search.trim().toLowerCase();
    const out = [];
    for (const a of data.accounts) {
      for (const d of a.deployments) {
        if ((ctx.depMarket(d, a) || mk) !== mk || !ctx.typeShown(d) || (d.isPaper && !ctx.includePaper())) continue;
        if (text && !`${a.name} ${d.name} ${d.id}`.toLowerCase().includes(text)) continue;
        out.push({ ...d, account: a.name, accountId: a.id });
      }
    }
    return out;
  }

  function groups(list) {
    const by = ui.report.group;
    const map = new Map();
    for (const d of list) {
      const key = by === 'strategy' ? d.name || d.id : by === 'account' ? d.accountId : `${d.accountId}/${d.id}`;
      const label = by === 'strategy' ? d.name || d.id : by === 'account' ? d.account : `${d.name || d.id} · ${d.account}`;
      if (!map.has(key)) map.set(key, { key, label, deps: [] });
      map.get(key).deps.push(d);
    }
    return [...map.values()];
  }

  /** P&L, capital and the day-by-day figures of some deployments between two dates (inclusive). */
  function summary(deps, from, to) {
    const byDate = new Map();
    let capital = 0;
    let hasCapital = false;
    for (const d of deps) {
      let cap = null;
      for (const [date, pnl, c] of d.days) {
        if (date < from || date > to) continue;
        byDate.set(date, (byDate.get(date) || 0) + pnl);
        if (c != null) cap = c;
      }
      if (cap != null) {
        capital += cap;
        hasCapital = true;
      }
    }
    const days = [...byDate].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    let sum = 0;
    let peak = 0;
    let worstFall = 0;
    for (const [, v] of days) {
      sum += v;
      peak = Math.max(peak, sum);
      worstFall = Math.min(worstFall, sum - peak);
    }
    const values = days.map((x) => x[1]);
    const moved = values.filter((v) => v !== 0);
    const cap = hasCapital ? capital : null;
    const over = (v) => (cap ? v / cap : null);
    return {
      days,
      count: days.length,
      pnl: days.length ? sum : null,
      capital: cap,
      roi: days.length ? over(sum) : null,
      winRate: moved.length ? moved.filter((v) => v > 0).length / moved.length : null,
      best: values.length ? Math.max(...values) : null,
      worst: values.length ? Math.min(...values) : null,
      drawdown: days.length ? over(sum - peak) : null,
      maxDrawdown: days.length ? over(worstFall) : null,
    };
  }

  const quarterOf = (date) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
  const keyOf = { daily: (d) => d, monthly: (d) => d.slice(0, 7), quarterly: quarterOf, yearly: (d) => d.slice(0, 4) };

  function bounds(tab, key) {
    if (tab === 'daily') return [key, key];
    if (tab === 'monthly') return [`${key}-01`, `${key}-31`];
    if (tab === 'yearly') return [`${key}-01-01`, `${key}-12-31`];
    const q = Number(key.slice(-1));
    const month = (n) => String(n).padStart(2, '0');
    return [`${key.slice(0, 4)}-${month(q * 3 - 2)}-01`, `${key.slice(0, 4)}-${month(q * 3)}-31`];
  }

  const at = (date) => new Date(`${date}T12:00:00Z`);
  const fmtDate = (date) => at(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const fmtMonth = (key) => at(`${key}-01`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const title = (tab, key) => (tab === 'daily' ? fmtDate(key) : tab === 'monthly' ? fmtMonth(key) : tab === 'quarterly' ? key.replace('-', ' ') : key);

  /* ---------- the page */

  const cur = () => ctx.MARKETS[ctx.currentMarket()].currency;
  const amount = (v, sign = true) => `<span class="amt">${money(v, cur(), { sign })}</span>`;
  const pnlCell = (s) => (s.pnl == null ? '<td class="num dim">—</td>' : `<td class="num ${tone(s.pnl)}">${amount(s.pnl)}<span class="rep-roi">${pct(s.roi)}</span></td>`);
  const tile = (label, value, note = '', cls = '') => `<div class="rep-tile"><div class="rep-label">${label}</div><div class="rep-value ${cls}">${value}</div>${note ? `<div class="rep-note">${note}</div>` : ''}</div>`;
  const pnlTile = (label, s) => tile(label, amount(s.pnl), s.pnl == null ? 'No saved day' : `${pct(s.roi)} on capital`, tone(s.pnl));

  const seg = (action, value, label, on) => `<button class="tab" type="button" data-action="${action}" data-value="${value}" aria-pressed="${on}">${label}</button>`;

  function html() {
    view = null;
    const tabs = `<div class="tabs rep-tabs" role="group" aria-label="Report">${TABS.map(([k, l]) => seg('rep-tab', k, l, ui.report.tab === k)).join('')}</div>`;
    const wrap = (body) => `<div class="card rep">${tabs}${data ? pickers() : ''}${body}</div>`;
    if (!data) return wrap(`<p class="muted">${failed ? 'Could not load the reports. Trying again in a minute.' : 'Loading the saved days…'}</p>`);
    const list = deployments();
    const dates = [...new Set(list.flatMap((d) => d.days.map((x) => x[0])))].sort();
    if (!dates.length) {
      return wrap(`<div class="rep-head">${importButton()}</div><p class="muted">No saved day ${ui.search.trim() ? 'matches this filter' : `yet for ${ctx.MARKETS[ctx.currentMarket()].label}`}. A day is saved each time this dashboard reads your accounts.</p>`);
    }
    const coverage = `<p class="caption rep-coverage">Saved days: ${fmtDate(dates[0])} to ${fmtDate(dates.at(-1))} (${int(dates.length)}). Days before this dashboard started saving are not included. ROI and drawdown are against the capital on the last day of the period.</p>`;
    return wrap((ui.report.tab === 'strategy' ? analysisHtml(list, dates) : periodHtml(list, dates)) + coverage);
  }

  const importButton = () => (ctx.hosted() ? '' : '<button type="button" class="btn ghost" data-action="rep-import" title="Add daily P&L of earlier days from a sheet or CSV">Import history</button>');

  /* ---------- import */

  const $ = (id) => document.getElementById(id);
  let checked = null; // what "Check" was asked about: Import takes exactly that

  function openImport() {
    checked = null;
    const select = $('repImportAccount');
    const names = (data?.accounts || []).map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
    select.innerHTML = `<option value="">The one in the Account column</option>${names}`;
    $('repImportMsg').textContent = '';
    $('repImportRun').disabled = true;
    $('repImportDialog').showModal();
  }

  function report(r) {
    const n = (count, word) => `${int(count)} ${word}${count === 1 ? '' : 's'}`;
    const lines = [];
    if (r.rows) {
      lines.push(`<b>${r.dryRun ? 'Ready' : 'Imported'}:</b> ${n(r.added, 'new row')}, ${n(r.updated, 'changed row')}, ${int(r.same)} already there, from ${fmtDate(r.from)} to ${fmtDate(r.to)}, ${n(r.accounts, 'account')}.`);
      if (r.kept) lines.push(`${n(r.kept, 'row')} left as the dashboard itself read them.`);
      if (r.monthFirst) lines.push('Dates are read as month/day/year.');
    }
    if (r.newCount) lines.push(`<b>${n(r.newCount, 'strategy name')} not known from before</b> (kept under that name): ${r.newNames.map(esc).join('; ')}${r.newCount > r.newNames.length ? '; …' : ''}`);
    if (r.errorCount) lines.push(`<b class="neg">${n(r.errorCount, 'row')} left out:</b><br>${r.errors.map((e) => `Line ${e.line}: ${esc(e.message)}`).join('<br>')}${r.errorCount > r.errors.length ? '<br>…' : ''}`);
    return lines.join('<br>');
  }

  /** Check (dryRun) or Import what is in the box. */
  async function runImport(dryRun) {
    const body = dryRun ? { text: $('repImportText').value, account: $('repImportAccount').value, dryRun: true } : { ...checked, dryRun: false };
    const msg = $('repImportMsg');
    if (!body.text?.trim()) {
      msg.textContent = 'Paste the rows, or choose a CSV file, first.';
      return;
    }
    msg.textContent = dryRun ? 'Checking…' : 'Importing…';
    $('repImportRun').disabled = true;
    try {
      const r = await postJSON('api/reports/import', body);
      msg.innerHTML = report(r);
      checked = dryRun ? body : null;
      $('repImportRun').disabled = !dryRun || !(r.added + r.updated);
      if (!dryRun) refresh();
    } catch (err) {
      msg.textContent = err.message;
    }
  }

  async function removeImported() {
    if (!confirm('Remove every imported day? Days the dashboard read itself stay.')) return;
    try {
      const r = await postJSON('api/reports/import/remove', {});
      $('repImportMsg').textContent = `${int(r.removed)} imported row${r.removed === 1 ? '' : 's'} removed.`;
      refresh();
    } catch (err) {
      $('repImportMsg').textContent = err.message;
    }
  }

  function refresh() {
    asked = 0;
    load();
  }

  function bindImport() {
    $('repImportCheck').addEventListener('click', () => runImport(true));
    $('repImportRun').addEventListener('click', () => runImport(false));
    $('repImportRemove').addEventListener('click', removeImported);
    $('repImportClose').addEventListener('click', () => $('repImportDialog').close());
    const stale = () => {
      checked = null;
      $('repImportRun').disabled = true;
    };
    $('repImportText').addEventListener('input', stale);
    $('repImportAccount').addEventListener('change', stale);
    $('repImportFile').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      file?.text().then((text) => {
        $('repImportText').value = text;
        runImport(true);
      });
    });
  }

  function periodHtml(list, dates) {
    const tab = ui.report.tab;
    let from;
    let to;
    let heading;
    let nav;
    if (tab === 'custom') {
      from = range.from || `${dates.at(-1).slice(0, 7)}-01`;
      to = range.to || dates.at(-1);
      heading = `${fmtDate(from)} to ${fmtDate(to)}`;
      nav = `<label class="sort-pick"><span class="muted">From</span><input type="date" id="repFrom" value="${from}"></label>
        <label class="sort-pick"><span class="muted">To</span><input type="date" id="repTo" value="${to}"></label>`;
    } else {
      const keys = [...new Set(dates.map(keyOf[tab]))];
      const i = picked[tab] && keys.includes(picked[tab]) ? keys.indexOf(picked[tab]) : keys.length - 1;
      const key = keys[i];
      [from, to] = bounds(tab, key);
      heading = title(tab, key);
      const step = (n, label, name) => `<button type="button" class="btn ghost small" data-action="rep-step" data-value="${esc(keys[i + n] || '')}" ${keys[i + n] ? '' : 'disabled'} aria-label="${name}">${label}</button>`;
      nav = `${step(-1, '‹', 'Earlier')}<b class="rep-period">${esc(heading)}</b>${step(1, '›', 'Later')}${i < keys.length - 1 ? '<button type="button" class="btn small" data-action="rep-step" data-value="">Latest</button>' : ''}`;
    }

    const daily = tab === 'daily';
    const all = summary(list, from, to);
    const monthStart = `${from.slice(0, 7)}-01`;
    const yearStart = `${from.slice(0, 4)}-01-01`;
    const rows = groups(list)
      .map((g) => ({
        g,
        s: summary(g.deps, from, to),
        month: daily ? summary(g.deps, monthStart, to) : null,
        year: daily ? summary(g.deps, yearStart, to) : null,
      }))
      .filter((r) => (daily ? r.year.count : r.s.count))
      .sort((a, b) => (b.s.pnl ?? -Infinity) - (a.s.pnl ?? -Infinity));

    let tiles;
    let chartDays;
    let chartTitle;
    if (daily) {
      const month = summary(list, monthStart, to);
      const year = summary(list, yearStart, to);
      tiles = pnlTile('Day P&amp;L', all) + pnlTile('Month to date', month) + pnlTile(`Year to date ${from.slice(0, 4)}`, year) + tile('Capital', amount(year.capital, false), `${int(rows.length)} shown`);
      chartDays = month.days;
      chartTitle = `Daily P&L, ${fmtMonth(from.slice(0, 7))}`;
    } else {
      tiles =
        pnlTile('P&amp;L', all) +
        tile('Win rate', pct(all.winRate, { sign: false }), `${int(all.count)} trading day${all.count === 1 ? '' : 's'}`) +
        tile('Best / worst day', `<span class="${tone(all.best)}">${amount(all.best)}</span>`, `<span class="${tone(all.worst)}">${amount(all.worst)}</span>`) +
        tile('Max drawdown', pct(all.maxDrawdown), '', tone(all.maxDrawdown)) +
        tile('Capital', amount(all.capital, false), `${int(rows.length)} shown`);
      chartDays = all.days;
      chartTitle = `P&L, ${heading}`;
    }
    const byMonth = !daily && chartDays.length > 70;
    const bars = byMonth ? monthly(chartDays) : chartDays;

    const head = daily
      ? [GROUPS[ui.report.group], 'Capital', 'Day P&amp;L', 'Month to date', 'Year to date', 'Drawdown', 'Max drawdown']
      : [GROUPS[ui.report.group], 'Capital', 'P&amp;L', 'Days', 'Win rate', 'Best day', 'Worst day', 'Max drawdown'];
    const body = rows
      .map(({ g, s, month, year }) => {
        const name = `<td><button type="button" class="linkish rep-name" data-action="rep-analyse" data-value="${esc(g.key)}">${esc(g.label)}</button>${ui.report.group !== 'deployment' && g.deps.length > 1 ? `<span class="badge">${int(g.deps.length)}</span>` : ''}</td>`;
        return daily
          ? `<tr>${name}<td class="num">${amount(year.capital, false)}</td>${pnlCell(s)}${pnlCell(month)}${pnlCell(year)}<td class="num ${tone(year.drawdown)}">${pct(year.drawdown)}</td><td class="num ${tone(year.maxDrawdown)}">${pct(year.maxDrawdown)}</td></tr>`
          : `<tr>${name}<td class="num">${amount(s.capital, false)}</td>${pnlCell(s)}<td class="num">${int(s.count)}</td><td class="num">${pct(s.winRate, { sign: false })}</td><td class="num ${tone(s.best)}">${amount(s.best)}</td><td class="num ${tone(s.worst)}">${amount(s.worst)}</td><td class="num ${tone(s.maxDrawdown)}">${pct(s.maxDrawdown)}</td></tr>`;
      })
      .join('');

    view = { list, from, to, heading, rows, daily, bars, byMonth };
    return `<div class="rep-head">${nav}<span class="grow"></span>
        <label class="sort-pick"><span class="muted">Rows</span><select id="repGroup">${Object.entries(GROUPS).map(([k, l]) => `<option value="${k}" ${ui.report.group === k ? 'selected' : ''}>By ${l.toLowerCase()}</option>`).join('')}</select></label>
        ${importButton()}
        <button type="button" class="btn ghost" data-action="rep-excel" title="The table below as an Excel file">Download Excel</button>
        <button type="button" class="btn ghost" data-action="rep-days" title="Every saved day of every strategy shown, one row each">Download daily history</button>
      </div>
      <div class="rep-tiles">${tiles}</div>
      <h3 class="rep-h">${esc(chartTitle)}${byMonth ? ' by month' : ''}</h3>
      <div class="chart rep-chart" id="repBars"></div>
      <div class="table-wrap"><table class="grid rep-table">
        <thead><tr>${head.map((h, i) => `<th class="${i ? 'num' : ''}">${h}</th>`).join('')}</tr></thead>
        <tbody>${body || `<tr><td colspan="${head.length}" class="dim">No saved day in this period.</td></tr>`}</tbody>
      </table></div>`;
  }

  function monthly(days) {
    const map = new Map();
    for (const [date, v] of days) map.set(date.slice(0, 7), (map.get(date.slice(0, 7)) || 0) + v);
    return [...map];
  }

  function analysisHtml(list, dates) {
    const all = groups(list).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    const g = all.find((x) => x.key === subject) || all[0];
    const s = summary(g.deps, dates[0], dates.at(-1));
    const months = monthly(s.days);
    const winning = months.filter(([, v]) => v > 0).length;
    const avg = months.length ? months.reduce((n, [, v]) => n + v, 0) / months.length : null;
    let sum = 0;
    const curve = s.days.map(([date, v]) => [date, (sum += v), v]);
    const byMonth = new Map(months);
    const years = [...new Set(months.map(([m]) => m.slice(0, 4)))];
    const monthNames = Array.from({ length: 12 }, (_, i) => at(`2000-${String(i + 1).padStart(2, '0')}-01`).toLocaleDateString('en', { month: 'short', timeZone: 'UTC' }));
    const table = years
      .map((y) => {
        const cells = monthNames
          .map((_, i) => {
            const v = byMonth.get(`${y}-${String(i + 1).padStart(2, '0')}`);
            return v == null ? '<td class="num dim">—</td>' : `<td class="num ${tone(v)}" title="${s.capital ? pct(v / s.capital) : ''}"><span class="amt">${moneyCompact(v, cur(), { sign: true })}</span></td>`;
          })
          .join('');
        const total = months.filter(([m]) => m.startsWith(y)).reduce((n, [, v]) => n + v, 0);
        return `<tr><td>${y}</td>${cells}<td class="num ${tone(total)}"><b class="amt">${moneyCompact(total, cur(), { sign: true })}</b></td></tr>`;
      })
      .join('');

    view = { list, curve };
    return `<div class="rep-head">
        <label class="sort-pick"><span class="muted">${GROUPS[ui.report.group]}</span><select id="repSubject">${all.map((x) => `<option value="${esc(x.key)}" ${x.key === g.key ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
        <label class="sort-pick"><span class="muted">Pick by</span><select id="repGroup">${Object.entries(GROUPS).map(([k, l]) => `<option value="${k}" ${ui.report.group === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      <div class="rep-tiles">
        ${pnlTile('Total P&amp;L', s)}
        ${tile('Win rate', pct(s.winRate, { sign: false }), `${int(s.count)} trading days`)}
        ${tile('Winning months', months.length ? pct(winning / months.length, { sign: false }) : '—', `${int(winning)} of ${int(months.length)}`)}
        ${tile('Average month', amount(avg), '', tone(avg))}
        ${tile('Max drawdown', pct(s.maxDrawdown), `now ${pct(s.drawdown)}`, tone(s.maxDrawdown))}
        ${tile('Best day', amount(s.best), '', tone(s.best))}
        ${tile('Worst day', amount(s.worst), '', tone(s.worst))}
        ${tile('Capital', amount(s.capital, false), s.days.length ? `since ${fmtDate(s.days[0][0])}` : '')}
      </div>
      <h3 class="rep-h">Cumulative P&amp;L</h3>
      <div class="chart rep-chart" id="repCurve"></div>
      <h3 class="rep-h">Month by month</h3>
      <div class="table-wrap"><table class="grid rep-months"><thead><tr><th>Year</th>${monthNames.map((m) => `<th class="num">${m}</th>`).join('')}<th class="num">Total</th></tr></thead><tbody>${table}</tbody></table></div>`;
  }

  /* ---------- charts */

  function frame(el, values) {
    const W = Math.max(300, el.clientWidth || 300);
    const H = 210;
    const left = 58;
    const top = 8;
    const bottom = H - 22;
    const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values), 4);
    const lo = ticks[0];
    const hi = ticks.at(-1);
    const y = (v) => bottom - ((v - lo) / (hi - lo || 1)) * (bottom - top);
    const grid = ticks
      .map((t) => `<line class="${t === 0 ? 'zero' : 'gridline'}" x1="${left}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text class="amt" x="${left - 6}" y="${y(t) + 4}" text-anchor="end">${esc(moneyCompact(t, cur()))}</text>`)
      .join('');
    return { W, H, left, y, grid };
  }

  const xLabels = (keys, x, W, H, left) => {
    const every = Math.max(1, Math.ceil(keys.length / Math.max(1, Math.floor((W - left) / 70))));
    return keys
      .map((k, i) => (i % every ? '' : `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(k.length === 7 ? fmtMonth(k) : fmtDate(k).replace(/ \d{4}$/, ''))}</text>`))
      .join('');
  };

  function drawBars(el) {
    const bars = view.bars;
    if (!bars.length) {
      el.innerHTML = '<div class="empty">No saved day in this period.</div>';
      return;
    }
    const f = frame(el, bars.map((b) => b[1]));
    const slot = (f.W - f.left) / bars.length;
    const w = Math.max(1, Math.min(24, slot - 2));
    const x = (i) => f.left + slot * (i + 0.5);
    const zero = f.y(0);
    // barPath draws sideways bars; turned a quarter it is an upright one with its rounded end away from zero
    const marks = bars
      .map(([, v], i) => `<path class="${v >= 0 ? 'bar-pos' : 'bar-neg'}" transform="rotate(-90)" d="${barPath(-zero, -f.y(v), x(i) - w / 2, w)}"/>`)
      .join('');
    const hits = bars.map((_, i) => `<rect data-i="${i}" x="${f.left + slot * i}" y="0" width="${slot}" height="${f.H}" fill="transparent"/>`).join('');
    el.innerHTML = `<svg viewBox="0 0 ${f.W} ${f.H}" height="${f.H}" role="img" aria-label="P&L bars">${f.grid}${marks}${xLabels(bars.map((b) => b[0]), x, f.W, f.H, f.left)}${hits}</svg>`;
    hover(el, (i) => {
      const [key, v] = bars[i];
      return `<div class="t-title">${esc(key.length === 7 ? fmtMonth(key) : fmtDate(key))}</div>${tipRow('P&L', amount(v), tone(v))}`;
    });
  }

  function drawCurve(el) {
    const curve = view.curve;
    if (!curve.length) return;
    const f = frame(el, curve.map((c) => c[1]));
    const slot = (f.W - f.left - 8) / Math.max(1, curve.length - 1);
    const x = (i) => (curve.length === 1 ? (f.W + f.left) / 2 : f.left + 4 + slot * i);
    const line = curve.map((c, i) => `${i ? 'L' : 'M'}${x(i)},${f.y(c[1])}`).join('');
    const dot = curve.length === 1 ? `<circle cx="${x(0)}" cy="${f.y(curve[0][1])}" r="4" fill="var(--series-1)"/>` : '';
    const hits = curve.map((_, i) => `<rect data-i="${i}" x="${x(i) - slot / 2}" y="0" width="${Math.max(2, slot)}" height="${f.H}" fill="transparent"/>`).join('');
    el.innerHTML = `<svg viewBox="0 0 ${f.W} ${f.H}" height="${f.H}" role="img" aria-label="Cumulative P&L">${f.grid}<path class="rep-line" d="${line}"/>${dot}${xLabels(curve.map((c) => c[0]), x, f.W, f.H, f.left)}${hits}</svg>`;
    hover(el, (i) => {
      const [date, sum, v] = curve[i];
      return `<div class="t-title">${esc(fmtDate(date))}</div>${tipRow('Total so far', amount(sum), tone(sum))}${tipRow('That day', amount(v), tone(v))}`;
    });
  }

  function hover(el, content) {
    el.querySelectorAll('rect[data-i]').forEach((r) => {
      r.addEventListener('mousemove', (ev) => {
        r.setAttribute('fill', 'var(--ink)');
        r.setAttribute('fill-opacity', '0.06');
        showTip(content(Number(r.dataset.i)), ev);
      });
      r.addEventListener('mouseleave', () => {
        r.setAttribute('fill', 'transparent');
        hideTip();
      });
    });
  }

  function draw() {
    if (!view) return;
    hideTip();
    const bars = document.getElementById('repBars');
    if (bars) drawBars(bars);
    const curve = document.getElementById('repCurve');
    if (curve) drawCurve(curve);
  }

  /* ---------- downloads */

  function save(header, rows, sheet, name) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(xlsxBlob(header, rows, sheet));
    link.download = `${name}-${ctx.MARKETS[ctx.currentMarket()].label}-${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  }

  const text = (v) => ({ v, kind: 'text' });
  const price = (v) => ({ v: v == null ? null : Math.round(v * 100) / 100, kind: 'price' });
  const percent = (v) => ({ v: v == null ? null : Math.round(v * 10000) / 100, kind: 'price' });
  const number = (v) => ({ v, kind: 'num' });

  function downloadTable() {
    if (!view?.rows) return;
    const g = GROUPS[ui.report.group];
    const header = view.daily
      ? [g, 'Capital', 'Day P&L', 'Day ROI %', 'Month to date', 'Month ROI %', 'Year to date', 'Year ROI %', 'Drawdown %', 'Max drawdown %']
      : [g, 'Capital', 'P&L', 'ROI %', 'Days', 'Win rate %', 'Best day', 'Worst day', 'Max drawdown %'];
    const rows = view.rows.map(({ g: group, s, month, year }) =>
      view.daily
        ? [text(group.label), price(year.capital), price(s.pnl), percent(s.roi), price(month.pnl), percent(month.roi), price(year.pnl), percent(year.roi), percent(year.drawdown), percent(year.maxDrawdown)]
        : [text(group.label), price(s.capital), price(s.pnl), percent(s.roi), number(s.count), percent(s.winRate), price(s.best), price(s.worst), percent(s.maxDrawdown)],
    );
    save(header, rows, 'Report', `report-${view.from}-to-${view.to > view.from ? view.to : view.from}`);
  }

  function downloadDays() {
    if (!view?.list) return;
    const header = ['Date', 'Account', 'Strategy', 'Deployment ID', 'Type', 'Currency', 'P&L', 'Capital'];
    const rows = view.list
      .flatMap((d) => d.days.map(([date, pnl, capital]) => ({ date, d, pnl, capital })))
      .sort((a, b) => a.date.localeCompare(b.date) || a.d.account.localeCompare(b.d.account, undefined, { numeric: true }))
      .map(({ date, d, pnl, capital }) => [text(date), text(d.account), text(d.name), text(d.id), text(d.type), text(d.currency), price(pnl), price(capital)]);
    save(header, rows, 'Daily history', 'daily-pnl');
  }

  /* ---------- events */

  /** A click on a data-action of this tab; true when it was one. */
  function onAction(action, value) {
    if (action === 'rep-tab') ui.report.tab = value;
    else if (action === 'rep-step') picked[ui.report.tab] = value || null;
    else if (action === 'rep-import') return openImport() ?? true;
    else if (action === 'rep-analyse') {
      subject = value;
      ui.report.tab = 'strategy';
    } else if (action === 'rep-excel') return downloadTable() ?? true;
    else if (action === 'rep-days') return downloadDays() ?? true;
    else return false;
    persistUi();
    stamp += 1;
    render();
    return true;
  }

  function onChange(target) {
    if (target.id === 'repGroup') {
      ui.report.group = target.value;
      subject = null;
    } else if (target.id === 'repSubject') subject = target.value;
    else if (target.id === 'repAccount') {
      ui.report.account = target.value;
      ui.report.strategy = '';
      subject = null;
    } else if (target.id === 'repStrategy') {
      ui.report.strategy = target.value;
      subject = null;
    }
    else if (target.id === 'repFrom') range.from = target.value || null;
    else if (target.id === 'repTo') range.to = target.value || null;
    else return;
    persistUi();
    stamp += 1;
    render();
  }

  bindImport();
  return { load, html, draw, onAction, onChange, stamp: () => stamp };
}
