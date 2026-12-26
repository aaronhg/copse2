// Real input, screenshots and the time limits of the driver: where it clicks, how long it holds, that it gives up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { builtBundle } from './helpers/process.mjs';
import { connect } from '../src/drivers/puppeteer.js';

const bundlePath = builtBundle();
async function open(opts = {}, cfg = {}, prepare = (_chrome) => {}) {
  const chrome = makeFakeChrome({ scene: { nodes: 60 }, ...cfg }); prepare(chrome);
  const restore = await usePuppeteerFake(chrome);
  try { return { chrome, cp: await connect(opts.attach ? null : 'http://game.test/', { bundlePath, enter: false, ...opts }) }; } finally { restore(); }
}
/** The same document now stands in for the page around the game, which sits at 30,7 in it. */
function inIframe(chrome) {
  const outer = { ...chrome.frame, url: () => 'http://portal.test/' };
  chrome.page.mainFrame = () => outer; chrome.page.frames = () => [outer, chrome.frame];
  chrome.frame.frameElement = async () => ({ boundingBox: async () => ({ x: 30, y: 7, width: 900, height: 900 }), dispose: async () => {} });
}
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };

test('real input: a point off the page is refused; a node in an iframe is clicked where the iframe is', async () => {
  const { chrome, cp } = await open();
  await assert.rejects(() => cp.inputClick({ at: [5000, 5] }), code('offscreen'));
  const node = (await cp.interactive())[0].ref, plain = await cp.inputClick({ node });
  inIframe(chrome);
  const framed = await cp.inputClick({ node });
  assert.deepEqual([framed.x - plain.x, framed.y - plain.y], [30, 7]);
});

test('viewport: reset clears the emulation', async () => {
  const { chrome, cp } = await open();
  await cp.viewport({ width: 800, height: 600 }); chrome.reset(); await cp.viewport({ reset: true });
  assert.ok(chrome.stats.log.includes('Emulation.clearDeviceMetricsOverride'));
});

test('real input: it goes where the answer says, as often and as long as asked, and to the game canvas', async () => {
  const canvas = { hasAttribute: () => true, focused: 0, focus() { this.focused++; } };
  const { chrome, cp } = await open({}, { onDocument: (w) => { w.document.querySelector = () => canvas; } }), did = () => chrome.stats.log.filter((l) => /^(mouse|touchStart)/.test(l));
  chrome.reset(); const c = await cp.inputClick({ at: [300, 200] }, { clickCount: 2 });
  assert.deepEqual([c.x, c.y, did()], [300, 200, ['mouse.move 300,200', 'mouse.down left x2', 'mouse.up']]);
  chrome.reset(); await cp.inputTouch({ at: [300, 200] }); assert.deepEqual(did(), ['touchStart 300,200']);
  await Promise.all([() => cp.inputTouch({ at: [5, 5] }, { holdMs: 700 }), () => cp.inputClick({ at: [5, 5] }, { holdMs: 700 }), () => cp.inputKey('a', { holdMs: 700 })].map(async (held) => { const t = performance.now(); await held(); assert.ok(performance.now() - t > 1000, `${held} did not hold`); }));
  assert.ok(canvas.focused > 0, 'a key goes nowhere when the canvas has no focus');
});

test('a throw nobody caught is on the result of the press or the click that caused it', async () => {
  const { chrome, cp } = await open(), ref = (await cp.interactive())[0].ref;
  for (const act of [() => cp.press(ref), () => cp.inputClick({ at: [5, 5] })]) { setTimeout(() => chrome.emit('pageerror', new Error('boom')), 50); assert.deepEqual((await act()).errors?.map((e) => e.text), ['boom'], String(act)); }
});

test('press: what it opens a moment later is in `changed`', async () => {
  const { cp } = await open(), ref = (await cp.interactive())[0].ref;
  await cp.eval(`find(${JSON.stringify(ref)}).getComponent('Button').clickEvents = [{ handler: 'open', emit() { setTimeout(() => find('Canvas').add(new cc.Node('Shop')).components.push(new cc.Label('Shop')), 100); } }], 1`);
  assert.match(JSON.stringify((await cp.press(ref)).changed || {}), /Shop/);
});

test('screenshot of a node in an iframe is cut out where the iframe is', async () => {
  const { chrome, cp } = await open(), node = (await cp.interactive())[0].ref, clips = [];
  chrome.page.screenshot = async (o) => { clips.push(o.clip); return 'AA=='; };
  await cp.screenshot({ node }); inIframe(chrome); await cp.screenshot({ node });
  assert.deepEqual([clips[1].x - clips[0].x, clips[1].y - clips[0].y], [30, 7]);
});

test('no driver method waits for ever on a page that stopped answering', { timeout: 30000 }, async () => {
  const { chrome, cp } = await open({ opTimeout: 300 }), ref = (await cp.interactive())[0].ref, prop = `${ref}:Button.interactable`;
  const calls = { snapshot: [], interactive: [], anchors: [], press: [ref], call: [prop], eval: ['1'], get: [prop], reachable: [ref], probe: [], patch: [prop, {}], patchClear: [], help: [], enter: [], wake: [], screenshot: [{}], visualCheck: [ref], captureBaseline: [], inputClick: [{ at: [5, 5] }], inputTouch: [{ node: ref }], inputKey: ['a'], viewport: [{ width: 9, height: 9 }], reload: [] };
  const others = ['engineReady', 'close', 'logs'];   // these don't ask the page
  assert.deepEqual(Object.keys(cp).filter((k) => typeof cp[k] === 'function' && !(k in calls) && !others.includes(k)), [], 'a new method: call it here');
  chrome.cfg.halted = true;
  const stuck = []; await Promise.all(Object.entries(calls).map(async ([k, a]) => { let t; const out = await Promise.race([Promise.resolve().then(() => cp[k](...a)).then(() => 0, () => 0), new Promise((res) => { t = setTimeout(res, 10000, 'stuck'); })]); clearTimeout(t); if (out) stuck.push(k); }));
  chrome.cfg.halted = false; assert.deepEqual(stuck, []);
});
