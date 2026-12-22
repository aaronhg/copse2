// The waits the driver must NOT cut short, over the same fake Chrome as driver.test.js: the moment after a tab comes
// to front, the interval after a fired enter step, a scene still filling in after a reload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';

const bundlePath = join(mkdtempSync(join(tmpdir(), 'copse-settle-')), 'inject.js');
buildSync({ entryPoints: [new URL('../src/cocos/inject.js', import.meta.url).pathname], bundle: true, minify: true, format: 'iife', outfile: bundlePath, logLevel: 'silent' });
const timed = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };
async function open(cfg = {}, opts = {}) {
  const chrome = makeFakeChrome({ scene: { nodes: 60 }, ...cfg });
  const restore = await usePuppeteerFake(chrome);
  try { return { chrome, cp: await connect('http://game.test/', { bundlePath, ...opts }) }; } finally { restore(); }
}

// Copse answers as soon as it can, but a game that has just been
// woken or loaded draws before it takes input, so the first thing that ACTS still waits the 500ms out.
const TAP = (extra = {}) => ({ kind: 'g', enter: { done: 'window.ok', steps: [{ name: 'tap', when: '!window.once || !window.tapped', do: 'window.taps = (window.taps || 0) + 1, window.tapped = 1, window.live && (window.ok = 1)' }], interval: 60, timeout: 700, ...extra } });
const gateAt = (ms, once) => (w) => { w.once = once; setTimeout(() => { w.live = 1; }, ms).unref(); };

test('settle: the first enter step waits for the tab to settle, so a gate wired 300ms after load gets one tap — connect and reload', async () => {
  for (const once of [false, true]) {   // once: a step guarded to run a single time has no second try
    const { cp } = await open({ onDocument: gateAt(300, once) }, { profiles: [TAP()] });
    assert.equal(cp.lastEnter.status, 'done'); assert.equal((await cp.eval('window.taps')).value, 1);
    assert.ok(cp.lastEnter.took < 300, `took ${cp.lastEnter.took}ms — the recipe's own time, not the settling`);
    const r = await cp.reload();
    assert.equal(r.enter.status, 'done'); assert.equal((await cp.eval('window.taps')).value, 1);
  }
});

test('settle: with nothing to do there is nothing to wait for — done at once, no profile, enter:false', async () => {
  for (const opts of [{ profiles: [{ kind: 'g', enter: { done: 'true', steps: [{ name: 'tap', when: 'true', do: 'window.taps = 1' }] } }] }, {}, { profiles: [TAP()], enter: false }]) {
    const [{ cp }, ms] = await timed(() => open({}, opts));
    assert.ok(ms < 350, `took ${ms}ms`); assert.equal((await cp.eval('typeof window.taps')).value, 'undefined');
  }
});

test('settle: `hidden` that clears a few frames after bringToFront is not reported stale', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  const front = chrome.page.bringToFront; chrome.page.bringToFront = async () => { await front(); setTimeout(() => { chrome.cfg.hidden = false; }, 80); };
  chrome.cfg.hidden = true;
  const [w, ms] = await timed(() => cp.wake());
  assert.deepEqual(w, { hidden: false, advancing: true }); assert.ok(ms < 400, `took ${ms}ms — it stops once it has cleared`);
});

test('settle: a real input on a tab brought back from the background waits 500ms; on one already in front it does not', async () => {
  const { chrome, cp } = await open({}, { enter: false });
  let front = 0, down = 0;
  const bring = chrome.page.bringToFront; chrome.page.bringToFront = async () => { await bring(); front = performance.now(); chrome.cfg.hidden = false; };
  const press = chrome.page.mouse.down; chrome.page.mouse.down = async () => { down = performance.now(); return press(); };
  const key = chrome.page.keyboard.down; chrome.page.keyboard.down = async () => { down = performance.now(); return key(); };
  for (const act of [() => cp.inputClick({ at: [5, 5] }), () => cp.inputKey('a')]) {
    chrome.cfg.hidden = true; const r = await act();
    assert.equal(r.woke, true); assert.ok(down - front >= 480, `acted ${Math.round(down - front)}ms after coming to front`);
    const t = performance.now(), again = await act();
    assert.equal(again.woke, undefined); assert.ok(down - t < 300, `took ${Math.round(down - t)}ms to act`);
  }
  chrome.cfg.hidden = true; await cp.wake(); await cp.inputClick({ at: [5, 5] });
  assert.ok(down - front >= 480, 'also when an earlier wake() is what brought it to front');
});

test('settle: once a step fired, the next look waits the recipe interval — even if the budget read or the whole answer is lost', async () => {
  const late = (fired) => ({ kind: 'g', detect: 'typeof FW !== "undefined"', enter: { done: 'window.ok', steps: [{ name: 'tap', when: 'true', do: `window.taps = (window.taps || 0) + 1, setTimeout(() => { window.ok = 1; }, 150), ${fired}` }], interval: 400 } });
  const onDocument = (w) => { setTimeout(() => { w.FW = 1; }, 60).unref(); };
  const broken = await open({ onDocument }, { profiles: [late('window.__copse.enterBudget = () => { throw new Error("busy"); }')] });
  assert.equal(broken.cp.lastEnter.status, 'done'); assert.equal((await broken.cp.eval('window.taps')).value, 1);
  let chrome; const halt = (w) => { onDocument(w); w.halt = () => { setTimeout(() => { chrome.cfg.halted = true; setTimeout(() => { chrome.cfg.halted = false; }, 130); }, 0); }; };
  chrome = makeFakeChrome({ scene: { nodes: 60 }, onDocument: halt }); const restore = await usePuppeteerFake(chrome);
  const cp = await connect('http://game.test/', { bundlePath, opTimeout: 100, profiles: [late('window.halt()')] }); restore();
  assert.equal(cp.lastEnter.status, 'done'); assert.equal((await cp.eval('window.taps')).value, 1);
});

test('settle: reload gives a scene that is still filling in the full 8 seconds, and no more', async () => {
  // twenty times faster than real: every delay and Date.now() of the driver and the fake Chrome alike
  const real = { st: globalThis.setTimeout, now: Date.now }, base = real.now(), X = 20;
  const { chrome, cp } = await open({}, { enter: false });
  // the scene goes empty once copse2 is in (a swap right after the re-boot found it live), for `ms`
  const emptyFor = (ms) => { chrome.cfg.onDocument = (w) => { const s = w.cc.director.getScene(), kids = s.children; let t0 = 0; Object.defineProperty(s, 'children', { get: () => { if (w.__copse) t0 = t0 || Date.now(); return t0 && Date.now() - t0 < ms ? [] : kids; } }); }; };
  try {
    globalThis.setTimeout = /** @type {any} */ ((f, ms, ...a) => real.st(f, (ms || 0) / X, ...a)); Date.now = () => base + (real.now() - base) * X;
    emptyFor(6500); assert.ok((await cp.reload()).relevantNodes > 0, 'a scene that takes 6.5s to fill is waited for');
    emptyFor(Infinity); const t = Date.now(), r = await cp.reload(), took = Date.now() - t;
    assert.equal(r.ok, true); assert.equal(r.relevantNodes, 0); assert.ok(took >= 8000 && took < 11000, `an empty scene is given up on after ${took}ms`);
  } finally { globalThis.setTimeout = real.st; Date.now = real.now; }
});
