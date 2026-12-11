import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanMessage, markChurn, NOTIFICATION_COLUMNS, NotificationStore, parseEngineMessage, parseImport, renderFile, toUtcIso } from '../src/notifications.js';
import { DemoMarket } from '../src/demo.js';
import { Dashboard } from '../src/dashboard.js';
import { loadConfig } from '../src/config.js';

// The shape tradetron.tech's own notifications request answers with (copied from the browser's Network tab).
const entry = (timestamp, source, kind, message, extra = {}) => ({
  timestamp,
  source,
  message,
  hint: null,
  formatted_date: '10 Dec',
  formatted_time: '02:30:11 PM',
  kind,
  churn: false,
  transition: null,
  attention: false,
  ...extra,
});
const websiteLog = {
  success: true,
  data: [
    entry('2026-12-10T14:30:12-05:00', 'Status Change', 'status', 'Status changed from Live-Tranching To Live-Entered', { churn: true, transition: { from: 'Live-Tranching', to: 'Live-Entered' } }),
    entry('2026-12-10T14:30:12-05:00', 'Status Change', 'status', 'Status changed from Live-Entered To Live-Tranching', { churn: true, transition: { from: 'Live-Entered', to: 'Live-Tranching' } }),
    entry('2026-12-10T14:30:11-05:00', 'LocalQueues-02', 'repair', 'Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100'),
    entry(
      '2026-12-10T14:30:11-05:00',
      'LocalQueues-02',
      'order',
      "S1 R1<br>VWAP ( Traded Instrument Name ( '1000000101', '1', 'Entry', 'instrument', 'SPX', '1', '1', '1' ) , 'LTP' ) : 22.2<br>Traded Instrument Name ( '1000000101', '1', 'Entry', 'instrument', 'SPX', '1', '1', '1' ) : OPTIDX_SPX_10DEC2026_CE_7000",
    ),
    entry('2026-12-10T14:12:40-05:00', 'LocalQueues-01', 'signal', 'Tranching - #1, taking position OPTIDX_SPX_10DEC2026_PE_7100, Qty -100.0'),
    entry('2026-12-10T14:05:02-05:00', 'LocalQueues-01', 'signal', 'Entry (S2 E) satisfied, taking position OPTIDX_SPX_10DEC2026_PE_7100, Qty 300'),
    entry('2026-12-10T13:48:05-05:00', 'LocalQueues-02', 'other', "S2 E<br>Get Runtime Number ( '1000000101', '1', 'go_call' ) : 1.0<br>Time ( 'XCBO' ) : 1348.0"),
    { timestamp: 'not a time', message: 'skipped' },
    'not an entry',
  ],
};

test('website log: status lines get the Developer API fields, engine lines are split into parts', () => {
  const { records, skipped } = parseImport(JSON.stringify(websiteLog));
  assert.equal(records.length, 7);
  assert.equal(skipped, 2);

  const status = records.filter((r) => r.kind === 'status');
  assert.equal(status.length, 2);
  for (const r of status) {
    assert.deepEqual([r.module, r.category, r.sub_category, r.source, r.origin], ['Status', 'Notification', 'Status Change', 'Status Change', 'website']);
    assert.equal(r.at, '2026-12-10T19:30:12.000Z');
  }

  const repair = records.find((r) => r.kind === 'repair');
  assert.deepEqual(
    { sub_category: repair.sub_category, condition: repair.condition, instrument: repair.instrument, qty: repair.qty, source: repair.source, at: repair.at },
    { sub_category: 'Repair Once', condition: 'S1 R1', instrument: 'OPTIDX_SPX_10DEC2026_CE_7000', qty: -100, source: 'LocalQueues-02', at: '2026-12-10T19:30:11.000Z' },
  );
  assert.equal(repair.message, 'Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100');

  const tranche = records.find((r) => r.sub_category === 'Tranching');
  assert.deepEqual([tranche.condition, tranche.instrument, tranche.qty], ['#1', 'OPTIDX_SPX_10DEC2026_PE_7100', -100]);
  const entryLine = records.find((r) => r.sub_category === 'Entry');
  assert.deepEqual([entryLine.condition, entryLine.qty], ['S2 E', 300]);

  const values = records.find((r) => r.kind === 'order');
  assert.equal(values.sub_category, 'Condition values');
  assert.equal(values.condition, 'S1 R1');
  assert.equal(values.instrument, 'OPTIDX_SPX_10DEC2026_CE_7000');
  assert.ok(values.message.startsWith('S1 R1\nVWAP'), 'the <br> breaks become new lines');
  assert.ok(!values.message.includes('<br>'));
});

test('website log: what is accepted and the messages for what is not', () => {
  assert.equal(parseImport(websiteLog.data.slice(0, 3)).records.length, 3, 'a bare list');
  assert.equal(parseImport(websiteLog).records.length, 7, 'already parsed');
  assert.throws(() => parseImport(''), /Nothing to import/);
  assert.throws(() => parseImport('{"success":true,"data":[{"timestamp"'), /isn't complete JSON/);
  assert.throws(() => parseImport('{"success":true}'), /No list of notifications/);
  // this dashboard's own JSON export imports too, keeping its extra columns
  const own = parseImport([{ at: '2026-12-10T19:30:11.000Z', deployment_id: 5, module: 'Engine', category: 'Repair', sub_category: 'Repair Once', message: 'x', kind: 'repair', qty: -100 }]);
  assert.deepEqual(own.records[0], { at: '2026-12-10T19:30:11.000Z', deployment_id: 5, module: 'Engine', category: 'Repair', sub_category: 'Repair Once', message: 'x', kind: 'repair', qty: -100 });
});

test('cleanMessage, parseEngineMessage and toUtcIso handle the odd cases', () => {
  assert.equal(cleanMessage('a<br>b<BR/>c &amp; d <b>e</b>'), 'a\nb\nc & d e');
  assert.deepEqual(parseEngineMessage('Exit (S1 Ex) satisfied, taking position OPTIDX_SPX_10DEC2026_PE_7100, Qty -200.0'), {
    sub_category: 'Exit',
    condition: 'S1 Ex',
    instrument: 'OPTIDX_SPX_10DEC2026_PE_7100',
    qty: -200,
  });
  assert.deepEqual(parseEngineMessage('Something else entirely'), {});
  assert.equal(toUtcIso({ at: '2026-12-10T14:30:11-05:00' }), '2026-12-10T19:30:11.000Z', 'a time with its own zone');
  assert.equal(toUtcIso({ at: '2026-12-10 19:30:11' }), '2026-12-10T19:30:11.000Z', "Tradetron's bare time is UTC");
});

test('churn: a status change undone within 2 seconds is flagged, a lasting one is not', () => {
  const s = (at, from, to, dep = 1) => ({ at, deployment_id: dep, from_status: from, to_status: to });
  const rows = [
    s('2026-12-10T19:30:12.000Z', 'Live-Entered', 'Live-Tranching'),
    s('2026-12-10T19:30:13.000Z', 'Live-Tranching', 'Live-Entered'),
    s('2026-12-10T19:40:00.000Z', 'Live-Entered', 'Live-Exiting'),
    s('2026-12-10T19:40:05.000Z', 'Live-Exiting', 'Live-Entered'),
    s('2026-12-10T19:30:12.000Z', 'Live-Tranching', 'Live-Entered', 2), // another strategy
    { at: '2026-12-10T19:30:12.000Z', deployment_id: 1, message: 'Entry' },
  ];
  markChurn(rows);
  assert.deepEqual(rows.map((r) => r.churn), [true, true, false, false, false, undefined]);
});

test('importing next to Developer API lines: status changes stored once, re-import adds nothing', async () => {
  const store = new NotificationStore('unused', { persist: false });
  const account = { id: 'acmeboost02', name: 'AcmeBoost02', market: 'US' };
  // what the Developer API sent for the same second
  await store.merge(account, [
    { deployment_id: 1000000101, at: '2026-12-10 19:30:12', module: 'Status', category: 'Notification', sub_category: 'Status Change', message: 'Status changed from Live-Tranching To Live-Entered' },
    { deployment_id: 1000000101, at: '2026-12-10 19:30:12', module: 'Status', category: 'Notification', sub_category: 'Status Change', message: 'Status changed from Live-Entered To Live-Tranching' },
  ]);
  const { records } = parseImport(websiteLog);
  const recs = records.map((r) => ({ account_id: account.id, account_name: account.name, deployment_id: 1000000101, deployment_name: 'V23', market: 'US', ...r }));
  assert.equal((await store.add(account.id, recs)).length, 5, 'only the engine lines are new');
  assert.equal((await store.add(account.id, recs)).length, 0);

  const all = await store.query({ accountIds: [account.id], order: 'asc' });
  assert.equal(all.total, 7);
  const status = all.rows.filter((r) => r.kind === 'status');
  assert.deepEqual(status.map((r) => [r.from_status, r.to_status, r.churn, r.origin]), [
    ['Live-Tranching', 'Live-Entered', true, 'api'],
    ['Live-Entered', 'Live-Tranching', true, 'api'],
  ]);
  assert.equal((await store.query({ accountIds: [account.id], kinds: new Set(['repair']) })).total, 1);
  assert.equal((await store.query({ accountIds: [account.id], churn: false })).total, 5);
  assert.equal((await store.query({ accountIds: [account.id], subCategories: new Set(['repair once']) })).rows[0].qty, -100);
});

test('CSV keeps the original columns first and adds the new ones after them', () => {
  const header = renderFile([], 'csv').trim().split(',');
  assert.deepEqual(header.slice(0, 11), ['at', 'at_local', 'account_id', 'account_name', 'deployment_id', 'deployment_name', 'market', 'module', 'category', 'sub_category', 'message']);
  assert.deepEqual(header.slice(11), ['kind', 'source', 'condition', 'instrument', 'qty', 'from_status', 'to_status', 'churn', 'origin']);
  assert.deepEqual(header, NOTIFICATION_COLUMNS);
});

test('dashboard import: tied to the chosen strategy, found by the filters, errors are clear', async () => {
  const market = new DemoMarket();
  const config = await loadConfig({ demo: true });
  config.accounts = market.accountList();
  const dash = new Dashboard(config, { clientFactory: (a) => market.clientFor(a), persist: false });
  const us = dash.workers.find((w) => w.account.market === 'US');
  await us.cycle();
  const dep = [...us.deployments.values()][0];

  const out = await dash.importNotifications({ deployment: dep.id, data: JSON.stringify(websiteLog) });
  assert.equal(out.received, 7);
  assert.equal(out.added, 7);
  assert.equal(out.skipped, 2);
  assert.equal(out.account_id, us.account.id);
  assert.equal(out.deployment_name, dep.name);
  assert.equal(out.market, 'US');
  assert.equal(out.added_by_type['Repair Once'], 1);
  assert.equal(out.first_at, '2026-12-10T18:48:05.000Z');

  const again = await dash.importNotifications({ deployment: dep.name, data: websiteLog });
  assert.deepEqual([again.added, again.already_saved], [0, 7]);

  const q = await dash.queryNotifications(new URLSearchParams({ deployment: dep.id, kind: 'repair,signal', since: '2026-12-10T00:00:00Z', until: '2026-12-11T00:00:00Z' }));
  assert.equal(q.total, 3);
  assert.ok(q.notifications.every((r) => r.origin === 'website' && r.deployment_name === dep.name && String(r.deployment_id) === dep.id));
  const csv = renderFile(q.notifications, 'csv');
  assert.match(csv, /Repair Once \(S1 R1\) satisfied.*,repair,LocalQueues-02,S1 R1,OPTIDX_SPX_10DEC2026_CE_7000,-100,,,,website\r\n/);

  await assert.rejects(dash.importNotifications({ data: websiteLog }), /Pick the strategy/);
  await assert.rejects(dash.importNotifications({ deployment: 'No such strategy', data: websiteLog }), /No deployment named/);
  const foreign = [{ ...websiteLog.data[2], deployment_id: 42 }];
  await assert.rejects(dash.importNotifications({ deployment: dep.id, data: foreign }), /belong to another strategy/);
});
