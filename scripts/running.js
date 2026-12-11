// Used by start-dashboard.bat: is the dashboard already running, and stop the old copy for a restart.
//
//   node scripts/running.js <port>          exit 0 = port free, 10 = a Tradetron dashboard runs there,
//                                           11 = another program holds the port
//   node scripts/running.js <port> --stop   stop the dashboard on that port (never another program),
//                                           then wait until the port is free. exit 0 = done (or nothing ran),
//                                           11 = another program holds the port, 1 = could not stop it
//
// It only ever stops a node process running server.js that holds this port.
import { execFileSync } from 'node:child_process';
import net from 'node:net';

const port = Number(process.argv[2]);
const stop = process.argv.includes('--stop');
const HOST = '127.0.0.1';

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: node scripts/running.js <port> [--stop]');
  process.exit(2);
}

function inUse() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** The dashboard's own /api/status (or /api/state from an older copy), or null if nothing like it answers. */
async function dashboardState() {
  for (const p of ['/api/status', '/api/state']) {
    try {
      const res = await fetch(`http://${HOST}:${port}${p}`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      const body = await res.json();
      if (body && Array.isArray(body.accounts)) return body;
    } catch {
      // try the next
    }
  }
  return null;
}

/** Process id listening on the port (Windows netstat; the state word is translated on some systems, so match the address). */
function listenerPid() {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$/i.exec(line);
      if (m && Number(m[2]) === port && Number(m[3]) > 0) return Number(m[3]);
    }
  } catch {}
  return null;
}

function processInfo(pid) {
  try {
    const script =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
      `if ($p) { $p.Name; $p.CreationDate.ToString('h:mm tt'); $p.CommandLine }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const [name, started, ...cmd] = out.split(/\r?\n/);
    return name ? { name: name.trim(), started: started.trim(), cmd: cmd.join(' ').trim() } : null;
  } catch {
    return null;
  }
}

async function waitUntilFree(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await inUse())) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

if (!(await inUse())) process.exit(0);

const state = await dashboardState();
const pid = listenerPid();
const info = pid ? processInfo(pid) : null;
const isNodeServer = !!info && /^node(\.exe)?$/i.test(info.name) && /server\.js/i.test(info.cmd);
const isDashboard = isNodeServer || (!!state && !info);

if (!isDashboard) {
  const who = info ? `${info.name} (process ${pid})` : pid ? `process ${pid}` : 'a program this script could not identify';
  console.log(`Port ${port} is used by another program: ${who}. It was left running.`);
  process.exit(11);
}

const what = `${state?.demo ? 'demo ' : ''}dashboard${pid ? ` (process ${pid}${info ? `, started ${info.started}` : ''})` : ''}`;
if (!stop) {
  console.log(`The ${what} is already running at http://${HOST}:${port}/`);
  process.exit(10);
}

if (!pid) {
  console.log(`A dashboard answers on port ${port}, but this script could not find its process. Close it yourself and try again.`);
  process.exit(1);
}
console.log(`Stopping the running ${what}...`);
try {
  process.kill(pid);
} catch (err) {
  console.log(`Windows did not let this script stop process ${pid} (${err.code || err.message}). Close it in Task Manager and try again.`);
  process.exit(1);
}
if (!(await waitUntilFree(15_000))) {
  console.log(`Port ${port} is still in use after stopping process ${pid}. Close it in Task Manager and try again.`);
  process.exit(1);
}
console.log('Stopped.');
process.exit(0);
