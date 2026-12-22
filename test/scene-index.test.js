// The one-scan-per-call paths must give the SAME answers as asking node by node: every button's reachability
// from one shared scene index, sibling refs named a list at a time, the recorder's cheap equality. Random trees,
// checked against a brute-force reading of the rules written here from scratch (not shared with src).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeCC } from './helpers/fake-cc.mjs';
import { install } from '../src/cocos/runtime.js';
import { snapshot, resolve } from '../src/core/index.js';
import { refOf } from '../src/core/refpath.js';
import { makeTreeRecorder } from '../src/cocos/tree-record.js';

const rng = (s) => () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };

/** A crowded random scene: overlapping rects, blockers, opacity 0, several camera priorities, inactive subtrees. */
function scene(seed) {
  const rnd = rng(seed), t = {};
  const f = installFakeCC(t, { nodes: 80, buttonEvery: 4, fanout: 2 + (seed % 5), seed, inactiveEvery: 9 });
  const all = []; (function walk(n) { all.push(n); n.children.forEach(walk); })(f.scene);
  for (const n of all) {
    const ut = n.getComponent('UITransform'); if (!ut || n === f.canvas) continue;
    ut._r.x *= 0.15; ut._r.y *= 0.15; ut.cameraPriority = rnd() < 0.15 ? 1 : 0;
    if (rnd() < 0.08) n.components.push(new t.cc.BlockInputEvents());
    if (rnd() < 0.08) n.components.push(new t.cc.UIOpacity(0));
  }
  (function act(n, on) { n.activeInHierarchy = on && n.active; n.children.forEach((c) => act(c, n.activeInHierarchy)); })(f.scene, true);
  return { ...f, all, api: install(t.cc, t) };
}
const chain = (n) => (n ? [...chain(n.parent), n] : []);
const related = (a, b) => chain(a).includes(b) || chain(b).includes(a);
function bruteForce(f, n) {
  const has = (x, type) => !!x.getComponent(type), ut = (x) => x.getComponent('UITransform'), r = ut(n)._r;
  const p = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  const above = (list) => list.filter((x) => ut(x) && ut(x).hitTest(p))
    .sort((a, b) => ut(b).cameraPriority - ut(a).cameraPriority || f.all.indexOf(b) - f.all.indexOf(a));   // `all` is depth-first = draw order
  const live = f.all.filter((x) => x.activeInHierarchy);
  const top = above(live.filter((x) => x === n || has(x, 'Button') || has(x, 'BlockInputEvents') || x._eventProcessor.shouldHandleEventTouch))[0];
  const shown = (x) => chain(x).every((a) => { const o = a.getComponent('UIOpacity'); return !(o && o.opacity === 0); });
  const cover = above(live.filter((x) => x === n || (has(x, 'UIRenderer') && shown(x) && !related(x, n))));
  const occ = cover[0] === n ? null : cover[0];
  return { reachable: related(top, n), blockedBy: related(top, n) ? undefined : refOf(top, f.scene), occludedBy: occ ? refOf(occ, f.scene) : undefined };
}

test('reachability: every button of a snapshot agrees with asking one by one, and with a brute-force reading of the rules', () => {
  const seen = { true: 0, false: 0, occluded: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const f = scene(seed);
    for (const d of f.api.interactive()) {
      const one = f.api.reachable(d.ref), want = bruteForce(f, resolve(f.scene, f.api.rt, d.ref));
      const got = { reachable: d.reachable, blockedBy: d.blockedBy, occludedBy: d.occludedBy };
      assert.deepEqual(got, want, `seed ${seed} ${d.ref}`);
      assert.deepEqual({ reachable: one.reachable, blockedBy: one.reachable ? undefined : one.blockedBy, occludedBy: one.occludedBy }, want);
      assert.equal(d.visible === false, one.visible === false);
      seen[String(d.reachable)]++; if (d.occludedBy) seen.occluded++;
    }
    const first = f.api.interactive().find((d) => d.reachable === true);
    assert.equal((f.api.find('') || {}).ref, first && first.ref, 'find stops at the first reachable control, in tree order');
  }
  assert.ok(seen.true > 50 && seen.false > 50 && seen.occluded > 50, JSON.stringify(seen));   // the scenes really exercise each answer
});

test('reachability: nothing is remembered between calls — a blocker that appears or leaves shows in the next one', () => {
  const f = scene(3), cc = f.api;
  const btn = cc.interactive().find((d) => d.reachable === true).ref;
  const mask = f.scene.children[1].add(Object.assign(Object.create(Object.getPrototypeOf(f.scene)), { ...f.scene.children[1], name: 'Mask', children: [], components: [] }));
  const ut = resolve(f.scene, cc.rt, btn).getComponent('UITransform');
  mask.components.push(Object.assign(Object.create(Object.getPrototypeOf(ut)), { _r: { x: 0, y: 0, w: 1920, h: 1080 }, cameraPriority: 9 }), new f.cc.BlockInputEvents());
  assert.deepEqual([cc.reachable(btn).reachable, cc.reachable(btn).blockedBy], [false, 'Canvas/Mask']);
  assert.equal(cc.interactive().find((d) => d.ref === btn).reachable, false); assert.equal(cc.find(''), null);
  mask.activeInHierarchy = false;
  assert.equal(cc.reachable(btn).reachable, true); assert.equal(cc.interactive().find((d) => d.ref === btn).reachable, true);
});

test('reachability: every button of one call shares ONE index — the tree is walked once, not once per button', () => {
  const count = (buttonEvery) => {
    const t = {}, f = installFakeCC(t, { nodes: 400, buttonEvery }), api = install(t.cc, t); let reads = 0;
    const kids = f.canvas.children; Object.defineProperty(f.canvas, 'children', { get() { reads++; return kids; } });
    const buttons = api.interactive().length; const all = reads; reads = 0;
    api.find('no such button'); const miss = reads; reads = 0;
    assert.equal(api.find('Btn' + (buttons - 1)) === null, false); return { buttons, all, miss, hit: reads };
  };
  const few = count(200), many = count(8);
  assert.ok(few.buttons >= 1 && many.buttons > 10 * few.buttons, JSON.stringify([few, many]));
  assert.ok(many.all <= 5 && many.hit <= 5 && many.miss === 1, `the canvas child list was read ${JSON.stringify(many)} times`);
});

test('reachability: a getter that throws on an unrelated node — inactive, or a plain container — does not take the answer down', () => {
  const boom = () => { throw new Error('torn down'); };
  const want = () => { const t = {}; const f = installFakeCC(t, { nodes: 60 }); return { t, f }; };
  const clean = (() => { const { t } = want(); return install(t.cc, t).interactive(); })();
  assert.ok(clean.length > 1);
  const add = (f, on, ...comps) => { const n = f.canvas.add(Object.create(Object.getPrototypeOf(f.canvas), Object.getOwnPropertyDescriptors({ ...f.canvas, name: 'Junk', children: [], active: on, activeInHierarchy: on, components: comps }))); n.parent = f.canvas; return n; };
  const cases = {
    'inactive: scale': (f) => Object.defineProperty(add(f, false), 'scale', { get: boom }),
    'plain container: scale': (f) => Object.defineProperty(add(f, true), 'scale', { get: boom }),
    'off-screen renderer: scale': (f, cc) => Object.defineProperty(add(f, true, new cc.UITransform({ x: -9, y: -9, w: 1, h: 1 }), new cc.UIRenderer()), 'scale', { get: boom }),
    'off-screen renderer: layer': (f, cc) => { const ut = new cc.UITransform({ x: -9, y: -9, w: 1, h: 1 }); delete ut.cameraPriority; Object.defineProperty(add(f, true, ut, new cc.UIRenderer()), 'layer', { get: boom }); },
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    const { t, f } = want(); breakIt(f, t.cc); const api = install(t.cc, t);
    assert.deepEqual(api.interactive(), clean, name);
    for (const d of clean) assert.equal(api.reachable(d.ref).reachable, d.reachable, name);
  }
});

test('find: the name matches in any case, and {enabled} skips a control that is not interactable', () => {
  const t = {}, f = installFakeCC(t, { nodes: 60 }), api = install(t.cc, t);
  const [first] = api.interactive().filter((d) => d.reachable === true), name = first.ref.split('/').pop();
  assert.equal(api.find(name.toUpperCase()).ref, first.ref); assert.equal(api.find(name.toLowerCase()).ref, first.ref);
  resolve(f.scene, api.rt, first.ref).getComponent('Button').interactable = false;
  assert.deepEqual(api.find(name), { ref: first.ref, interactable: false }, 'without `enabled` it is still found, and says so');
  assert.equal(api.find(first.ref, { enabled: true }), null);
  assert.notEqual(api.find('btn', { enabled: true }).ref, first.ref);
});

test('refs: naming a sibling list at once gives refs that resolve back to their node and match refOf', () => {
  const rt = { name: (n) => n.name, children: (n) => n.children, isActive: () => true, components: () => [], getComponent: () => null, asButton: () => null };
  const N = (name, ...children) => { const n = { name, children }; children.forEach((c) => { c.parent = n; }); return n; };
  const root = N('S', N('A', N('x'), N('y'), N('x'), N('x', N('only'))), N('B'), N('A'), N('constructor'), N('constructor'));
  for (const alwaysIndex of [false, true]) {
    const refs = snapshot(root, /** @type {any} */ ({ ...rt, alwaysIndex })).map((d) => d.ref);
    assert.deepEqual(refs, alwaysIndex
      ? ['A[0]', 'A[0]/x[0]', 'A[0]/y[0]', 'A[0]/x[1]', 'A[0]/x[2]', 'A[0]/x[2]/only[0]', 'B[0]', 'A[1]', 'constructor[0]', 'constructor[1]']
      : ['A[0]', 'A[0]/x[0]', 'A[0]/y', 'A[0]/x[1]', 'A[0]/x[2]', 'A[0]/x[2]/only', 'B', 'A[1]', 'constructor[0]', 'constructor[1]']);
    for (const ref of refs) assert.equal(refOf(resolve(root, /** @type {any} */ (rt), ref), root, undefined, alwaysIndex), ref);
  }
});

test('recorder: sameness is still by value — NaN ≡ NaN, equal arrays, structural labels; a moved node is a change', () => {
  let row = { ref: 'a', active: true, position: [1, NaN], opacity: 255, label: { k: 1 } };
  const rec = makeTreeRecorder(() => /** @type {any} */ ([row])); rec.drain();
  row = { ref: 'a', active: true, position: [1, NaN], opacity: 255, label: { k: 1 } }; assert.deepEqual(rec.drain().changed, []);
  row = { ...row, position: [2, NaN] }; assert.equal(rec.drain().changed.length, 1);
  row = { ...row, active: false }; assert.equal(rec.drain().changed.length, 1);
  row = { ...row, opacity: 0 }; assert.equal(rec.drain().changed.length, 1);
  row = { ...row, label: { k: 2 } }; assert.equal(rec.drain().changed.length, 1);
});
