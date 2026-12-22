// What an operation COSTS, counted — round trips to the page, and reads of the scene tree. Counts are the same on
// every machine, so these can be exact where a time limit has to be loose. They exist because the suite once stayed
// green with the biggest speed-up in the repo taken out: every answer was still right, just hundreds of times slower.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { installFakeCC } from './helpers/fake-cc.mjs';
import { connect } from '../src/drivers/puppeteer.js';
import { install } from '../src/cocos/runtime.js';

const bundlePath = join(mkdtempSync(join(tmpdir(), 'copse-cost-')), 'inject.js');
buildSync({ entryPoints: [new URL('../src/cocos/inject.js', import.meta.url).pathname], bundle: true, format: 'iife', outfile: bundlePath, logLevel: 'silent' });

test('cost: round trips per driver call', async () => {
  const chrome = makeFakeChrome({ scene: { nodes: 60 } });
  const restore = await usePuppeteerFake(chrome);
  const cp = await connect('http://game.test/', { bundlePath, enter: false }); restore();
  const calls = async (fn) => { chrome.reset(); await fn(); return chrome.stats.calls; };
  const ref = (await cp.interactive())[0].ref;
  const got = {
    eval: await calls(() => cp.eval('1')), 'eval that fails': await calls(() => cp.eval('nope.x')), snapshot: await calls(() => cp.snapshot()),
    interactive: await calls(() => cp.interactive()), get: await calls(() => cp.get('Canvas:Node.active')), reachable: await calls(() => cp.reachable(ref)),
    logs: await calls(() => cp.logs()),
  };
  // One question, one round trip; logs are already on this side. A second trip is a second chance for the page to change in between.
  assert.deepEqual(got, { eval: 1, 'eval that fails': 1, snapshot: 1, interactive: 1, get: 1, reachable: 1, logs: 0 });
});

test('cost: reload counts the buttons, it does not work out which of them can be reached', async () => {
  let hits = 0;
  const chrome = makeFakeChrome({ scene: { nodes: 400 }, onDocument: (w) => { const P = w.cc.UITransform.prototype, real = P.hitTest; P.hitTest = function hitTest(p) { hits++; return real.call(this, p); }; } });
  const restore = await usePuppeteerFake(chrome);
  const cp = await connect('http://game.test/', { bundlePath, enter: false }); restore();
  hits = 0; const r = await cp.reload({ enter: false });
  assert.ok(r.buttons > 10); assert.equal(hits, 0);
  await cp.interactive(); assert.ok(hits > 0, 'the counter does count');
});

/** Count reads of `children` over the whole scene while `ask` runs. */
function counted(buttonEvery, ask) {
  const t = /** @type {any} */ ({}), { cc, scene, canvas } = installFakeCC(t, { nodes: 600, buttonEvery });
  // a full-screen blocker on top: no button is reachable, so a search can't stop at the first one it tries
  const mask = canvas.add(new cc.Node('Mask')); mask.components.push(new cc.UITransform({ x: 0, y: 0, w: 1920, h: 1080 }), new cc.BlockInputEvents());
  const n = { reads: 0, nodes: 0, buttons: 0 };
  (function wrap(node) {
    n.nodes++; if (node.getComponent('Button')) n.buttons++;
    const kids = node.children; kids.forEach(wrap);
    Object.defineProperty(node, 'children', { get() { n.reads++; return kids; } });
  })(scene);
  const api = install(cc, t); n.reads = 0; ask(api);
  return n;
}
test('cost: a question about every button walks the scene a fixed number of times, however many buttons there are', () => {
  const asks = {
    interactive: (api) => api.interactive(), 'snapshot with reachability': (api) => api.snapshot({ reachability: true }),
    'until reachable': (api) => assert.deepEqual(api.until([{ id: 'reachable', mods: [], arg: 'btn', key: 'r' }]).held, []), 'find, nothing reachable': (api) => assert.equal(api.find('btn'), null), loadMetrics: (api) => api.loadMetrics(),
  };
  for (const [name, ask] of Object.entries(asks)) {
    const few = counted(100, ask), many = counted(5, ask);
    assert.ok(many.buttons >= 10 * few.buttons && few.buttons > 2, JSON.stringify([few, many]));
    const walks = [few.reads / few.nodes, many.reads / many.nodes].map((x) => Math.round(x * 10) / 10);
    assert.ok(walks[1] <= 5, `${name}: ${walks[1]} walks of the scene for ${many.buttons} buttons (${walks[0]} for ${few.buttons})`);
    if (process.env.SHOW_COST) console.log(name, walks);   // to re-read the numbers before moving the limit
  }
});
