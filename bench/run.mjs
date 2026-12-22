#!/usr/bin/env node
// Benchmark — where copse2's own time goes. Needs no browser (see test/helpers/fake-chrome.mjs) and no network.
//
//   npm run build && node bench/run.mjs                      # this checkout
//   node bench/run.mjs --root /path/to/other/copse           # another checkout, same script (before/after)
//   node bench/run.mjs --json out.json                       # also save the raw numbers
//   node bench/run.mjs --only tree                           # sections: process | session | tree | bundle
//   node bench/compare.mjs before.json after.json            # markdown table with the ratios
//
// Every number is a median. `session` numbers use a fake 1ms CDP round trip, so read them as "copse2's waits
// and call count", not as what a real game takes: Chrome's and the game's own load time are not in them.
import { writeFileSync, readFileSync, statSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import vm from 'node:vm';
import os from 'node:os';
import { installFakeCC } from '../test/helpers/fake-cc.mjs';
import { makeFakeChrome, usePuppeteerFake } from '../test/helpers/fake-chrome.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const ROOT = resolve(arg('--root', join(HERE, '..')));
const ONLY = arg('--only');
const mod = (p) => import(pathToFileURL(join(ROOT, p)).href);
const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const results = [];
const put = (section, name, value, unit, extra = {}) => { results.push({ section, name, value, unit, ...extra }); console.log(`${section.padEnd(8)} ${name.padEnd(64)} ${value >= 100 ? value.toFixed(0) : value.toFixed(3)} ${unit}${extra.calls != null ? `  (${extra.calls} CDP calls)` : ''}`); };

/** Median time of a SYNC fn: repeat until ~300ms or 60 runs; a slow one runs at least 3 times (1 if > 20s). */
function timeSync(fn) {
  const xs = []; const t0 = performance.now();
  do { const t = performance.now(); fn(); xs.push(performance.now() - t); if (xs[0] > 20000) break; } while (xs.length < 3 || (performance.now() - t0 < 300 && xs.length < 60));
  return median(xs);
}
async function timeAsync(fn, runs = 7) { const xs = []; for (let i = 0; i < runs; i++) { const t = performance.now(); await fn(); xs.push(performance.now() - t); } return median(xs); }

// ---- process: cold starts, and a one-shot CLI command from spawn to exit ---------------------------------
const run = (args, { env = {}, stdin, until } = {}) => new Promise((res, rej) => {
  const t = performance.now();
  const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, cwd: HERE, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '', first = null;
  p.stdout.on('data', (d) => { out += d; if (until && first == null && until(out)) { first = performance.now() - t; p.stdin.end(); } });
  p.stderr.on('data', (d) => { err += d; });
  if (stdin) p.stdin.write(stdin); if (!until) p.stdin.end();
  p.on('exit', (code) => (code === 0 ? res({ ms: performance.now() - t, first, out }) : rej(new Error(`${args.join(' ')} → exit ${code}\n${err}`))));
});
async function processSection() {
  const cli = join(ROOT, 'src/cli.js');
  const med = async (f, n = 9) => { const xs = []; for (let i = 0; i < n; i++) xs.push(await f()); return median(xs); };
  put('process', 'node -e 0 (floor)', await med(async () => (await run(['-e', '0'])).ms), 'ms');
  put('process', 'cli --help', await med(async () => (await run([cli, '--help'])).ms), 'ms');
  const init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n';
  put('process', 'mcp: spawn → tools/list answered', await med(async () => (await run([cli, 'mcp'], { stdin: init, until: (o) => o.includes('"id":2') })).first), 'ms');
  put('process', 'import puppeteer-core', await med(async () => (await run(['-e', `const t=performance.now();import(${JSON.stringify(import.meta.resolve('puppeteer-core'))}).then(()=>console.log(performance.now()-t))`])).out * 1), 'ms');
  const pre = ['--import', pathToFileURL(join(HERE, '../test/helpers/preload-fake-chrome.mjs')).href, cli];
  const env = { COPSE_FAKE: JSON.stringify({ scene: { nodes: 300 } }) };
  put('process', 'cli eval --attach, spawn → exit', await med(async () => (await run([...pre, 'eval', '1+1', '--attach', '--browser-url', 'http://fake'], { env })).ms, 3), 'ms');
  put('process', 'cli eval <url> (launch), spawn → exit', await med(async () => (await run([...pre, 'eval', 'http://game.test/', '1+1'], { env })).ms, 3), 'ms');
}

// ---- session: the driver against the fake Chrome ---------------------------------------------------------
const PROFILE = { kind: 'bench', helpers: { state: '() => "idle"' }, enter: { done: 'true', steps: [] } };
async function sessionSection() {
  const { connect } = await mod('src/drivers/puppeteer.js');
  const { runScript } = await mod('src/script.js');
  const P = (await import(pathToFileURL(join(ROOT, 'node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js')).href)).default;
  const open = async (cfg, opts = {}) => { const chrome = makeFakeChrome(cfg); await usePuppeteerFake(chrome, P); return { chrome, cp: await connect('http://game.test/', opts) }; };
  const bench = async (name, cfg, opts, runs) => { let calls; const ms = await timeAsync(async () => { const { chrome } = await open(cfg, opts); calls = chrome.stats.calls; }, runs); put('session', name, ms, 'ms', { calls }); };
  const scene = { nodes: 300 };
  const attach = { attach: true, browserURL: 'http://fake', match: 'game' };
  await bench('connect (launch), game already up, no profile', { scene }, {});
  await bench('connect (attach), game already up, no profile', { scene }, attach);
  await bench('connect (attach), profile + enter done at once', { scene }, { ...attach, profiles: [PROFILE] });
  await bench('connect (attach), one enter step to fire', { scene }, { ...attach, profiles: [{ kind: 'gate', enter: { done: 'window.ok', steps: [{ name: 'tap', when: 'true', do: 'window.ok = 1' }], interval: 100 } }] });
  await bench('connect (attach), enter:false', { scene }, { ...attach, enter: false });
  await bench('connect (attach), game loop at 10 fps', { scene, fps: 10 }, attach);
  await bench('connect (attach), FROZEN game loop', { scene, fps: 0 }, attach, 3);
  await bench('connect (launch), engine up after 60ms, scene after 90ms', { scene, engineMs: 60, sceneMs: 90 }, { enter: false });
  await bench('connect (launch), engine up after 1010ms, scene after 1300ms', { scene, engineMs: 1010, sceneMs: 1300 }, { enter: false }, 5);
  await bench('connect, profile framework detected 40ms after inject', { scene, onDocument: (w) => { setTimeout(() => { w.FW = 1; }, 40).unref(); } }, { ...attach, profiles: [{ ...PROFILE, detect: 'typeof FW !== "undefined"' }] });
  const per = async (name, cfg, opts, fn, runs = 15) => { const { chrome, cp } = await open(cfg, { enter: false, ...opts }); await fn(cp); chrome.reset(); const ms = await timeAsync(() => fn(cp), runs); put('session', name, ms, 'ms', { calls: +(chrome.stats.calls / runs).toFixed(1), bytesIn: Math.round(chrome.stats.bytesIn / runs) }); };
  await per('eval("1+1")', { scene }, attach, (cp) => cp.eval('1+1'));
  await per('eval("1+1", frame:"top")', { scene }, attach, (cp) => cp.eval('1+1', { frame: 'top' }));
  await per('web mode eval("1+1")', { engineMs: null }, { ...attach, engine: 'none' }, (cp) => cp.eval('1+1'));
  await per('input_click', { scene }, attach, (cp) => cp.inputClick({ at: [5, 5] }), 3);
  { const { chrome, cp } = await open({ scene }, { ...attach, enter: false }); const front = chrome.page.bringToFront; chrome.page.bringToFront = async () => { await front(); chrome.cfg.hidden = false; };
    put('session', 'input_click on a background tab', await timeAsync(() => { chrome.cfg.hidden = true; return cp.inputClick({ at: [5, 5] }); }, 3), 'ms'); }
  await per('press (settle + changed diff), 300 nodes', { scene }, attach, (cp) => cp.press('Canvas/Btn0'), 3);
  await per('run_script: 50 eval steps with expect', { scene }, attach, (cp) => runScript(cp, { steps: Array.from({ length: 50 }, (_, i) => ({ op: 'eval', expr: `${i}+1`, expect: { value: i + 1 } })) }), 5);
  for (const nodes of [300, 3000]) await per(`reload, ${nodes} nodes`, { scene: { nodes } }, { ...attach, enter: undefined }, (cp) => cp.reload(), 3);
  await per('reload, 10000 nodes', { scene: { nodes: 10000 } }, { ...attach, enter: undefined }, (cp) => cp.reload(), 1);
}

// ---- tree: the in-page walks, run directly (no CDP) ------------------------------------------------------
async function treeSection() {
  const { install } = await mod('src/cocos/runtime.js');
  const SIZES = [300, 3000, 10000];
  const cases = {
    'find(path) — deepest node': (api, f) => { const p = f.deepRef; return () => api.ctx.find(p); },
    'walk(all)': (api) => () => { let n = 0; api.ctx.walk(() => { n++; }); return n; },
    'snapshot()': (api) => () => api.snapshot(),
    'snapshot({relevant, includeInactive})': (api) => () => api.snapshot({ relevant: true, includeInactive: true }),
    'reachable(one button)': (api, f) => () => api.reachable(f.btnRef),
    'interactive() — every button + reachability': (api) => () => api.interactive(),
    'until([reachable:<name>])': (api, f) => () => api.until([{ id: 'reachable', mods: [], arg: f.btnName, key: 'k' }]),
    'loadMetrics()': (api) => () => api.loadMetrics(),
    'record.drain() — idle tree': (api) => { api.record.start(); api.record.drain(); return () => api.record.drain(); },
    'anchors()': (api) => () => api.anchors(),
  };
  const setup = (o) => {
    const t = {}; const f = installFakeCC(t, o); const api = install(t.cc, t);
    const all = api.snapshot(); const btns = all.filter((d) => d.button);
    f.deepRef = all.reduce((a, d) => (d.ref.split('/').length > a.split('/').length ? d.ref : a), 'Canvas');
    const b = (btns.length ? btns[Math.floor(btns.length / 2)] : all[0]); f.btnRef = b.ref; f.btnName = b.ref.split('/').pop();
    return { api, f, buttons: btns.length };
  };
  for (const nodes of SIZES) {
    for (const [name, mk] of Object.entries(cases)) {
      const { api, f, buttons } = setup({ nodes });
      put('tree', `${name} · ${nodes} nodes`, timeSync(mk(api, f)), 'ms', { buttons });
    }
  }
  for (const wide of [1000, 5000]) { const { api } = setup({ wide }); put('tree', `snapshot() · one list of ${wide} same-name siblings`, timeSync(() => api.snapshot()), 'ms'); }
  const { api } = setup({ nodes: 3000 }); put('tree', 'visualManifest(Canvas) · 3000 nodes', timeSync(() => api.visualManifest('Canvas')), 'ms');
}

// ---- bundle ----------------------------------------------------------------------------------------------
function bundleSection() {
  for (const f of ['copse.inject.cocos.js', 'copse.inject.cocos.probe.js', 'copse.inject.pixi.js']) {
    const p = join(ROOT, 'dist', f); if (!existsSync(p)) { console.log(`bundle   ${f} — not built, run npm run build`); continue; }
    const src = readFileSync(p, 'utf8');
    put('bundle', `${f} size`, statSync(p).size, 'bytes'); put('bundle', `${f} gzipped`, gzipSync(src).length, 'bytes');
    const ctx = () => { const g = { setInterval: () => 0, clearInterval() {}, console }; g.window = g; g.frames = []; return vm.createContext(g); };
    const xs = []; for (let i = 0; i < 40; i++) { const c = ctx(); const t = performance.now(); vm.runInContext(`${src}\n//${i}`, c); xs.push(performance.now() - t); }
    put('bundle', `${f} parse + run`, median(xs), 'ms');
  }
}

const sections = { process: processSection, session: sessionSection, tree: treeSection, bundle: bundleSection };
console.log(`# ${ROOT}\n# node ${process.version} · ${os.cpus()[0].model} · ${process.platform}`);
for (const [k, f] of Object.entries(sections)) if (!ONLY || ONLY.split(',').includes(k)) await f();
if (arg('--json')) writeFileSync(arg('--json'), JSON.stringify({ node: process.version, cpu: os.cpus()[0].model, platform: process.platform, results }, null, 1) + '\n');
process.exit(0);
