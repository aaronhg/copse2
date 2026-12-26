// Pressing a Pixi button, over a fake canvas that follows the rules MEASURED on pixi 8.14.1 (docs/ENGINES.md §4). Each
// rule fails silently in a real game — the press answers ok and nothing happens — so the fake has to be as strict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { install, installInitHook } from '../src/pixi/runtime.js';
import { connect } from '../src/drivers/puppeteer.js';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';

const node = (props, children = []) => {
  const n = { visible: true, alpha: 1, eventMode: 'passive', renderPipeId: undefined, parent: null, children, _events: {}, ...props };
  n.getBounds = () => ({ rectangle: n.box }); n.emit = (type) => { n.got.push(`emit:${type}`); }; n.got = [];
  for (const c of children) c.parent = n;
  return n;
};
const box = (x, y, width, height) => ({ x, y, width, height });

/** A button (listens to `click`, like the real ones measured), optionally under a cover; canvas shown at half size. */
function game({ covered = false, resolution = 1 } = {}) {
  const button = node({ label: 'Buy', eventMode: 'static', _events: { click: {} }, box: box(100, 40, 60, 20) });
  const cover = node({ label: 'Shade', eventMode: 'static', _events: { pointerdown: {} }, box: box(0, 0, 400, 200) });
  const backdrop = node({ renderPipeId: 'tilingSprite', eventMode: 'static', box: box(0, 0, 400, 200) });   // static, nobody listens
  const stage = node({ box: box(0, 0, 400, 200) }, covered ? [backdrop, button, cover] : [backdrop, button]);
  const boundary = {
    rootTarget: null,
    hitTest(x, y) {
      if (!this.rootTarget) throw new Error("Cannot read properties of null (reading 'eventMode')");   // cold, as measured
      return this.rootTarget.children.findLast(({ box: b }) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) ?? null;
    },
  };
  let down = null; const phases = [];
  const canvas = {
    width: 400, height: 200, getBoundingClientRect: () => ({ left: 10, top: 5, width: 200, height: 100 }),
    dispatchEvent(e) {
      phases.push(e.type); boundary.rootTarget = stage;
      const hit = boundary.hitTest((e.clientX - 10) * 2, (e.clientY - 5) * 2);
      if (e.type === 'pointerdown') down = { hit, id: e.pointerId };
      if (e.type === 'pointerup' && hit && down && down.hit === hit && down.id === e.pointerId) hit.got.push('pointertap', ...(e.pointerType === 'mouse' ? ['click'] : []));
    },
  };
  const app = { stage, canvas, renderer: { events: { resolution, rootBoundary: boundary }, lastObjectRendered: stage } };
  return { app, button, cover, phases, api: install(app, {}) };
}

globalThis.PointerEvent ??= /** @type {any} */ (class { constructor(type, init) { Object.assign(this, { type }, init); } });

test('pixi press: a real tap reaches a button that listens to `click`', async () => {
  const g = game(), r = await g.api.press('Buy');
  assert.deepEqual(g.button.got, ['pointertap', 'click']);
  assert.deepEqual(g.phases, ['pointerover', 'pointerdown', 'pointerup']);
  assert.deepEqual({ ok: r.ok, drove: r.drove, reachable: r.reachable, wired: r.wired, at: r.at }, { ok: true, drove: ['pointer'], reachable: true, wired: true, at: { x: 75, y: 30 } });
});

test('pixi press: a covered button is refused and names what covers it', async () => {
  const g = game({ covered: true }), r = await g.api.press('Buy');
  assert.deepEqual({ ok: r.ok, reason: r.reason }, { ok: false, reason: 'unreachable' });
  assert.match(r.blockedBy, /^Shade/);
  assert.deepEqual([g.phases, g.button.got], [[], []], 'nothing was sent');
});

test('pixi press: force emits past the cover, and says that is what it did', async () => {
  const g = game({ covered: true }), r = await g.api.press('Buy', { force: true });
  assert.deepEqual(g.button.got, ['emit:click']);
  assert.deepEqual({ ok: r.ok, drove: r.drove, forced: r.forced, reachable: r.reachable }, { ok: true, drove: 'emit-unsafe', forced: true, reachable: false });
});

test('pixi probe: says what it is attached to', () => {
  const p = game().api.probe();
  assert.equal(p.ok, true); assert.equal(p.engine, 'pixi'); assert.equal(p.events.hitTest, true); assert.equal(p.tree.interactive, 2);
  assert.equal(p.tree.pressable, 1, 'a backdrop nobody listens to is not a button');
});

// __PIXI_APP_INIT__ fires once, while the game boots: a bundle that arrives after the page has loaded never sees the app.
test('pixi connect: the bundle is registered before the page is opened', async () => {
  const bundlePath = join(mkdtempSync(join(tmpdir(), 'copse-pixi-')), 'inject.js');   // built here: dist/ may be old, or not there
  buildSync({ entryPoints: [new URL('../src/pixi/inject.js', import.meta.url).pathname], bundle: true, format: 'iife', outfile: bundlePath, logLevel: 'silent' });
  const chrome = makeFakeChrome({ engineMs: null }), order = [];
  Object.assign(chrome.page, {
    evaluateOnNewDocument: async (src) => { if (String(src).includes('__PIXI_APP_INIT__')) order.push('bundle'); return { identifier: '1' }; },
    goto: async () => { order.push('goto'); throw new Error('far enough'); },
  });
  const restore = await usePuppeteerFake(chrome);
  try { await assert.rejects(connect('http://game.test/', { engine: 'pixi', bundlePath }), /far enough/); } finally { restore(); }
  assert.deepEqual(order, ['bundle', 'goto']);
});

test('pixi: the tap lands right on a canvas of twice the pixels; the last app to start is the game; a tree that was not drawn is unsure', async () => {
  const g = game({ resolution: 2 }); assert.deepEqual((await g.api.press('Buy')).at, { x: 140, y: 55 });
  const page = /** @type {any} */ ({}), store = installInitHook(page); page.__PIXI_APP_INIT__('splash', '8'); page.__PIXI_APP_INIT__('game', '8'); assert.equal(store.app, 'game');
  const other = game(); other.app.renderer.lastObjectRendered = /** @type {any} */ ({}); assert.equal(other.api.reachable('Buy').reachable, 'unsure');
});
