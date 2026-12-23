// patch/pm_patch TRACE timestamps: the contract that makes a MERGED timeline meaningful. Each traced
// call is stamped against ONE epoch + ONE sequence counter shared by every patch on the page, so calls
// recorded by DIFFERENT patches are comparable. They used to be stamped per-patch (`t0` scoped inside
// the wrap), which made `t` mean "ms since THAT selector was patched" — two patches armed at different
// moments produced two incomparable origins, and the offset was never returned, so a caller merging them
// (the whole point of tracing a command chain: cross-method ORDER) silently got a wrong sequence.
// Runs over a fake `cc` + a stubbed clock — no engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { install } from '../src/cocos/runtime.js';

// The clock every stamp goes through. Date.now() is ms-granular, so the sub-ms case below is not
// contrived: a synchronous command chain really does run inside one millisecond.
let NOW = 0;
const withClock = (fn) => {
  const real = Date.now; NOW = 1000; Date.now = () => NOW;
  try { return fn(); } finally { Date.now = real; }
};

// A component with two traceable methods + a node tree `resolve` can walk. `nest` lets foo() call bar()
// synchronously (the MacroCommand → subcommand shape).
const setup = () => {
  const ran = [];
  const ctrl = { foo() { ran.push('foo'); if (ctrl.nest) ctrl.bar(); return 'F'; }, bar() { ran.push('bar'); return 'B'; }, nest: false };
  const node = {
    name: 'Mgr', children: [], activeInHierarchy: true, parent: null, _eventProcessor: null,
    getComponent: (t) => ((typeof t === 'string' ? t.replace(/^cc\./, '') : t.name) === 'Ctrl' ? ctrl : null),
  };
  const scene = { name: 'Scene', children: [node] };
  const cc = {
    Button: class Button {}, UITransform: class UITransform {}, Camera: class Camera {},
    Vec2: class Vec2 {}, Vec3: class Vec3 {}, BlockInputEvents: class BlockInputEvents {},
    director: { getScene: () => scene, root: {} },
  };
  const win = {};
  return { api: install(cc, win), ctrl, ran, win };
};

test('trace: patches armed at DIFFERENT times share one epoch → `t` stays comparable across them', () => {
  withClock(() => {
    const { api, ctrl } = setup();

    api.patch('Mgr:Ctrl.foo', { trace: true });        // armed at t=1000 → the epoch
    NOW = 2000; ctrl.foo();                            // 1000ms after the epoch
    NOW = 3000; api.patch('Mgr:Ctrl.bar', { trace: true });  // armed 2000ms LATER than foo's patch
    NOW = 3100; ctrl.bar();                            // 2100ms after the epoch

    const foo = api.patch_calls('Mgr:Ctrl.foo').calls;
    const bar = api.patch_calls('Mgr:Ctrl.bar').calls;
    assert.equal(foo[0].t, 1000);
    // Per-patch origins made this 100 ("ms since bar was patched") — which read as EARLIER than foo's
    // 1000 despite happening 1100ms after it. Same epoch → the real offset survives.
    assert.equal(bar[0].t, 2100);
    assert.equal(bar[0].t - foo[0].t, 1100, 'the gap between two traced calls must be the real elapsed time');
  });
});

test('trace: the merged timeline orders calls across patches, and ordering survives sub-ms chains', () => {
  withClock(() => {
    const { api, ctrl } = setup();

    api.patch('Mgr:Ctrl.foo', { trace: true });
    NOW = 5000; api.patch('Mgr:Ctrl.bar', { trace: true });
    // A synchronous chain: same millisecond, so `t` alone cannot order these — `i` (stamped on entry) can.
    NOW = 6000; ctrl.bar(); ctrl.foo(); ctrl.bar();

    const m = api.patch_calls();
    assert.deepEqual(m.traced.sort(), ['Mgr:Ctrl.bar', 'Mgr:Ctrl.foo']);
    assert.deepEqual(m.calls.map((c) => c.sel), ['Mgr:Ctrl.bar', 'Mgr:Ctrl.foo', 'Mgr:Ctrl.bar'], 'merged timeline must be in real call order');
    assert.deepEqual(m.calls.map((c) => c.t), [5000, 5000, 5000], 'all three landed in the same millisecond (5000ms after the epoch)');
    assert.deepEqual(m.calls.map((c) => c.i), [1, 2, 3], 'the shared seq is what carries the order');
    assert.equal(m.calls[1].ret, 'F', 'merged rows keep the per-call payload');
  });
});

test('trace: a NESTED call is ordered after its caller (stamped on entry, not on return)', () => {
  withClock(() => {
    const { api, ctrl } = setup();
    ctrl.nest = true;                                  // foo() now calls bar() synchronously

    api.patch('Mgr:Ctrl.foo', { trace: true });
    api.patch('Mgr:Ctrl.bar', { trace: true });
    ctrl.foo();                                        // bar RETURNS first; foo STARTED first

    // Stamping on the trace push (after the original returns) would invert these — the callee completes
    // before its caller, so the MacroCommand would sort after its own subcommand.
    assert.deepEqual(api.patch_calls().calls.map((c) => c.sel), ['Mgr:Ctrl.foo', 'Mgr:Ctrl.bar']);
  });
});

test('trace: merged read reports armed-but-silent patches, and skips untraced ones', () => {
  withClock(() => {
    const { api, ctrl } = setup();

    api.patch('Mgr:Ctrl.foo', { trace: true });        // traced, never called
    api.patch('Mgr:Ctrl.bar', { before: '(a,self)=>{}' });  // patched WITHOUT trace
    ctrl.bar();

    const m = api.patch_calls();
    assert.deepEqual(m.traced, ['Mgr:Ctrl.foo'], 'an armed-but-silent patch must still be named (empty ≠ ambiguous blank)');
    assert.deepEqual(m.calls, [], 'an untraced patch contributes nothing');
  });
});

test('trace: clear-all resets the epoch → the next patch starts a fresh timeline', () => {
  withClock(() => {
    const { api, ctrl, win } = setup();

    api.patch('Mgr:Ctrl.foo', { trace: true });
    NOW = 9000; ctrl.foo();
    api.patch_clear();
    assert.equal(win.__copsePatchEpoch, undefined);
    assert.equal(win.__copsePatchSeq, undefined);

    api.patch('Mgr:Ctrl.foo', { trace: true });        // re-armed at 9000 → the new epoch
    NOW = 9500; ctrl.foo();
    const c = api.patch_calls('Mgr:Ctrl.foo').calls;
    assert.deepEqual([c.length, c[0].t, c[0].i], [1, 500, 1], 'a cleared session must not carry the old origin/seq forward');
  });
});

test('trace: clearing ONE selector leaves the surviving patches on the same timeline', () => {
  withClock(() => {
    const { api, ctrl } = setup();

    api.patch('Mgr:Ctrl.foo', { trace: true });
    api.patch('Mgr:Ctrl.bar', { trace: true });
    NOW = 1200; ctrl.foo();
    api.patch_clear('Mgr:Ctrl.foo');                   // targeted clear — bar keeps tracing
    NOW = 1600; ctrl.bar();

    const c = api.patch_calls('Mgr:Ctrl.bar').calls;
    assert.equal(c[0].t, 600, 'the epoch must survive a targeted clear');
  });
});

test('patch_calls(sel) keeps its per-selector shape (ref + calls, ok:false when unpatched)', () => {
  withClock(() => {
    const { api, ctrl } = setup();
    api.patch('Mgr:Ctrl.foo', { trace: true });
    ctrl.foo();

    const r = api.patch_calls('Mgr:Ctrl.foo');
    assert.equal(r.ok, true);
    assert.equal(r.ref, 'Mgr:Ctrl.foo');
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].sel, undefined, 'the per-sel read stays unpolluted by the merged tag');

    const miss = api.patch_calls('Mgr:Ctrl.nope');
    assert.equal(miss.ok, false);
    assert.deepEqual(miss.calls, []);
  });
});

// ---- depth + label + pm_trace ------------------------------------------------------------
// A framework's dispatch is depth-first and its choke-point args are opaque objects, so the merged
// timeline needs two more things than order: `d` (to indent the tree back out of the flat list) and a
// `label` extractor (to turn a Notification into a readable row). Both are stamped on ENTRY.

test('depth: a nested call records d one deeper than its caller, and the counter unwinds', () => {
  withClock(() => {
    const { api, ctrl, win } = setup();
    ctrl.nest = true;                                  // foo() calls bar() synchronously
    api.patch('Mgr:Ctrl.foo', { trace: true });
    api.patch('Mgr:Ctrl.bar', { trace: true });

    ctrl.foo();                                        // foo(d=0) → bar(d=1)
    ctrl.bar();                                        // top-level again → d=0
    const rows = api.patch_calls().calls.map((c) => [c.sel, c.d]);
    assert.deepEqual(rows, [['Mgr:Ctrl.foo', 0], ['Mgr:Ctrl.bar', 1], ['Mgr:Ctrl.bar', 0]]);
    assert.equal(win.__copsePatchDepth, 0, 'depth must unwind to 0 — a leak would deepen every later row');
  });
});

test('depth: unwinds even when the patched method THROWS (no permanent skew)', () => {
  withClock(() => {
    const { api, ctrl, win } = setup();
    ctrl.boom = () => { throw new Error('kaboom'); };
    api.patch('Mgr:Ctrl.boom', { trace: true });
    api.patch('Mgr:Ctrl.bar', { trace: true });

    assert.throws(() => ctrl.boom(), /kaboom/, 'the original throw must still propagate');
    ctrl.bar();
    assert.equal(win.__copsePatchDepth, 0);
    const rows = api.patch_calls().calls;
    assert.equal(rows[0].threw, 'kaboom');
    assert.equal(rows[1].d, 0, 'the throw must not leave the next call stuck at depth 1');
  });
});

test('label runs on ENTRY, so it sees state the original destroys (the MacroCommand.splice case)', () => {
  withClock(() => {
    const { api, ctrl } = setup();
    // Exactly PureMVC's MacroCommand.execute shape: read subCommands, then splice them away.
    ctrl.subCommands = ['a', 'b', 'c'];
    ctrl.runMacro = function () { const n = this.subCommands.length; this.subCommands.splice(0); return n; };
    api.patch('Mgr:Ctrl.runMacro', { trace: true, label: '(a, self) => ({ subs: self.subCommands.length })' });

    assert.equal(ctrl.runMacro(), 3);
    assert.deepEqual(api.patch_calls('Mgr:Ctrl.runMacro').calls[0].label, { subs: 3 }, 'a label stamped at exit would report 0 on every macro');
    assert.equal(ctrl.subCommands.length, 0, 'the original still spliced — the label only observed');
  });
});

test('label REPLACES args, receives (args, self), and a throwing label degrades to a hookError', () => {
  withClock(() => {
    const { api, ctrl } = setup();
    api.patch('Mgr:Ctrl.foo', { trace: true, label: '(a, self) => ({ got: a[0], mode: self.tag })' });
    api.patch('Mgr:Ctrl.bar', { trace: true, label: '() => { throw new Error("bad label"); }' });
    ctrl.tag = 'T';
    ctrl.foo(42);
    ctrl.bar();

    const foo = api.patch_calls('Mgr:Ctrl.foo').calls[0];
    assert.deepEqual(foo.label, { got: 42, mode: 'T' });
    assert.equal(foo.args, undefined, 'label replaces args — these hooks’ raw args are noise');
    const bar = api.patch_calls('Mgr:Ctrl.bar').calls[0];
    assert.equal(bar.label, undefined);
    assert.deepEqual(bar.args, [], 'a failed label falls back to recording args, it does not lose the row');
    const cleared = api.patch_clear();
    assert.match(cleared.hookErrors['Mgr:Ctrl.bar'][0], /^label: bad label/);
  });
});

test('merged timeline carries dt — the gap that the same-millisecond bursts hide', () => {
  withClock(() => {
    const { api, ctrl } = setup();
    api.patch('Mgr:Ctrl.foo', { trace: true });
    api.patch('Mgr:Ctrl.bar', { trace: true });
    ctrl.foo(); ctrl.bar();          // t=0, same ms
    NOW = 2848; ctrl.foo();          // the long silence (a spine animation, in the real thing)
    NOW = 2850; ctrl.bar();

    const c = api.patch_calls().calls;
    assert.deepEqual(c.map((r) => r.t), [0, 0, 1848, 1850]);
    assert.deepEqual(c.map((r) => r.dt), [0, 0, 1848, 2], 'dt is where the time actually went');
  });
});

test('patch: clearing puts the original method back, one selector or all of them', () => {
  const { api, ctrl } = setup(), { foo, bar } = ctrl;
  for (const sel of ['Mgr:Ctrl.foo', 'Mgr:Ctrl.bar']) api.patch(sel, { replace: '() => "patched"' });
  assert.deepEqual([ctrl.foo(), ctrl.bar()], ['patched', 'patched']);
  assert.deepEqual(api.patch_clear('Mgr:Ctrl.foo').cleared, ['Mgr:Ctrl.foo']);
  assert.deepEqual([ctrl.foo(), ctrl.bar()], ['F', 'patched']);
  api.patch_clear();
  assert.deepEqual([ctrl.foo === foo, ctrl.bar === bar], [true, true]);
});

test('patch([obj, method]): what is not on a node shares the timeline with what is', () => {
  const { api, ctrl, ran } = setup(), service = { load(x) { ctrl.foo(); return x * 2; } };
  class Cmd { execute() { return 'E'; } }
  api.patch('Mgr:Ctrl.foo', { trace: true });
  assert.deepEqual(api.patch([service, 'load'], { trace: true, name: 'service.load' }).ref, 'service.load');
  assert.equal(api.patch([Cmd.prototype, 'execute'], { trace: true }).ref, 'Cmd.execute');
  assert.equal(service.load(4), 8); assert.equal(new Cmd().execute(), 'E');
  assert.deepEqual(api.patch_calls().calls.map((c) => [c.sel, c.i, c.d]), [['service.load', 1, 0], ['Mgr:Ctrl.foo', 2, 1], ['Cmd.execute', 3, 0]]);
  api.patch_clear(); ran.length = 0; service.load(1); assert.equal(api.patch_calls().calls.length, 0); assert.deepEqual(ran, ['foo']);
  assert.ok(!Object.hasOwn(ctrl, '__copse')); assert.equal(new Cmd().execute(), 'E');
});

test('patch([obj, method]): two objects of one class are both patched; a name is not handed to another object', () => {
  const { api } = setup(); class Box { open() { return 1; } } const a = new Box(), b = new Box();
  assert.equal(api.patch([a, 'open'], { replace: () => 10 }).ref, 'Box.open'); assert.equal(api.patch([b, 'open'], { replace: () => 20 }).ref, 'Box.open#2');
  assert.deepEqual([a.open(), b.open()], [10, 20]);
  api.patch([a, 'open'], { name: 'mine', replace: () => 11 });
  assert.equal(api.patch([b, 'open'], { name: 'mine' }).reason, 'name-taken'); assert.equal(a.open(), 11);
  api.patch_clear(); assert.deepEqual([a.open(), b.open(), Object.keys(a)], [1, 1, []]);
  for (const bad of [[null, 'x'], [a], [a, 7], ['str', 'length']]) assert.equal(api.patch(bad, {}).reason, 'bad-selector');
  assert.equal(api.patch([a, 'nope'], {}).reason, 'not-a-method');
});

test('patch: Math.random can be pinned, and comes back', () => {
  const { api } = setup(), real = Math.random;
  assert.equal(api.patch([Math, 'random'], { replace: () => 0.25 }).ref, 'Math.random'); assert.equal(Math.random(), 0.25);
  api.patch_clear(); assert.equal(Math.random, real);
});

test('patch: the same method under two spellings is one patch, and comes off cleanly', () => {
  const { api, ctrl } = setup(), real = ctrl.foo;
  api.patch('Mgr:Ctrl.foo', { replace: () => 1 }); api.patch('Mgr[0]:Ctrl.foo', { replace: () => 2 });
  assert.equal(ctrl.foo(), 2); assert.deepEqual(api.patch_clear().cleared, ['Mgr[0]:Ctrl.foo']); assert.equal(ctrl.foo, real);
});

test('patch: what copse2 itself uses can be patched and traced without looping', () => {
  const { api } = setup(), real = { now: Date.now, push: Array.prototype.push, keys: Object.keys };
  try {
    api.patch([Date, 'now'], { replace: () => 1000 }); assert.equal(Date.now(), 1000);
    api.patch([Date, 'now'], { trace: true }); assert.ok(Date.now() > 1e12);
    api.patch([Array.prototype, 'push'], { trace: true }); const a = []; a.push(5); assert.deepEqual(a, [5]);
    api.patch([Object, 'keys'], { trace: true }); assert.deepEqual(Object.keys({ x: 1 }), ['x']);
    assert.ok(api.patch_calls('Date.now').calls.length >= 1);
    api.patch_clear(); assert.deepEqual([Date.now, Array.prototype.push, Object.keys], [real.now, real.push, real.keys]);
  } finally { Date.now = real.now; Array.prototype.push = real.push; Object.keys = real.keys; }   // eslint-disable-line no-extend-native
});

test('patch: an inherited setter is put back too, and a setter that ignores the write is refused', () => {
  const { api } = setup(), one = () => 1; let m = one;
  const o = Object.create({ get m() { return m; }, set m(v) { m = v; } });
  api.patch([o, 'm'], { replace: () => 2, name: 'o.m' }); assert.equal(o.m(), 2); api.patch_clear(); assert.equal(o.m, one);
  assert.equal(api.patch([{ get m() { return one; }, set m(v) {} }, 'm'], {}).reason, 'unwritable');
});

test('patch: refuses what it would break, and answers instead of throwing', () => {
  const { api } = setup(); class Foo {} function Old() { this.a = 1; } const ns = { Foo, Old };
  assert.equal(api.patch([ns, 'Foo'], { trace: true }).reason, 'not-a-method');
  api.patch([ns, 'Old'], { trace: true }); const made = new ns.Old(); assert.ok(made instanceof Old && made.a === 1);
  assert.equal(api.patch([ns, 'Old'], null).ok, true);
  assert.equal(api.patch([{ get m() { throw new Error('boom'); } }, 'm'], {}).error, 'boom');
  const x = { m() {} }, y = { m() {} }; api.patch([x, 'm'], { name: 7 }); assert.equal(api.patch([y, 'm'], { name: 7 }).reason, 'name-taken');
  api.patch([x, 'm'], { name: 'Mgr:Ctrl.foo' }); assert.equal(api.patch('Mgr:Ctrl.foo', {}).reason, 'name-taken');
  assert.match(api.patch('Mgr._lpos', {}).error, /"Mgr:Node\._lpos"/); assert.match(api.patch(['Math', 'random'], {}).error, /^bad selector/);
});
