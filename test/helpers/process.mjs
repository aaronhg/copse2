// Run the real `copse2` command as a process of its own, with a fake Chrome behind it: exit codes, stdout and the
// clean-up at the end are promises too, and no test of a function sees them.
//   parent side:  copse2(args, fake)  → {code, out, err, ms}
//   child side:   this file is preloaded (node --import); puppeteer then opens test/helpers/fake-chrome.mjs
// What the fake browser saw is on stderr, a line each: `FAKE launch`, `FAKE connect`, `FAKE closed`, `FAKE tab closed`, `FAKE cdp <call>`, `FAKE console <error>`.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = import.meta.url, ROOT = new URL('../../', HERE);
const env = process.env.COPSE_FAKE_CHROME;

if (env) {   // the child
  const { bundle, launchMs = 0, chatter, emptyScene, haltMs, navAt, ...cfg } = JSON.parse(env);
  const { makeFakeChrome, usePuppeteerFake } = await import('./fake-chrome.mjs');
  const puppeteer = (await import('puppeteer-core')).default;
  const say = (s) => fs.writeSync(2, `FAKE ${s}\n`);
  // dist/ is not in git: hand out the bundle the parent built from src
  const read = fs.readFileSync, dist = fileURLToPath(new URL('dist/', ROOT));
  fs.readFileSync = /** @type {any} */ ((p, ...a) => read((p instanceof URL ? fileURLToPath(p) : String(p)).startsWith(dist) ? bundle : p, ...a));
  syncBuiltinESMExports();
  const chrome = makeFakeChrome({ scene: { nodes: 60 }, ...cfg });
  chrome.browser.close = async () => { for (const c of chrome.stats.log) if (/^(Emulation|mouse\.down|key\.)/.test(c)) say(`cdp ${c}`); say('closed'); };
  chrome.page.on('console', (m) => say(`console ${m.text()}`));
  if (emptyScene) {   // empty from the moment doctor asks: a scene that is empty from the start is waited for, 25 s long
    const look = chrome.frame.evaluate;
    chrome.frame.evaluate = (fn, ...a) => { if (JSON.stringify(a).includes('NO-SCENE')) chrome.win.cc.director.getScene().children.length = 0; return look(fn, ...a); };
  }
  await usePuppeteerFake(chrome, puppeteer);
  const attach = puppeteer.connect;
  puppeteer.connect = /** @type {any} */ (async (o) => {
    say('connect'); chrome.page.close = async () => say('tab closed');
    // haltMs: the tab does not answer that long; navAt: it reloads itself that soon after
    if (haltMs) { chrome.cfg.halted = true; setTimeout(() => { chrome.cfg.halted = false; }, haltMs); }
    if (navAt) setTimeout(() => chrome.navigate(), navAt);
    return attach(o);
  });
  const launch = puppeteer.launch;
  puppeteer.launch = /** @type {any} */ (async () => { say('launch'); if (chatter) console.log(chatter); await new Promise((r) => setTimeout(r, launchMs)); return launch(); });
}

let bundle, folder;
const temp = (name) => { if (!folder) { folder = fs.mkdtempSync(join(tmpdir(), 'copse-proc-')); process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true })); } return fs.mkdtempSync(join(folder, name)); };
/** @returns {string} the Cocos bundle, built from src once per test file */
export function builtBundle() {
  if (!bundle) {
    bundle = join(temp('dist-'), 'inject.js');
    esbuild.buildSync({ entryPoints: [fileURLToPath(new URL('src/cocos/inject.js', ROOT))], bundle: true, minify: true, format: 'iife', outfile: bundle, logLevel: 'silent' });
  }
  return bundle;
}
const esbuild = env ? null : await import('esbuild');

/** Start it; the caller talks to stdin and awaits `done`. @param {string[]} args @param {any} [fake] */
export function start(args, fake = {}) {
  const t0 = performance.now();
  const p = spawn(process.execPath, ['--import', HERE, fileURLToPath(new URL('src/cli.js', ROOT)), ...args], { cwd: temp('cwd-'), env: { ...process.env, COPSE_FAKE_CHROME: JSON.stringify({ bundle: builtBundle(), ...fake }) } });
  const r = { out: '', err: '' };
  p.stdout.on('data', (d) => { r.out += d; }); p.stderr.on('data', (d) => { r.err += d; });
  const limit = setTimeout(() => p.kill('SIGKILL'), 20000); limit.unref();
  return { p, r, done: new Promise((res) => p.on('close', (code) => { clearTimeout(limit); res({ ...r, code, ms: performance.now() - t0 }); })) };
}
/** Run it to the end. @returns {Promise<{code:number, out:string, err:string, ms:number}>} */
export const copse2 = (args, fake) => { const s = start(args, fake); s.p.stdin.end(); return s.done; };
