/**
 * Set (or change) the dashboard password of one person: the usernames are the "username" values in
 * accounts.json. The password is typed here and never shown; passwords.json keeps only a scrypt hash.
 * It takes effect at once, also while the dashboard runs, and signs that person out everywhere.
 *
 *   node scripts/set-password.js            (asks which username)
 *   node scripts/set-password.js alex
 */
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig, normalizeUsername, ROOT } from '../src/config.js';
import { Auth, MIN_PASSWORD } from '../src/auth.js';

const config = await loadConfig();
if (config.setupError) {
  console.log(`Setup needed first: ${config.setupError}`);
  process.exit(1);
}
const users = config.users || [];
if (!users.length) {
  console.log('No account in accounts.json has a "username" yet, so sign-in is off and no password is needed.');
  console.log('Add "username": "<name>" to each account (for example "username": "alex"), then run this again.');
  process.exit(1);
}

const auth = new Auth({
  users,
  passwordsFile: path.join(path.dirname(config.configFile || path.join(ROOT, 'accounts.json')), 'passwords.json'),
  sessionsFile: path.join(config.dataDir || path.join(ROOT, 'data'), 'sessions.json'),
});
await auth.load();

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

/** Reads a line without showing what is typed. */
function askHidden(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    const realWrite = rl._writeToOutput;
    rl._writeToOutput = (s) => {
      // let the Enter through, hide everything else
      if (s.includes('\n') || s.includes('\r')) realWrite.call(rl, '\n');
    };
    rl.question('', (answer) => {
      rl._writeToOutput = realWrite;
      resolve(answer);
    });
  });
}

console.log('');
console.log('Set a dashboard password');
console.log('');
for (const [i, u] of users.entries()) {
  const n = config.accounts.filter((a) => a.usernames.includes(u)).length;
  console.log(`  ${i + 1}  ${u.padEnd(16)} ${n} account${n === 1 ? '' : 's'}${auth.hasPassword(u) ? ', has a password' : ', no password yet'}`);
}
console.log('');

let username = normalizeUsername(process.argv[2]);
if (process.argv[2] && !users.includes(username)) {
  console.log(`"${process.argv[2]}" is not a username in accounts.json.`);
  username = null;
}
while (!username) {
  const a = (await ask(users.length === 1 ? `Username [${users[0]}]: ` : `Number or username (1-${users.length}): `)).trim();
  const pick = a === '' && users.length === 1 ? users[0] : /^\d+$/.test(a) ? users[Number(a) - 1] : normalizeUsername(a);
  if (pick && users.includes(pick)) username = pick;
  else console.log('Not one of the names above.');
}

for (;;) {
  const p1 = await askHidden(`New password for ${username} (at least ${MIN_PASSWORD} characters, not shown): `);
  if (p1.length < MIN_PASSWORD) {
    console.log(`Too short: use at least ${MIN_PASSWORD} characters.`);
    continue;
  }
  const p2 = await askHidden('Type it again: ');
  if (p1 !== p2) {
    console.log('The two did not match. Try again.');
    continue;
  }
  await auth.setPassword(username, p1);
  break;
}
rl.close();
console.log('');
console.log(`Saved. ${username} signs in at http://localhost:${config.port}/u/${username}/`);
console.log('It works right away, also if the dashboard is running. Any earlier sign-in of this person has ended.');
