// Preloaded into every `npm test` process (node --import): the tests that need no browser must not be ABLE to
// touch one. `connect({attach:true, …})` with the arguments in the wrong places once fell through to a real launch,
// and a debug Chrome listening on this machine is the developer's own session. So:
//   • no process may be started except the ones the tests use (node, git, esbuild);
//   • no TCP connection may be opened — attaching to a Chrome is one;
//   • the git-ignored copse.profiles.mjs of this checkout is not seen.
// The L2 tests (npm run test:l2) need a real Chrome and run WITHOUT this file; that is the only way round it.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED = new Set([basename(process.execPath), 'node', 'git', 'esbuild']);
const refuse = (what) => { throw Object.assign(new Error(`no-chrome: a test tried to ${what}. npm test runs without a browser — use test/helpers/fake-chrome.mjs, or put the test in a *.l2.test.js file if it really needs Chrome.`), { code: 'ERR_NO_CHROME' }); };

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const real = childProcess[name];
  childProcess[name] = (file, ...rest) => (ALLOWED.has(basename(String(file))) ? real(file, ...rest) : refuse(`start ${file}`));
}
for (const name of ['exec', 'execSync']) childProcess[name] = (cmd) => refuse(`run a shell command (${cmd})`);
const connectSocket = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (o && typeof o === 'object' ? o.path : typeof o === 'string') return connectSocket.apply(this, args);   // a local pipe, not the network
  return refuse(`open a connection to ${o && typeof o === 'object' ? `${o.host || 'localhost'}:${o.port}` : o}`);
};
// This machine's own profiles must not decide whether the tests pass: one with a 30 s `detectWait` turned four of them red.
const ownProfiles = fileURLToPath(new URL('../copse.profiles.mjs', import.meta.url)), exists = fs.existsSync;
fs.existsSync = (p) => String(p) !== ownProfiles && exists(p);
syncBuiltinESMExports();

// node processes started by a test get the same treatment
const here = `--import=${import.meta.url}`;
if (!(process.env.NODE_OPTIONS || '').includes(here)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${here}`.trim();
globalThis[Symbol.for('copse.no-chrome')] = true;
