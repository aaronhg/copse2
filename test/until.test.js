// __copse.until(specs) — the `--until` HELD state machines (scene-switch / assets-idle / label-filled),
// ported into copse2 from mast's until.js pageEvalSource so both the CLI and the extension share one source.
// Over a minimal fake `cc`: asserts the baselines/latches (boot scene, downloads-were-active, empty→filled).
// reachable/.dispatch aren't exercised here (they lean on the full reachability layer — see reachable.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installProbe, install } from '../src/cocos/runtime.js';

// minimal node: name, uuid, children, getComponent(cc.Label)→{string}
function node(name, { uuid, label } = {}, children = []) {
  const labelComp = label !== undefined ? { string: label } : null;
  return { name, uuid, children, getComponent(t) {
    const wantLabel = t === 'cc.Label' || t === 'Label' || (t && t.name === 'Label');
    return wantLabel ? labelComp : null;
  } };
}

// fake cc with a swappable scene + a mutable asset-pending count
function mkCc() {
  const dl = { _downloading: { count: 0 }, _queue: [] };
  const state = { scene: null };
  const cc = { Label: class Label {}, director: { getScene: () => state.scene }, assetManager: { downloader: dl } };
  return { cc, setScene: (s) => { state.scene = s; }, setPending: (p) => { dl._downloading.count = p; } };
}
const spec = (id) => [{ id, mods: [], arg: '', key: id }];
const ids = (r) => (r && r.held || []).map((h) => h.id);

test('until scene-switch: holds once the scene name changes from the boot scene', () => {
  const m = mkCc(); m.setScene(node('Loading'));
  const api = installProbe(m.cc, {});
  assert.deepEqual(ids(api.until(spec('scene-switch'))), [], 'boot scene → not held');
  m.setScene(node('Main'));
  assert.deepEqual(ids(api.until(spec('scene-switch'))), ['scene-switch'], 'scene changed → held');
});

test('until assets-idle: holds only after pending was >0 then returns to 0', () => {
  const m = mkCc(); m.setScene(node('S'));
  const api = installProbe(m.cc, {});
  m.setPending(0); assert.deepEqual(ids(api.until(spec('assets-idle'))), [], 'idle from the start → not held (never active)');
  m.setPending(3); assert.deepEqual(ids(api.until(spec('assets-idle'))), [], 'downloading → not held');
  m.setPending(0); assert.deepEqual(ids(api.until(spec('assets-idle'))), ['assets-idle'], 'drained after being active → held');
});

test('until label-filled: holds when a Label goes empty → meaningful', () => {
  const m = mkCc();
  const lbl = node('Score', { uuid: 'u1', label: '' });
  m.setScene(node('S', {}, [lbl]));
  const api = installProbe(m.cc, {});
  assert.deepEqual(ids(api.until(spec('label-filled'))), [], 'empty label → baseline, not held');
  lbl.getComponent('cc.Label').string = '1200';
  assert.deepEqual(ids(api.until(spec('label-filled'))), ['label-filled'], 'label filled → held');
});

test('until: unknown/empty specs and a null scene fail soft (no throw)', () => {
  const m = mkCc();
  const api = installProbe(m.cc, {});
  assert.deepEqual(api.until([]).held, [], 'no specs → empty held');
  assert.equal(api.until(spec('scene-switch')).scene, null, 'null scene → scene:null, no throw');
});

// ---------- active: / gone: ----------

// nodes with activeInHierarchy (cocosRuntime's isActive reads it)
const an = (name, active = true, children = []) => ({ name, children, activeInHierarchy: active });
const pspec = (id, arg) => [{ id, mods: [], arg, key: `${id}:${arg}` }];

test('until active: exists AND activeInHierarchy; case-sensitive path; [i]; a missing / inactive node is not held', () => {
  const m = mkCc();
  const api = installProbe(m.cc, {});
  m.setScene(an('S', true, [an('Loading', true, [an('Bar'), an('Bar', false)]), an('Hidden', false)]));
  assert.deepEqual(ids(api.until(pspec('active', 'Loading'))), ['active:Loading']);
  assert.deepEqual(ids(api.until(pspec('active', 'Loading/Bar[0]'))), ['active:Loading/Bar[0]']);
  assert.deepEqual(ids(api.until(pspec('active', 'Loading/Bar[1]'))), [], 'inactive sibling');
  assert.deepEqual(ids(api.until(pspec('active', 'Hidden'))), [], 'inactive node');
  assert.deepEqual(ids(api.until(pspec('active', 'loading'))), [], 'paths are case-sensitive');
  assert.deepEqual(ids(api.until(pspec('active', 'Nope/X'))), [], 'missing');
});

test('until: a null scene does not swallow the tick — assets-idle still sees the pre-boot downloads', () => {
  const m = mkCc();
  const api = installProbe(m.cc, {});
  const both = [{ id: 'active', mods: [], arg: 'Loading', key: 'active:Loading' }, { id: 'assets-idle', mods: [], arg: '', key: 'assets-idle' }];
  m.setPending(3);                                         // downloading before the first scene exists
  const r = api.until(both);
  assert.ok(r, 'never null');
  assert.deepEqual(r.held, []);
  assert.equal(r.errors, undefined, 'a missing scene is "not active", not an error');
  m.setScene(an('S', true, [an('Loading')])); m.setPending(0);
  assert.deepEqual(ids(api.until(both)), ['active:Loading', 'assets-idle'], 'the latch saw pending>0 on the null-scene tick');
});

test('until: one condition that throws is reported in errors; the others still count', () => {
  const m = mkCc();
  const api = installProbe(m.cc, {});
  m.setScene(an('S', true, [an('Loading')]));
  const r = api.until([
    { id: 'expr', mods: [], arg: 'true', key: 'expr:true' },
    { id: 'active', mods: [], arg: 'Loading', key: 'active:Loading' },
  ]);
  assert.deepEqual(ids(r), ['expr:true', 'active:Loading']);
  // force a throw inside one condition: a scene whose children getter explodes
  m.setScene({ name: 'S', get children() { throw new Error('boom'); } });
  const r2 = api.until([{ id: 'active', mods: [], arg: 'Loading', key: 'active:Loading' }, { id: 'expr', mods: [], arg: 'true', key: 'expr:true' }]);
  assert.deepEqual(ids(r2), ['expr:true'], 'the throwing condition did not take the tick down');
  assert.equal(r2.errors.length, 1);
  assert.equal(r2.errors[0].key, 'active:Loading');
  assert.match(r2.errors[0].error, /boom/);
});

test('until gone: latched — never pre-boot, not while active, holds after deactivate / destroy / scene swap', () => {
  const m = mkCc();
  const api = installProbe(m.cc, {});
  const g = pspec('gone', 'Loading');
  assert.deepEqual(ids(api.until(g)), [], 'pre-boot: nothing seen yet → not gone (unlike !active)');
  const loading = an('Loading');
  m.setScene(an('S', true, [loading]));
  assert.deepEqual(ids(api.until(g)), [], 'active now');
  loading.activeInHierarchy = false;
  assert.deepEqual(ids(api.until(g)), ['gone:Loading'], 'deactivated after being seen');
  assert.equal(api.until(g).held[0].detail.seen, true);
  m.setScene(an('Game', true, [an('Board')]));
  assert.deepEqual(ids(api.until(g)), ['gone:Loading'], 'scene replaced → still gone');
  m.setScene(null);
  assert.deepEqual(ids(api.until(g)), ['gone:Loading'], 'no scene → still gone');
  // a path that never appeared stays not-gone forever
  assert.deepEqual(ids(api.until(pspec('gone', 'NeverThere'))), []);
  // active: also feeds the latch, so `active:X ; gone:X` and `gone:X` alone agree
  const m2 = mkCc(); const api2 = installProbe(m2.cc, {});
  const l2 = an('Intro'); m2.setScene(an('S', true, [l2]));
  api2.until(pspec('active', 'Intro')); l2.activeInHierarchy = false;
  assert.deepEqual(ids(api2.until(pspec('gone', 'Intro'))), ['gone:Intro']);
});

// ---------- the full bridge is a SUPERSET of the probe bridge ----------

test('install (full) has every key installProbe has, with the same meaning for probe() and loadMetrics()', () => {
  const fullCc = { Label: class Label {}, Button: class {}, UITransform: class {}, Camera: class {}, Vec2: class {}, Vec3: class {}, BlockInputEvents: class {}, director: { getScene: () => ({ name: 'S', children: [] }), root: {} }, assetManager: { downloader: { _downloading: { count: 2 }, _queue: [] } }, ENGINE_VERSION: '3.8.6' };
  const p = installProbe(fullCc, {});
  const f = install(fullCc, {});
  const missing = Object.keys(p).filter((k) => !(k in f));
  assert.deepEqual(missing, [], 'nothing on the probe bridge is missing from the full one');
  assert.deepEqual(Object.keys(p.loadMetrics()).sort(), ['assetsKnown', 'assetsPending', 'cc', 'firstReachable', 'scene']);
  assert.deepEqual(Object.keys(f.loadMetrics()).sort(), Object.keys(p.loadMetrics()).sort(), 'loadMetrics is the same on both');
  assert.equal(p.loadMetrics().assetsPending, 2);
  for (const api of [p, f]) {
    const c = api.probe();
    assert.equal(typeof c, 'object');
    assert.ok('version' in c || 'classes' in c || 'ok' in c, 'probe() is the coupling self-diagnostic on both bundles');
  }
  assert.equal(typeof f.until([{ id: 'scene-switch', mods: [], arg: '', key: 'scene-switch' }]).held, 'object', 'the full bridge answers --until too');
  assert.equal(typeof f.record.drain, 'function');
});
