// Games that wire buttons with node.on('touch-end') and have no cc.Button at all: press, interactive and find must see
// them, and must not take a mask that only swallows touches for one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeCC } from './helpers/fake-cc.mjs';
import { install, installProbe } from '../src/cocos/runtime.js';

/** A row of nodes that don't overlap; `on` registers a listener the way the engine stores it. */
function game(installer = install) {
  const t = {}, { cc, canvas } = installFakeCC(t, { nodes: 0 }), got = [];
  cc.Touch = class { constructor(x, y) { this.x = x; this.y = y; } }; cc.EventTouch = class { constructor(a, b, type) { this.type = type; } };
  let x = 0;
  const add = (name, comps = []) => {
    const n = canvas.add(new cc.Node(name)); n.components.push(new cc.UITransform({ x: (x += 100), y: 10, w: 50, h: 50 }), ...comps);
    n.dispatchEvent = (ev) => { for (const { callback } of n._eventProcessor.bubblingTarget?._callbackTable[ev.type]?.callbackInfos || []) callback(ev); };
    n.emit = (type) => got.push(`${name} emit ${type}`);
    return n;
  };
  const on = (n, type, target = {}, callback = () => got.push(`${n.name} ${type}`)) => {
    const inv = n._eventProcessor.bubblingTarget || (n._eventProcessor.bubblingTarget = { _callbackTable: {} });
    (inv._callbackTable[type] || (inv._callbackTable[type] = { callbackInfos: [] })).callbackInfos.push({ callback, target }); return n;
  };
  return { cc, got, add, on, api: installer(cc, t) };
}

test('touch-only button: listed, pressed, and says it is one', () => {
  const g = game(); g.on(g.add('Play'), 'touch-end');
  const [row, ...rest] = g.api.interactive();
  assert.deepEqual([row.ref, row.touch, row.button, row.reachable, rest.length], ['Canvas/Play', true, undefined, true, 0]);
  const r = g.api.press('Canvas/Play');
  assert.deepEqual([r.ok, r.fired, r.drove, r.wired], [true, 0, ['touch'], true]);
  assert.deepEqual(g.got, ['Play touch-end'], 'tapped once, and no made-up click');
  const shop = g.on(g.add('Shop'), 'click'); g.got.length = 0;
  assert.equal(g.api.press('Canvas/Shop').reason, 'not-a-button', 'without a cc.Button no player can cause a click');
  g.on(shop, 'touch-start'); assert.deepEqual(g.api.press('Canvas/Shop').drove, ['touch']); assert.deepEqual(g.got, ['Shop touch-start']);
});

test('touch-only button the game has switched off: reported, refused, and not found as enabled', () => {
  const g = game(), own = { interactable: false }; g.on(g.add('Play', [own]), 'touch-end');
  assert.equal(g.api.interactive()[0].interactable, false);
  assert.equal(g.api.press('Canvas/Play').reason, 'disabled'); assert.deepEqual(g.got, []);
  assert.deepEqual(g.api.find('play'), { ref: 'Canvas/Play', interactable: false }); assert.equal(g.api.find('play', { enabled: true }), null);
  assert.equal(g.api.press('Canvas/Play', { force: true }).ok, true); assert.deepEqual(g.got, ['Play touch-end']);
  own.interactable = true; assert.equal(g.api.interactive()[0].interactable, true); assert.equal(g.api.find('play', { enabled: true }).interactable, true);
  assert.equal(g.api.press('Canvas/Play').ok, true);
  Object.defineProperty(own, 'interactable', { get() { throw new Error('boom'); } }); assert.equal(g.api.press('Canvas/Play').ok, true);
});

test('not a button: a mask that only swallows touches, a node that only follows a drag, a node nobody listens to', () => {
  const g = game();
  const swallow = new g.cc.BlockInputEvents(), mask = g.add('Mask', [swallow]);
  for (const type of ['touch-start', 'touch-end', 'touch-move']) g.on(mask, type, swallow);
  g.on(g.add('Slider'), 'touch-move'); g.add('Picture');
  assert.deepEqual(g.api.interactive(), []);
  for (const n of ['Mask', 'Slider', 'Picture']) { assert.equal(g.api.press(`Canvas/${n}`).reason, 'not-a-button', n); assert.equal(g.api.find(n), null, n); }
  g.on(mask, 'touch-end');   // a mask that also closes the panel when tapped
  assert.equal(g.api.press('Canvas/Mask').ok, true);
});

test('not a button: the engine\'s own touch components, also when the cc lacks their class', () => {
  const g = game(), hidden = {}; g.cc.js = { getClassByName: (n) => hidden[n] };
  for (const k of ['ScrollView', 'Slider', 'EditBox', 'RichText']) {
    const K = class extends g.cc.Component {}; if (k === 'Slider') hidden[`cc.${k}`] = K; else g.cc[k] = K;
    const c = new K(), n = g.on(g.add(k, [c]), 'touch-end', c);
    assert.equal(g.api.press(`Canvas/${k}`).reason, 'not-a-button', k); assert.equal(g.api.find(k), null, k);
    g.on(n, 'touch-end'); assert.equal(g.api.press(`Canvas/${k}`).ok, true, `${k}, and the game listens too`);
  }
  const two = [new g.cc.BlockInputEvents(), new g.cc.BlockInputEvents()], m = g.add('Twice', two);
  for (const c of two) g.on(m, 'touch-start', c);
  assert.equal(g.api.press('Canvas/Twice').reason, 'not-a-button');
});

test('find: a Button that matches but is not ready is waited for, not swapped for a touch node next to it', () => {
  const g = game(), b = new g.cc.Button(), btn = g.add('ShopBtn', [b]); g.on(g.add('Shops'), 'touch-end');
  b.interactable = false; assert.equal(g.api.find('shop', { enabled: true }), null, 'disabled');
  b.interactable = true; btn.activeInHierarchy = false; assert.equal(g.api.find('shop').ref, 'Canvas/Shops', 'a hidden Button does not hold up what is on screen');
  btn.activeInHierarchy = true; assert.equal(g.api.find('shop', { enabled: true }).ref, 'Canvas/ShopBtn');
  assert.equal(g.api.find('shops').ref, 'Canvas/Shops');
});

test('find: a cc.Button wins over a touch node, also one that comes first; without one the touch node is found', () => {
  for (const installer of [install, installProbe]) {
    const g = game(installer); g.on(g.add('Shop'), 'touch-end');
    assert.deepEqual(g.api.find('shop'), { ref: 'Canvas/Shop', interactable: true });
    assert.deepEqual(g.api.until([{ id: 'reachable', arg: 'shop', key: 'r' }]).held.map((h) => h.node), ['Canvas/Shop']);
    g.add('ShopBtn', [new g.cc.Button()]);
    assert.equal(g.api.find('shop').ref, 'Canvas/ShopBtn');
  }
});

test('a cc without some classes: components are found by their registered name, and probe says what is missing', () => {
  const g = game(), n = g.add('Title'); assert.equal(g.api.probe().warnings, undefined);
  const real = n.getComponent.bind(n); n.getComponent = (t) => (typeof t === 'string' && !t.startsWith('cc.') ? null : real(t));   // the engine knows 'cc.UITransform', not 'UITransform'
  delete g.cc.UITransform; delete g.cc.UIOpacity; delete g.cc.ENGINE_VERSION; g.cc.VERSION = '3.5.2';
  assert.equal(g.api.get('Canvas/Title:UITransform.contentSize').ok, true);
  const p = g.api.probe(); assert.equal(p.version, '3.5.2'); assert.match(p.warnings[0], /no UITransform, UIOpacity:/);
});

test('probe bundle entry: offers copse.install, but leaves the full bundle\'s copse alone', async () => {
  const g = /** @type {any} */ (globalThis), before = { copse: g.copse, setInterval: g.setInterval }, mine = { full: true };
  let search; g.setInterval = (f) => { search = f; return 0; };   // no cc here: run its search by hand
  try {
    g.copse = mine; await import('../src/cocos/inject-probe.js?full'); assert.equal(g.copse, mine);
    delete g.copse; await import('../src/cocos/inject-probe.js?alone');
    const t = {}; g.copse.install(installFakeCC(t, { nodes: 3 }).cc, t); assert.equal(typeof t.__copse.until, 'function');
    g.cc = installFakeCC({}, { nodes: 3 }).cc; search(); assert.equal(g.__copse, undefined, 'installed by hand: a late window.cc does not take over');
    await import('../src/cocos/inject.js?again'); delete g.__copse; delete g.cc; await import('../src/cocos/inject.js?late');
    g.copse.install(installFakeCC(t, { nodes: 3 }).cc, t); g.cc = t.cc; search(); assert.equal(g.__copse, undefined, 'the full bundle too');
  } finally { delete g.cc; delete g.__copse; g.setInterval = before.setInterval; if (before.copse) g.copse = before.copse; else delete g.copse; }
});
