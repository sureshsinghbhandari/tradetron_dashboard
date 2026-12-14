import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';

/** loadConfig with a throw-away accounts file. */
async function withAccounts(accounts) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-config-'));
  const file = path.join(dir, 'accounts.json');
  await writeFile(file, JSON.stringify({ accounts }), 'utf8');
  const before = process.env.TT_CONFIG;
  process.env.TT_CONFIG = file;
  try {
    return await loadConfig();
  } finally {
    if (before == null) delete process.env.TT_CONFIG;
    else process.env.TT_CONFIG = before;
    await rm(dir, { recursive: true, force: true });
  }
}
const key = (n) => `ttk_${String(n).padStart(8, '0')}`;

test('accounts are listed by "accountOrder"; ones without it follow, as in the file', async () => {
  const cfg = await withAccounts([
    { name: 'C', apiKey: key(1) },
    { accountOrder: 2, apiKey: key(2), name: 'B' },
    { name: 'D', apiKey: key(3) },
    { accountOrder: 1, apiKey: key(4), name: 'A' },
    { name: 'E', apiKey: key(5), order: '2' }, // the older name "order" still works; a number in quotes is fine; ties keep the file order
  ]);
  assert.deepEqual(cfg.accounts.map((a) => a.name), ['A', 'B', 'E', 'C', 'D']);
  assert.deepEqual(cfg.accounts.map((a) => a.order), [1, 2, 2, null, null]);
  assert.deepEqual(cfg.configWarnings, []);
});

test('an order that is not a number is reported and the account goes last', async () => {
  const cfg = await withAccounts([
    { name: 'Odd', apiKey: key(1), accountOrder: 'first' },
    { name: 'One', apiKey: key(2), accountOrder: 1 },
  ]);
  assert.deepEqual(cfg.accounts.map((a) => a.name), ['One', 'Odd']);
  assert.match(cfg.configWarnings.join('\n'), /"Odd": accountOrder "first" is not a number/);
});

test('"accountOrder" stays the first key when a formatter sorts them', () => {
  assert.equal(['name', 'id', 'apiKey', 'apiKeyEnv', 'enabled', 'market', 'accountOrder'].sort()[0], 'accountOrder');
  assert.equal(['name', 'id', 'apiKey', 'accountOrder'].sort(new Intl.Collator('en').compare)[0], 'accountOrder');
});

test('a fixed "id" survives renaming; without one the id comes from the name', async () => {
  const before = await withAccounts([{ name: 'AcmeCC5', apiKey: key(1), id: 'acmecc5' }, { name: 'Other', apiKey: key(2) }]);
  const after = await withAccounts([{ name: '2. Acme-CC-Five', apiKey: key(1), id: 'acmecc5' }, { name: '1. Other', apiKey: key(2) }]);
  assert.equal(before.accounts[0].id, 'acmecc5');
  assert.equal(after.accounts[0].id, 'acmecc5', 'same id after the rename, so its saved data stays with it');
  assert.equal(before.accounts[1].id, 'other');
  assert.equal(after.accounts[1].id, '1-other', 'no fixed id: renaming changes it');
});

test('a bad or repeated "id" is reported and replaced by one from the name; name ids never take a fixed one', async () => {
  const cfg = await withAccounts([
    { name: 'acmecc5', apiKey: key(1) }, // its name-based id would be "acmecc5" ...
    { name: 'Five', apiKey: key(2), id: 'AcmeCC5' }, // ... but this account fixed that id (case doesn't matter)
    { name: 'Six', apiKey: key(3), id: 'acmecc5' },
    { name: 'Seven', apiKey: key(4), id: '../seven' },
  ]);
  assert.deepEqual(cfg.accounts.map((a) => a.id), ['acmecc5-2', 'acmecc5', 'six', 'seven']);
  const warnings = cfg.configWarnings.join('\n');
  assert.match(warnings, /"Six": id "acmecc5" is used by another account too/);
  assert.match(warnings, /"Seven": id "\.\.\/seven" can only use letters, digits, - and _/);
});

test('idlePauseMinutes: 30 unless set, 0 to never pause, and a mistake is reported', async () => {
  const load = async (value) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ttdash-config-'));
    const before = process.env.TT_CONFIG;
    process.env.TT_CONFIG = path.join(dir, 'accounts.json');
    await writeFile(process.env.TT_CONFIG, JSON.stringify({ accounts: [{ name: 'A', apiKey: key(1) }], idlePauseMinutes: value }), 'utf8');
    try {
      const cfg = await loadConfig();
      return [cfg.idlePauseMinutes, cfg.configWarnings.length];
    } finally {
      if (before == null) delete process.env.TT_CONFIG;
      else process.env.TT_CONFIG = before;
      await rm(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(await load(undefined), [30, 0]);
  assert.deepEqual(await load(90), [90, 0]);
  assert.deepEqual(await load('45'), [45, 0]);
  assert.deepEqual(await load(0), [0, 0]);
  assert.deepEqual(await load('half an hour'), [30, 1]);
  assert.deepEqual(await load(-5), [30, 1]);
});
