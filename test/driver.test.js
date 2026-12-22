// The puppeteer driver over a FAKE Chrome (test/helpers/fake-chrome.mjs): the real driver and the real page
// functions, no browser. test/driver-reconnect.l2.test.js stays the authority on what a real Chrome does;
// this pins the parts that don't depend on Chrome — results, error classes, waits — so they gate `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';

// the bundle, built from src so these tests need no dist/ (CI runs them before any build)
const bundlePath = join(mkdtempSync(join(tmpdir(), 'copse-drv-')), 'inject.js');
buildSync({ entryPoints: [new URL('../src/cocos/inject.js', import.meta.url).pathname], bundle: true, minify: true, format: 'iife', outfile: bundlePath, logLevel: 'silent' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };
const ATTACH = { attach: true, browserURL: 'http://fake.invalid', match: 'game' };
async function open(cfg = {}, opts = {}) {
  const chrome = makeFakeChrome({ scene: { nodes: 60 }, ...cfg });
  const restore = await usePuppeteerFake(chrome);
  try { return { chrome, cp: await connect('http://game.test/', { bundlePath, ...opts }) }; } finally { restore(); }
}

test('driver: connect → installed, awake, the card in place; eval returns values, errors and awaited results', async () => {
  const { cp } = await open();
  assert.equal(cp.installed, true); assert.equal(cp.engine, 'cocos');
  assert.deepEqual(cp.lastWake, { hidden: false, advancing: true });
  assert.deepEqual(cp.lastEnter, { status: 'no-enter' });
  assert.deepEqual(await cp.eval('find("Canvas").name'), { ok: true, value: 'Canvas' });
  assert.deepEqual(await cp.eval('await sleep(5); return 7'), { ok: true, value: 7 });
  assert.equal((await cp.eval('nope.x')).ok, false);
  const r = await cp.eval('console.error("boom"), 1');
  assert.equal(r.value, 1); assert.deepEqual(r.errors, [{ level: 'error', text: 'boom' }], 'an error logged during the eval rides on its result');
});

test('driver: wake reports a frozen loop as advancing:false, a slow one as true, and no frame counter as null', async () => {
  const frozen = await open({ fps: 0, hidden: true });
  assert.equal(frozen.cp.lastWake.advancing, false); assert.equal(frozen.cp.lastWake.hidden, true);
  assert.equal((await open({ fps: 4 })).cp.lastWake.advancing, true, 'one frame inside the window is enough');
  const none = await open({ onDocument: (w) => { delete w.cc.director.getTotalFrames; } });
  assert.equal(none.cp.lastWake.advancing, null, "can't tell is not 'frozen'");
});

test('driver: connect waits for an engine and a scene that come up late', async () => {
  const { cp } = await open({ engineMs: 60, sceneMs: 140 }, { enter: false });
  assert.equal(cp.installed, true);
  assert.equal((await cp.eval('!!cc.director.getScene()')).value, true, 'never handed back with a null scene');
});

test('driver: a page with no engine fails as recoverable no-engine', async () => {
  await assert.rejects(() => open({ engineMs: null }, { bootTries: 0.3 }), (e) => { assert.equal(e.code, 'no-engine'); assert.equal(e.recoverable, true); return true; });
});

test('driver: a navigation under an op in flight is `interrupted`; the next call re-injects and works', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  const inflight = cp.eval('await sleep(5000)').catch((e) => e);
  await sleep(20); await chrome.navigate();
  const e = await inflight;
  assert.equal(e.code, 'interrupted'); assert.equal(e.recoverable, true);
  assert.ok((await cp.snapshot()).length > 0);
  assert.ok(cp.reinjects >= 1, 'and the re-inject is counted — it wiped any caller hooks');
});

test('driver: calls made while a re-boot is still finding the engine wait for it — none is told "not installed"', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  chrome.cfg.engineMs = 80; chrome.cfg.sceneMs = 160; await chrome.navigate();
  const a = cp.snapshot(); await sleep(100); const b = cp.snapshot(); await sleep(20); const c = cp.interactive();
  for (const r of await Promise.all([a, b, c])) assert.ok(r.length > 0);
  assert.equal(cp.reinjects, 1, 'one re-boot, shared');
});

test('driver: a renderer that halts after connect fails loud as op-timeout, not recoverable', async () => {
  const { chrome, cp } = await open({}, { enter: false, opTimeout: 80 });
  chrome.cfg.halted = true;
  await assert.rejects(() => cp.eval('1'), (e) => { assert.equal(e.code, 'op-timeout'); assert.equal(e.recoverable, false); return true; });
  chrome.cfg.halted = false;
});

test('driver: attach to a halted tab returns paused; to one still booting returns stalled, and calls say init-pending', async () => {
  const chrome = makeFakeChrome(); chrome.cfg.halted = true;
  const restore = await usePuppeteerFake(chrome);
  const cp = await connect('', { ...ATTACH, match: undefined, bundlePath, pauseProbeMs: 40 }); restore();
  assert.equal(cp.paused, true); assert.equal(cp.stalled, false);
  chrome.cfg.halted = false; await cp.ready;
  const slow = await open({ engineMs: 400 }, { ...ATTACH, injectStallMs: 40, readyTimeout: 40 });
  assert.equal(slow.cp.stalled, true); assert.equal(slow.cp.paused, false);
  await assert.rejects(() => slow.cp.eval('1'), (e) => { assert.equal(e.code, 'init-pending'); assert.equal(e.recoverable, true); return true; });
  await slow.cp.ready; assert.deepEqual(await slow.cp.eval('2'), { ok: true, value: 2 });
});

test('driver: reload re-injects and its summary counts match a snapshot', async () => {
  const { cp } = await open({ scene: { nodes: 200 } });
  const r = await cp.reload();
  assert.equal(r.ok, true); assert.equal(r.reloaded, true); assert.equal(r.url, 'http://game.test/');
  assert.equal(r.relevantNodes, (await cp.snapshot({ relevant: true })).length);
  assert.equal(r.buttons, (await cp.interactive()).length);
  assert.ok(r.buttons > 0 && r.relevantNodes > r.buttons);
  assert.equal(r.enter.status, 'no-enter');
  assert.equal((await cp.reload({ enter: false })).enter.status, 'skipped');
});

const TOP = { kind: 'fw', detect: 'typeof FW !== "undefined"', helpers: { hi: '() => "hi"' }, top: { helpers: { title: '() => document.title' } } };
test('driver: eval frame:"top" has the DOM builtins, then the profile top helpers once it detects, and again after a navigation', async () => {
  const { chrome, cp } = await open({}, { enter: false, profiles: [TOP] });
  const top = (x) => cp.eval(x, { frame: 'top' });
  assert.equal((await top('typeof $ + typeof title')).value, 'functionundefined', 'not detected yet: builtins only');
  chrome.win.FW = 1;
  assert.equal((await cp.eval('hi()')).value, 'hi', 'a late framework is picked up by the next eval');
  assert.deepEqual(await top('title()'), { ok: true, value: 'game' });
  assert.deepEqual(await top('title()'), { ok: true, value: 'game' });
  await cp.reload({ enter: false });
  assert.equal((await top('typeof $ + typeof title')).value, 'functionundefined', 'a fresh page has no framework yet');
  chrome.win.FW = 1; await cp.eval('1');
  assert.deepEqual(await top('title()'), { ok: true, value: 'game' }, 're-installed after the reload wiped it');
  const card = await cp.help(); assert.equal(card.profile, 'fw'); assert.equal(card.top.helpers[0].name, 'title');
  await assert.rejects(() => cp.eval('1', { frame: 'nowhere' }), (e) => e.code === 'no-frame');
});

test('driver: web mode evals in the top page with the DOM builtins, before and after a reload', async () => {
  const { cp } = await open({ engineMs: null }, { engine: 'none' });
  assert.equal(cp.mode, 'web');
  assert.deepEqual(await cp.eval('typeof $ + document.title'), { ok: true, value: 'functiongame' });
  assert.deepEqual(await cp.reload(), { ok: true, reloaded: true, url: 'http://game.test/', mode: 'web' });
  assert.deepEqual(await cp.eval('typeof until'), { ok: true, value: 'function' });
});

test('driver: enter fires the first matching step, on the recipe interval, until done', async () => {
  const gate = { kind: 'g', enter: { done: 'window.taps >= 2', steps: [{ name: 'tap', when: 'true', do: 'window.taps = (window.taps || 0) + 1' }], interval: 60 } };
  const { cp } = await open({}, { profiles: [gate] });
  assert.equal(cp.lastEnter.status, 'done'); assert.deepEqual(cp.lastEnter.fired, ['tap']);
  assert.equal((await cp.eval('window.taps')).value, 2, 'a step fires once per interval, never faster');
  assert.ok(cp.lastEnter.took >= 120, `two intervals must have passed, took ${cp.lastEnter.took}ms`);
});

test('driver: an error logged a moment after a real input still lands on its result', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  setTimeout(() => chrome.emit('console', { type: () => 'error', text: () => 'late' }), 250);
  const r = await cp.inputClick({ at: [5, 5] });
  assert.equal(r.ok, true); assert.deepEqual(r.errors, [{ level: 'error', text: 'late' }]);
});

test('driver: press attaches `changed`, the diff of what it did', async () => {
  const { cp } = await open({}, { enter: false });
  const ref = (await cp.interactive())[0].ref;
  await cp.eval(`(() => { const n = find(${JSON.stringify(ref)}); const c = find('Canvas'); n.emit = () => { const l = new cc.Node('Popup'); l.components.push(new cc.Label('hi')); c.add(l); }; })()`);
  const r = await cp.press(ref);
  assert.equal(r.ok, true); assert.deepEqual(r.changed.appeared, [{ ref: 'Canvas/Popup', label: 'hi' }]);
});

// A page can reload itself, or an iframe navigate in place, without its frame ever detaching. Nothing throws then:
// the eval just runs in a document that has no copse2 in it.
test('driver: after an in-place navigation the FIRST eval re-injects and answers; its expression runs exactly once', async () => {
  const runs = []; const onDocument = (w) => { w.FW = 1; w.mark = () => { runs.push(w); return runs.length; }; };
  const { chrome, cp } = await open({ onDocument }, { enter: false, profiles: [TOP] });
  for (const [expr, value] of [['mark(), hi()', 'hi'], ['mark(); await until("true", 50); return hi()', 'hi'], ['mark(), find("Canvas").name', 'Canvas']]) {
    await chrome.navigate(); runs.length = 0; const before = cp.reinjects;
    assert.deepEqual(await cp.eval(expr), { ok: true, value });
    assert.deepEqual([runs.length, runs[0] === chrome.win], [1, true], 'once, in the document that is there now');
    assert.equal(cp.reinjects, before + 1);
  }
  assert.ok(cp.logs().some((l) => /re-injected after a navigation/.test(l.text)), 'and the wiped hooks are announced, as for every other call');
  chrome.reset(); assert.deepEqual(await cp.eval('1+1'), { ok: true, value: 2 }); assert.equal(chrome.stats.calls, 1, 'an ordinary eval is still one round trip');
  assert.equal((await cp.eval('nope()')).error, 'nope is not defined', "and the page's own ReferenceError is still just an answer");
  chrome.reset(); await cp.eval('nope()'); assert.equal(chrome.stats.calls, 1);
});

test('driver: after an in-place navigation frame:"top" has the profile top helpers again on the first eval', async () => {
  const { chrome, cp } = await open({ onDocument: (w) => { w.FW = 1; w.runs = 0; } }, { enter: false, profiles: [TOP] });
  assert.equal((await cp.eval('title()', { frame: 'top' })).value, 'game');
  await chrome.navigate();
  assert.deepEqual(await cp.eval('runs++, title()', { frame: 'top' }), { ok: true, value: 'game' });
  assert.equal(chrome.win.runs, 1); assert.equal(cp.reinjects, 1);
  const P = (k) => ({ kind: k, detect: `window.FW === ${JSON.stringify(k)}`, top: { helpers: { who: `() => ${JSON.stringify(k)}` } } });
  const two = await open({ onDocument: (w) => { w.FW = 'a'; } }, { enter: false, profiles: [P('a'), P('b')] });
  const who = async () => (await two.cp.eval('who()', { frame: 'top' })).value;
  assert.equal(await who(), 'a');
  two.chrome.cfg.onDocument = (w) => { w.FW = 'b'; }; await two.chrome.navigate();
  assert.deepEqual(await Promise.all([who(), who(), who()]), ['b', 'b', 'b'], 'a page with another framework gets ITS helpers, for concurrent calls too');
});

test('driver: a page navigated to one with no engine still fails loud, runs nothing, and leaves the outer page readable', async () => {
  const { chrome, cp } = await open({}, { enter: false, rebootTries: 0.2, rebootCooldown: 5000 });
  chrome.cfg.engineMs = null; await chrome.navigate();
  assert.deepEqual(await cp.eval('typeof $ + document.title', { frame: 'top' }), { ok: true, value: 'functiongame' });
  assert.equal(cp.reinjects, 0, 'no profile brings top helpers, so reading the outer page did not go looking for the game');
  await assert.rejects(() => cp.eval('window.ran = 1'), (e) => { assert.equal(e.code, 'no-engine'); assert.equal(e.recoverable, true); return true; });
  await assert.rejects(() => cp.eval('window.ran = 1'), (e) => e.code === 'boot-failed');
  assert.equal(chrome.win.ran, undefined);
  assert.deepEqual(await cp.eval('1+1', { frame: 'game.test' }), { ok: true, value: 2 }, 'a frame named by URL is a plain eval, engine or not');
  chrome.cfg.engineMs = 0; await chrome.navigate();
  assert.deepEqual(await cp.eval('find("Canvas").name'), { ok: true, value: 'Canvas' }, 'and it heals when the game comes back');
});

// ---- what copse2 itself adds to a wait. Bounds are loose (a busy CI box), but each is well under the fixed
// sleep it replaced, so a return of that sleep fails here.
test('waits: a running game loop is seen at its next frame; only a frozen one costs the whole 500ms window', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  const [on, fast] = await timed(() => cp.wake());
  assert.equal(on.advancing, true); assert.ok(fast < 300, `took ${fast}ms`);
  const still = await open({ fps: 0 }, { enter: false });
  const [off, slow] = await timed(() => still.cp.wake());
  assert.equal(off.advancing, false); assert.ok(slow >= 490, `gave up on a frozen loop after ${slow}ms — a slow one needs the whole window`);
  chrome.cfg.hidden = true; assert.equal((await cp.wake()).hidden, true);
});

test('waits: reload brings back two counts, not the tree it counted', async () => {
  const { chrome, cp } = await open({ scene: { nodes: 2000 } });
  chrome.reset(); const [r, ms] = await timed(() => cp.reload());
  assert.ok(chrome.stats.bytesIn < 5000, `${chrome.stats.bytesIn} bytes crossed back`);
  assert.equal(r.relevantNodes, (await cp.snapshot({ relevant: true })).length); assert.ok(r.relevantNodes > 200 && r.buttons > 50, JSON.stringify(r));
  assert.ok(ms < 450, `took ${ms}ms`);
});

test('waits: a one-shot process ends when its work does — no leftover timer keeps it alive', async () => {
  const src = `
    import { makeFakeChrome, usePuppeteerFake } from ${JSON.stringify(new URL('./helpers/fake-chrome.mjs', import.meta.url).href)};
    import { connect } from ${JSON.stringify(new URL('../src/drivers/puppeteer.js', import.meta.url).href)};
    await usePuppeteerFake(makeFakeChrome({ scene: { nodes: 60 } }));
    const cp = await connect('', ${JSON.stringify({ ...ATTACH, bundlePath })});
    const r = await cp.eval('1+1'); await cp.close(); console.log(r.value);`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', src], { cwd: new URL('..', import.meta.url).pathname });
  let answered = 0, out = '', err = '';
  p.stdout.on('data', (d) => { answered = performance.now(); out += d; }); p.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((res) => p.on('exit', res));
  assert.equal(code, 0, err); assert.equal(out.trim(), '2');
  assert.ok(performance.now() - answered < 1000, `lingered ${Math.round(performance.now() - answered)}ms after answering`);
});

test('waits: eval frame:"top" is one round trip once the helpers are in place, and never runs without them', async () => {
  const { chrome, cp } = await open({ onDocument: (w) => { w.FW = 1; } }, { enter: false, profiles: [TOP] });
  assert.equal((await cp.eval('title()', { frame: 'top' })).value, 'game');
  chrome.reset(); assert.equal((await cp.eval('title()', { frame: 'top' })).value, 'game'); assert.equal(chrome.stats.calls, 1);
  chrome.win.runs = 0; delete chrome.win.__copseTop;   // the top page lost them without a navigation copse2 saw
  assert.deepEqual(await cp.eval('window.runs++, title()', { frame: 'top' }), { ok: true, value: 'game' });
  assert.equal(chrome.win.runs, 1, 'the expression itself ran once — finding the helpers missing did not run it');
});

test('waits: a framework that comes up late is picked up soon after it does, and its steps keep their interval', async () => {
  const late = { kind: 'late', detect: 'typeof FW !== "undefined"', enter: { done: 'window.taps >= 1', steps: [{ name: 'tap', when: 'true', do: 'window.taps = (window.taps || 0) + 1' }], interval: 80 } };
  const { cp } = await open({ onDocument: (w) => { const t = setTimeout(() => { w.FW = 1; }, 60); t.unref(); } }, { profiles: [late] });
  assert.equal(cp.lastEnter.status, 'done'); assert.deepEqual(cp.lastEnter.fired, ['tap']);
  assert.ok(cp.lastEnter.took < 290, `took ${cp.lastEnter.took}ms`);
});
