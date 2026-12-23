/**
 * Copies accounts.json (then, if you want, passwords.json) to the clipboard in the form Vercel's settings take,
 * and shows it so you can see what you are pasting.
 *
 *   node scripts/vercel-copy.js            accounts.json -> TT_ACCOUNTS_JSON, then offers passwords.json
 *   node scripts/vercel-copy.js passwords  passwords.json -> TT_PASSWORDS_JSON only
 *
 * The text is the file in base64, so quotes and line breaks cannot be damaged on the way (the dashboard reads
 * both the plain and the base64 form). It contains the API keys: it only goes to your clipboard and this window.
 */
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TARGETS = {
  accounts: { file: 'accounts.json', setting: 'TT_ACCOUNTS_JSON', describe: (j) => accountsSummary(j) },
  passwords: { file: 'passwords.json', setting: 'TT_PASSWORDS_JSON', describe: (j) => `${Object.keys(j.users || j).length} password(s)` },
};

function accountsSummary(j) {
  const list = (Array.isArray(j.accounts) ? j.accounts : []).filter((a) => a && a.enabled !== false);
  const users = [...new Set(list.map((a) => a.username).filter(Boolean))];
  return `${list.length} account(s), ${users.length} username(s)${j.noPasswords ? ', noPasswords is ON' : ''}`;
}

function toClipboard(text) {
  const r = spawnSync('clip', { input: text, windowsHide: true, shell: true });
  return r.status === 0;
}

async function copy(name) {
  const t = TARGETS[name];
  let raw;
  try {
    raw = await readFile(path.join(ROOT, t.file), 'utf8');
  } catch (err) {
    console.log(`\n  ${t.file} could not be read: ${err.message}`);
    return false;
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    console.log(`\n  ${t.file} is not valid JSON, so nothing was copied: ${err.message}`);
    return false;
  }
  const text = Buffer.from(raw, 'utf8').toString('base64');
  const copied = toClipboard(text);
  console.log(`\n  ${t.file}: ${t.describe(json)}`);
  console.log(`  ${copied ? 'Copied to the clipboard.' : 'Could not use the clipboard: select the text below and copy it.'} (${text.length} characters)`);
  console.log('\n  ---- paste this as the value of ' + t.setting + ' ----\n');
  console.log(text);
  console.log('\n  ---- end ----\n');
  if (name === 'accounts' && json.noPasswords) console.log('  Note: noPasswords is ON, so on the public website the username in the address is the only key to that page.\n');
  console.log('  On Vercel: project > Settings > Environment Variables > ' + t.setting + ' > replace the whole value > Save,');
  console.log('  then Deployments > the latest one > ... > Redeploy. Without the redeploy the website keeps the old list.');
  return true;
}

const arg = (process.argv[2] || '').toLowerCase();
if (arg === 'passwords') {
  await copy('passwords');
} else if (await copy('accounts')) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('\n  Also copy passwords.json (TT_PASSWORDS_JSON)? That replaces what is on the clipboard now. [y/N] ');
  rl.close();
  if (/^y/i.test(answer.trim())) await copy('passwords');
}
