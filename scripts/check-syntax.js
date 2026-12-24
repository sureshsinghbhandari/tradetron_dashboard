/** Checks that every script of the dashboard parses (node --check). Used by "Build and restart". */
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['server.js', 'public/app.js']
  .concat(['src', 'api', 'scripts'].flatMap((dir) => readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`)));

let bad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
  if (r.status !== 0) {
    bad += 1;
    console.log(`${f}:\n${r.stderr}`);
  }
}
console.log(bad ? `${bad} of ${files.length} scripts have a syntax error.` : `${files.length} scripts parse.`);
process.exit(bad ? 1 : 0);
