// Selector-grammar conformance for copse2's parser. Pins copse2's `[i]` / member / divergence
// semantics so they can't drift from coir's canonical grammar (coir/docs/EDITING.md §3)
// without a RED test. The interop corpus at the bottom guards the consuming side: selectors
// coir EMITS (locSelector / tree) must resolve in copse2. See docs/SELECTORS.md for the matrix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, get, call, splitMember } from '../src/core/index.js';

const node = (name, children = [], comps = []) => ({ name, children, comps, active: true });
const rt = {
  name: (n) => n.name,
  children: (n) => n.children || [],
  getComponent: (n, type) => (n.comps || []).find((c) => c.type === type || c.type === `cc.${type}`) || null,
  readProp: (c, p) => c[p],
  callMethod: (c, m, args) => c[m](...args),
};

function tree() {
  const score = node('Score', [], [{ type: 'Label', string: 'hi' }]);
  const panel = node('Panel', [], []); panel.active = false;
  const mgr = node('Mgr', [], [{ type: 'ShopController', gold: 100, buy(n) { this.gold -= n; return this.gold; } }]);
  const items = [node('Item'), node('Item'), node('Item')];
  const literal = node('Cell[0]'); // a node whose NAME literally contains [0]
  const canvas = node('Canvas', [score, panel, mgr, ...items, literal]);
  return node('Scene', [canvas]);
}

// ---- path + [i] -------------------------------------------------------------------------
test('grammar: nested path resolves; top-level child resolves; unknown segment → null', () => {
  const s = tree();
  assert.equal(rt.name(resolve(s, rt, 'Canvas/Score')), 'Score');
  assert.equal(rt.name(resolve(s, rt, 'Canvas')), 'Canvas');
  assert.equal(resolve(s, rt, 'Canvas/Nope'), null);
});

test('grammar: bare name = first same-name sibling; [i] is 0-based among same-name siblings; out-of-range → null', () => {
  const s = tree();
  // three Items — bare "Item" picks [0]; [1]/[2] pick the rest; [3] is out of range
  assert.ok(resolve(s, rt, 'Canvas/Item'));
  assert.equal(resolve(s, rt, 'Canvas/Item'), resolve(s, rt, 'Canvas/Item[0]'));
  assert.notEqual(resolve(s, rt, 'Canvas/Item[1]'), resolve(s, rt, 'Canvas/Item[0]'));
  assert.ok(resolve(s, rt, 'Canvas/Item[2]'));
  assert.equal(resolve(s, rt, 'Canvas/Item[3]'), null);
});

test('grammar DIVERGENCE: a trailing [i] is ALWAYS an index — copse2 cannot address a node literally named "Cell[0]"', () => {
  const s = tree();
  // coir tries a literal full-path match first (so it CAN select a node named "Cell[0]");
  // copse2's resolve always parses the trailing [i] as an index → looks for "Cell"[0] → null.
  assert.equal(resolve(s, rt, 'Canvas/Cell[0]'), null);
});

test('grammar DIVERGENCE: #N absolute array index is unsupported (no stable runtime index)', () => {
  const s = tree();
  assert.equal(resolve(s, rt, 'Canvas/#0'), null); // "#0" is treated as a node NAME, which nothing has
  assert.equal(resolve(s, rt, '#1'), null);
});

// ---- member: path:Comp.member + the Node pseudo-component -------------------------------
test('grammar: path:Comp.member reads a component property', () => {
  const s = tree();
  assert.deepEqual(get(s, rt, 'Canvas/Score:Label.string'), { ok: true, ref: 'Canvas/Score:Label.string', value: 'hi' });
});

test('grammar: call drives path:Comp.method(...args)', () => {
  const s = tree();
  const r = call(s, rt, 'Canvas/Mgr:ShopController.buy', [30]);
  assert.equal(r.value, 70);
});

test('grammar ADDITION: the `Node` pseudo-component reads a node intrinsic (copse2-only)', () => {
  const s = tree();
  assert.equal(get(s, rt, 'Canvas/Panel:Node.active').value, false); // Panel.active was set false
  assert.equal(get(s, rt, 'Canvas/Score:Node.active').value, true);
});

test('grammar: a member selector that can\'t be read is an answer, not a throw (missing ":" or ".")', () => {
  const s = tree();
  for (const f of [get, call]) for (const sel of ['Canvas/Score', 'Canvas/Score:Label']) {
    const r = f(s, rt, sel); assert.equal(r.ok, false); assert.equal(r.reason, 'bad-selector'); assert.match(r.error, /Comp\.member/);
  }
  assert.match(get(s, rt, 'Canvas/Score._lpos').error, /"Canvas\/Score:Node\._lpos"/, 'the way coir writes it: say how to write it here');
  assert.doesNotMatch(get(s, rt, 'Canvas/Score.string').error, /own property/, 'a guess that would be wrong is not offered');
  assert.throws(() => splitMember('Canvas/Score'), /:Comp\.member/);
  const r = get(s, rt, 'Canvas/Score:cc.Label'); assert.equal(r.reason, 'no-member'); assert.match(r.hint, /Score:cc\.Label\.<member>/);
  assert.equal(get(s, rt, 'Canvas/Score:Nope.x').reason, 'no-component');
});

// ---- engine namespaces ------------------------------------------------------------------
test('grammar: an engine namespace is part of the class name; anything else splits at the first dot', () => {
  const parts = (s) => { const { comp, member } = splitMember(`A/B:${s}`); return [comp, member]; };
  assert.deepEqual(parts('cc.Label._string'), ['cc.Label', '_string']);
  assert.deepEqual(parts('sp.Skeleton.timeScale'), ['sp.Skeleton', 'timeScale']);
  assert.deepEqual(parts('dragonBones.Thing.timeScale'), ['dragonBones.Thing', 'timeScale']);
  assert.deepEqual(parts('Label.string'), ['Label', 'string']);
  assert.deepEqual(parts('Thing.a.b'), ['Thing', 'a.b'], 'a member may contain dots');
  assert.deepEqual(parts('cc.gold'), ['cc', 'gold'], 'a component that is itself called cc');
  assert.deepEqual(parts('ccLabel.string'), ['ccLabel', 'string']);
});

test('get / call: a component selector as coir prints it reads the same component', () => {
  const host = node('Hud', [], [{ type: 'cc.Label', _string: 'hi', shout(s) { return this._string + s; } }, { type: 'sp.Skeleton', timeScale: 2 }]);
  const s = node('Scene', [host]);
  assert.equal(get(s, rt, 'Hud:cc.Label._string').value, 'hi');
  assert.equal(get(s, rt, 'Hud:Label._string').value, 'hi');
  assert.equal(get(s, rt, 'Hud:sp.Skeleton.timeScale').value, 2);
  assert.equal(call(s, rt, 'Hud:cc.Label.shout', ['!']).ok, true);
});

test('get: a path into a member is refused, not answered with ok and no value', () => {
  const s = node('Scene', [node('Hud', [], [{ type: 'cc.Label', _color: { r: 9 }, list: [1], none: undefined, 'odd.name': 5 }])]);
  for (const sel of ['Hud:Label._color.r', 'Hud:cc.Label._color.r', 'Hud:Label.list[0]', 'Hud:Node.position.x']) {
    const r = get(s, rt, sel); assert.equal(r.ok, false, sel); assert.equal(r.reason, 'member-path', sel);
  }
  assert.match(get(s, rt, 'Hud:cc.Label._color.r').hint, /"Hud:cc\.Label\._color"/);
  assert.equal(get(s, rt, 'Hud:Label.none').ok, true, 'a plain member may be undefined');
  assert.equal(get(s, rt, 'Hud:Label.odd.name').value, 5, 'a member whose name has a dot is still read');
  assert.equal(get(s, { ...rt, dottedMembers: true }, 'Hud:Label.a.b').ok, true, 'Pixi follows dotted paths itself');
});

// ---- interop corpus: selectors coir emits must resolve in copse2 -------------------------
// These are node paths in the shape coir's locSelector/tree produce; copse2 must consume them.
// (Member selectors here use copse-supported forms only — see docs/SELECTORS.md for the matrix.)
const COIR_EMITS = [
  'Canvas/Score',          // unique name
  'Canvas/Item[0]',        // explicit [i]
  'Canvas/Item[2]',        // last same-name sibling
  'Canvas/Mgr',            // component host
];
test('interop corpus: node paths coir emits resolve in copse2', () => {
  const s = tree();
  for (const sel of COIR_EMITS) assert.ok(resolve(s, rt, sel), `copse2 should resolve coir-emitted "${sel}"`);
});
