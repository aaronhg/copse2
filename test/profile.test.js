// Profiles + the eval context — tested in Node over a fake engine (no browser). Proves: the builtins,
// profile selection by `detect`, helpers that call each other by bare name, the live-checked interface
// card, the ENTER recipe on a game WITH and WITHOUT an intro gate (ClickToPlay), the offline source check,
// function → source serialization, and the driver's eval wrap (child scope, completion value, await).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeContext, installProfiles, card, enterTick, enterBudget, checkProfileSources, describeProfile, evalIn, installTop } from '../src/core/profile.js';
import { profileToInjectable, prebootSources, coercePreboot, resolveProfiles, fnSrc } from '../src/drivers/puppeteer.js';
import { wrap } from '../src/core/wrap.js';
import { makeSamplers } from '../src/core/sampler.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { install } from '../src/cocos/runtime.js';

const rt = { name: (n) => n.name, children: (n) => n.children || [] };
const mkNode = (name, children = [], extra = {}) => {
  const n = { name, children, active: true, emitted: [], emit(t) { this.emitted.push(t); }, ...extra };
  for (const c of children) c.parent = n;
  return n;
};
const fresh = (scene, extra = {}) => { const target = {}; const ctx = makeContext({ rt, root: () => scene, target, ...extra }); return { ctx, target }; };

// ---------- builtins ----------

test('find: path from the scene root, [i] among same-name siblings, null on a miss', () => {
  const a0 = mkNode('Item'), a1 = mkNode('Item');
  const scene = mkNode('Scene', [mkNode('Canvas', [mkNode('List', [a0, a1])])]);
  const { ctx } = fresh(scene);
  assert.equal(ctx.find('Canvas/List/Item'), a0);
  assert.equal(ctx.find('Canvas/List/Item[1]'), a1);
  assert.equal(ctx.find('Canvas/Nope'), null);
  assert.equal(ctx.find('Canvas/List/Item[5]'), null);
});

test('walk: depth-first, stops at the first fn → true and returns that node', () => {
  const deep = mkNode('Deep');
  const scene = mkNode('Scene', [mkNode('A', [mkNode('B', [deep])]), mkNode('C')]);
  const { ctx } = fresh(scene);
  const seen = [];
  assert.equal(ctx.walk((n, d) => { seen.push(`${n.name}@${d}`); return n.name === 'Deep'; }), deep);
  assert.deepEqual(seen, ['Scene@0', 'A@1', 'B@2', 'Deep@3']);
  assert.equal(ctx.walk(() => false), null);
});

test('synthTap: the engine tap when there is one; a bare touch-end only counts when someone listens', () => {
  const btn = mkNode('Btn', [], { hasEventListener: (t) => t === 'touch-end' });
  const scene = mkNode('Scene', [btn, mkNode('Deaf')]);
  assert.equal(fresh(scene).ctx.synthTap('Btn'), 'emit-only', 'bare emit reached a listener — not a guaranteed click');
  assert.deepEqual(btn.emitted, ['touch-end']);
  assert.equal(fresh(scene).ctx.synthTap('Deaf'), false, 'nothing listens → false, not a fake success');
  const pixiLike = mkNode('P', [], { emit(t) { this.emitted.push(t); return false; } });
  assert.equal(fresh(mkNode('S', [pixiLike])).ctx.synthTap('P'), false, 'an EventEmitter-style emit() → false means no listener');
  const tapped = [];
  const { ctx } = fresh(scene, { tapImpl: (n) => { tapped.push(n.name); return true; } });
  assert.equal(ctx.synthTap(btn), true);
  assert.deepEqual(tapped, ['Btn']);
  assert.equal(btn.emitted.length, 1, 'engine tap succeeded → no extra bare emit');
  assert.equal(ctx.synthTap('Missing'), false);
});

test('hook / unhookAll: wraps with the same this, restores own and inherited methods exactly', () => {
  const proto = { play() { return `play:${this.id}`; } };
  const obj = Object.create(proto); obj.id = 7;
  const own = { buy(x) { return x * 2; } };
  const { ctx, target } = fresh(mkNode('S'));
  const seen = [];
  const un = ctx.hook(obj, 'play', function (orig, args) { seen.push(this.id); return orig.apply(this, args) + '!'; });
  ctx.hook(own, 'buy', (orig, args) => orig(...args) + 1);
  assert.equal(obj.play(), 'play:7!');
  assert.equal(own.buy(3), 7);
  assert.deepEqual(seen, [7]);
  assert.equal(un(), true);
  assert.equal(Object.prototype.hasOwnProperty.call(obj, 'play'), false, 'inherited method: the own wrapper is deleted, not left behind');
  assert.equal(ctx.unhookAll(), 1);
  assert.equal(own.buy(3), 6);
  assert.equal(target.__copseHooks.length, 0);
  assert.throws(() => ctx.hook(obj, 'nope', () => {}), /not a function/);
});

test('until: resolves the truthy value (fn or expression string), throws on timeout', async () => {
  const { ctx } = fresh(mkNode('S'));
  let n = 0;
  assert.equal(await ctx.until(() => (++n >= 3 ? 'ready' : 0), 1000, 5), 'ready');
  ctx.flag = 'x';                                         // an expression string sees the context
  assert.equal(await ctx.until("flag === 'x' && 42", 200, 5), 42);
  await assert.rejects(ctx.until(() => false, 30, 5), /not true within 30ms/);
});

// ---------- profiles ----------

const P_FW = {
  kind: 'fw-a',
  detect: '!!globalThis.__fwA',
  helpers: {
    proxy: { sig: 'proxy(name)', doc: 'a model by name', impl: '(n) => globalThis.__fwA.models[n]', check: "proxy('Game')" },
    state: { sig: 'state()', impl: "() => proxy('Game') && proxy('Game').state", check: 'state()' },
    nodeName: { impl: "() => find('Canvas') && find('Canvas').name" },        // a helper using a builtin
  },
};
const P_FALLBACK = { kind: 'plain', helpers: { hello: { impl: "() => 'hi'" } } }; // no detect = applies anywhere

test('installProfiles: the first profile whose detect holds wins; no detect = applies; helpers call each other by bare name', () => {
  const scene = mkNode('Scene', [mkNode('Canvas')]);
  globalThis.__fwA = { models: { Game: { state: 'idle' } } };
  try {
    const { ctx, target } = fresh(scene);
    const r = installProfiles(ctx, [P_FW, P_FALLBACK], target);
    assert.deepEqual(r, { active: 'fw-a', helpers: ['proxy', 'state', 'nodeName'], errors: [] });
    assert.equal(ctx.state(), 'idle');
    assert.equal(ctx.nodeName(), 'Canvas');
    assert.equal(ctx.hello, undefined, 'only the ACTIVE profile contributes');
    assert.deepEqual(describeProfile(target), { profile: 'fw-a', available: ['fw-a', 'plain'], helpers: ['proxy', 'state', 'nodeName'] });
  } finally { delete globalThis.__fwA; }
  const { ctx, target } = fresh(scene);
  assert.equal(installProfiles(ctx, [P_FW, P_FALLBACK], target).active, 'plain', 'detect false → falls through');
  assert.equal(ctx.hello(), 'hi');
});

test('installProfiles: reinstall swaps the helpers; a helper may not shadow a builtin or be a non-identifier', () => {
  const { ctx, target } = fresh(mkNode('S'));
  installProfiles(ctx, [P_FALLBACK], target);
  assert.equal(typeof ctx.hello, 'function');
  const r = installProfiles(ctx, [{ kind: 'bad', helpers: { find: { impl: '() => 1' }, 'not-ok': { impl: '() => 1' }, broken: { impl: '(() =>' }, fine: { impl: '() => 2' } } }], target);
  assert.equal(ctx.hello, undefined, 'the previous profile\'s helpers are removed');
  assert.equal(typeof ctx.find, 'function', 'the builtin survives');
  assert.equal(ctx.fine(), 2);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join('\n'), /find: shadows a builtin/);
  assert.match(r.errors.join('\n'), /not-ok: not a valid identifier/);
  assert.match(r.errors.join('\n'), /broken:/);
  assert.deepEqual(installProfiles(ctx, [], target), { active: null, helpers: [], errors: [] });
  assert.equal(ctx.fine, undefined);
});

test('card: helpers are live-checked — a value ✓ (objects by class name), null/throw ✗; errors and enter listed', () => {
  class AppDataProxy { constructor() { this.state = 'idle'; } }
  globalThis.__fwA = { models: { Game: new AppDataProxy() } };
  try {
    const { ctx, target } = fresh(mkNode('S'));
    installProfiles(ctx, [{ ...P_FW, helpers: { ...P_FW.helpers, gone: { impl: '() => null', check: 'gone()' }, boom: { impl: '() => { throw new Error("x") }', check: 'boom()' } }, enter: { done: "state() === 'idle'", steps: [{ name: 'tapIt', when: 'false', do: '0' }] } }], target);
    const c = ctx.help();
    assert.equal(c.profile, 'fw-a');
    const by = Object.fromEntries(c.helpers.map((h) => [h.name, h]));
    assert.deepEqual(by.proxy.check, { ok: true, value: '<AppDataProxy>' });
    assert.deepEqual(by.state.check, { ok: true, value: '"idle"' });
    assert.equal(by.nodeName.check, undefined, 'no check declared → none run');
    assert.equal(by.gone.check.ok, false);
    assert.match(by.gone.check.error, /gone\(\) → null/);
    assert.deepEqual(by.boom.check, { ok: false, error: 'x' });
    assert.equal(by.proxy.sig, 'proxy(name)');
    assert.ok(c.builtins.some((b) => b.sig.startsWith('until(')));
    assert.deepEqual(c.enter.steps, ['tapIt']);
    assert.deepEqual(card(ctx, target), c, 'help() and card() are the same answer');
  } finally { delete globalThis.__fwA; }
});

// ---------- enter ----------

// A fake game boot: loading → (optional intro gate) → idle. With a gate, the ClickToPlay button shows once
// loading ends and the game stays put until it's tapped; without one, it goes straight to idle.
function fakeGame({ gate }) {
  const g = { phase: 'loading', ticks: 0 };
  const btn = mkNode('ClickToPlay', [], { active: false, emit(t) { if (t === 'touch-end' && this.active) { this.active = false; g.phase = 'idle'; } } });
  const scene = mkNode('Scene', [mkNode('Loading', [mkNode('Intro', [btn])])]);
  g.advance = () => {
    g.ticks++;
    if (g.phase === 'loading' && g.ticks >= 2) { if (gate) { g.phase = 'gate'; btn.active = true; } else g.phase = 'idle'; }
  };
  return { g, btn, scene };
}
const ENTER_PROFILE = {
  kind: 'boot',
  helpers: { phase: { impl: '() => globalThis.__game.phase', check: 'phase()' } },
  enter: {
    done: "phase() === 'idle'",
    steps: [{ name: 'clickToPlay', when: "find('Loading/Intro/ClickToPlay') && find('Loading/Intro/ClickToPlay').active", do: "synthTap('Loading/Intro/ClickToPlay')" }],
    timeout: 5000, interval: 10,
  },
};
// The driver's loop, minus the browser: tick until done, collecting the steps that fired.
const runEnter = (ctx, target, g) => {
  const fired = [];
  for (let i = 0; i < 20; i++) {
    const r = enterTick(ctx, target);
    if (r.noEnter) return { status: 'no-enter', fired };
    if (r.done) return { status: 'done', fired };
    if (r.fired && fired.at(-1) !== r.fired) fired.push(r.fired);
    g.advance();
  }
  return { status: 'timeout', fired };
};

for (const gate of [true, false]) {
  test(`enter: one recipe brings a game ${gate ? 'WITH' : 'WITHOUT'} a ClickToPlay gate to idle`, () => {
    const { g, scene } = fakeGame({ gate });
    globalThis.__game = g;
    try {
      const { ctx, target } = fresh(scene);
      installProfiles(ctx, [ENTER_PROFILE], target);
      const r = runEnter(ctx, target, g);
      assert.equal(r.status, 'done');
      assert.deepEqual(r.fired, gate ? ['clickToPlay'] : [], 'the gate step fires only where there is a gate');
      assert.equal(g.phase, 'idle');
      assert.deepEqual(enterTick(ctx, target), { done: true }, 'already idle → done on the first tick (a reconnect is a no-op)');
    } finally { delete globalThis.__game; }
  });
}

test('enter: no recipe → noEnter; a throwing when/done counts as false; a throwing do is reported', () => {
  const { ctx, target } = fresh(mkNode('S'));
  installProfiles(ctx, [P_FALLBACK], target);
  assert.deepEqual(enterTick(ctx, target), { noEnter: true });
  assert.equal(enterBudget(target), null);
  installProfiles(ctx, [{ kind: 'x', enter: { done: 'notYet()', steps: [{ name: 'a', when: 'boom()', do: '0' }, { name: 'b', when: 'true', do: 'nope()' }] } }], target);
  const r = enterTick(ctx, target);
  assert.equal(r.done, false);
  assert.equal(r.fired, 'b');
  assert.match(r.error, /nope/);
  assert.deepEqual(enterBudget(target), { timeout: 60000, interval: 600 });
});

// ---------- offline check + serialization ----------

test('checkProfileSources: compiles every source without running it; names what is wrong', () => {
  assert.deepEqual(checkProfileSources(ENTER_PROFILE), []);
  assert.deepEqual(checkProfileSources(P_FW), []);
  let ran = false; globalThis.__ranCheck = () => { ran = true; };
  try { assert.deepEqual(checkProfileSources({ kind: 'k', detect: '__ranCheck()' }), []); } finally { delete globalThis.__ranCheck; }
  assert.equal(ran, false, 'compile only — never executes page code in Node');
  const errs = checkProfileSources({ kind: 'k', detect: '(', helpers: { help: { impl: '() => 1' }, x: {} }, enter: { steps: [{ name: 's', when: 'true' }] } });
  assert.match(errs.join('\n'), /k\.detect:/);
  assert.match(errs.join('\n'), /help: shadows a builtin/);
  assert.match(errs.join('\n'), /x: no impl/);
  assert.match(errs.join('\n'), /needs a `done`/);
  assert.match(errs.join('\n'), /needs `when` and `do`/);
  assert.match(checkProfileSources({}).join('\n'), /non-empty string `kind`/);
});

test('profileToInjectable: closure-free functions become source; strings pass through; the result installs', () => {
  const p = profileToInjectable({
    kind: 'fn',
    detect: () => true,
    helpers: { twice: (x) => x * 2, plusOne: { impl: (x) => twice(x) + 1, check: () => plusOne(1) }, s: '() => "str"' }, // eslint-disable-line no-undef
    enter: { done: () => true, steps: [{ name: 'n', when: () => false, do: () => 0 }] },
  });
  assert.equal(typeof p.detect, 'string');
  assert.equal(typeof p.helpers.twice.impl, 'string');
  assert.equal(p.helpers.s.impl, '() => "str"');
  assert.deepEqual(checkProfileSources(p), []);
  const { ctx, target } = fresh(mkNode('S'));
  assert.equal(installProfiles(ctx, [JSON.parse(JSON.stringify(p))], target).active, 'fn', 'survives the JSON (CDP) boundary');
  assert.equal(ctx.plusOne(4), 9);
  assert.deepEqual(ctx.help().helpers.find((h) => h.name === 'plusOne').check, { ok: true, value: '3' });
  assert.deepEqual(enterTick(ctx, target), { done: true });
});

// ---------- the in-page bridge + the driver's eval wrap ----------

test('the cocos bridge exposes ctx / installProfiles / help / enterTick / enterBudget', () => {
  const scene = { name: 'Scene', children: [{ name: 'Canvas', children: [] }] };
  const cc = { Button: class {}, UITransform: class {}, Camera: class {}, Vec2: class {}, Vec3: class {}, BlockInputEvents: class {}, director: { getScene: () => scene, root: {} } };
  const win = {};
  const api = install(cc, win);
  assert.equal(win.__copse, api);
  assert.equal(api.ctx.find('Canvas'), scene.children[0]);
  assert.equal(api.installProfiles([P_FALLBACK]).active, 'plain');
  assert.equal(api.ctx.hello(), 'hi');
  assert.equal(api.help().profile, 'plain');
  assert.deepEqual(api.enterTick(), { noEnter: true });
  assert.equal(api.enterBudget(), null);
});

// Mirrors the wrap in drivers/puppeteer.js (cp.eval → evalRaw → run). Kept textually identical on purpose:
// the driver's function is serialized into the page, so it can't import a shared helper.
const driverRun = (src) => (0, eval)('with (Object.create((window.__copse && window.__copse.ctx) || null)) {\n' + src + '\n}');
const driverEval = (code) => {
  if (!/\bawait\b/.test(code)) return driverRun(code);
  try { return driverRun('(async()=>{ return (' + code + '\n); })()'); }
  catch (e) { if (e instanceof SyntaxError) return driverRun('(async()=>{ ' + code + '\n})()'); throw e; }
};

test('eval wrap: helpers + builtins are bare names, the completion value comes back, await works, globals still reach', async () => {
  const { ctx, target } = fresh(mkNode('Scene', [mkNode('Canvas')]));
  installProfiles(ctx, [{ kind: 'k', helpers: { state: { impl: "() => 'idle'" } } }], target);
  globalThis.window = { __copse: { ctx } };
  try {
    assert.equal(driverEval('state()'), 'idle');
    assert.equal(driverEval("const a = state(); a + '!'"), 'idle!', 'multi-statement: the last expression is the value');
    assert.equal(driverEval("find('Canvas').name"), 'Canvas');
    assert.equal(await driverEval("await until(() => state() === 'idle', 100, 5)"), true);
    assert.equal(await driverEval("await sleep(1); return state()"), 'idle', 'statement body falls back to a block IIFE');
    assert.equal(driverEval('typeof Math.max'), 'function', 'real globals resolve through the with scope');
  } finally { delete globalThis.window; }
});

test('eval wrap: an assignment to a helper name stays in THAT eval — the next eval still has the helper', () => {
  const { ctx, target } = fresh(mkNode('S'));
  installProfiles(ctx, [{ kind: 'k', helpers: { state: { impl: "() => 'idle'" } } }], target);
  globalThis.window = { __copse: { ctx } };
  try {
    assert.equal(driverEval("var state = 'clobbered'; state"), 'clobbered');
    assert.equal(driverEval('find = null; 1'), 1);
    assert.equal(driverEval('state()'), 'idle', 'the helper survived');
    assert.equal(typeof ctx.find, 'function', 'the builtin survived');
    assert.equal(driverEval('1 + 1'), 2);
  } finally { delete globalThis.window; delete globalThis.state; }
  // evalIn (enter steps, checks) scopes the same way
  assert.equal(evalIn(ctx, "(state = 0, 'ok')"), 'ok');
  assert.equal(ctx.state(), 'idle');
});

// ---------- late detection (the framework comes up after inject) ----------

test('late detect: no profile at install → enter waits (pending), then the profile applies on a later tick / help() / eval', () => {
  const realNow = Date.now; let now = 1_000_000; Date.now = () => now;
  try {
    const { ctx, target } = fresh(mkNode('S'));
    const list = [{ kind: 'late', detect: '!!globalThis.__lateFw', helpers: { v: { impl: '() => globalThis.__lateFw.v', check: 'v()' } }, enter: { done: 'v() === 2', steps: [{ name: 'bump', when: 'v() === 1', do: 'globalThis.__lateFw.v = 2' }], timeout: 5000, interval: 50 } }];
    assert.equal(installProfiles(ctx, list, target).active, null);
    assert.deepEqual(enterTick(ctx, target), { done: false, pending: 'detect' });
    assert.deepEqual(enterBudget(target), { pending: true, timeout: 10000, interval: 300 });
    assert.match(ctx.help().note, /no profile detected.*still re-checking/);
    now += 4000;
    globalThis.__lateFw = { v: 1 };                                   // the framework comes up
    assert.deepEqual(enterTick(ctx, target), { done: false, fired: 'bump' });
    assert.deepEqual(enterBudget(target), { timeout: 5000, interval: 50 }, 'now the recipe\'s own budget');
    assert.deepEqual(enterTick(ctx, target), { done: true });
    assert.equal(ctx.help().profile, 'late');
    assert.equal(ctx.v(), 2, 'the helper is in scope once detected');
  } finally { Date.now = realNow; delete globalThis.__lateFw; }
});

test('never detects: after the detect wait, enter reports noProfile (not a silent no-enter); detectWait raises it', () => {
  const realNow = Date.now; let now = 2_000_000; Date.now = () => now;
  try {
    const { ctx, target } = fresh(mkNode('S'));
    installProfiles(ctx, [{ kind: 'a', detect: 'false' }, { kind: 'b', detect: 'false', detectWait: 30000 }], target);
    now += 15000;
    assert.deepEqual(enterTick(ctx, target), { done: false, pending: 'detect' }, 'b asked for 30s');
    now += 16000;
    assert.deepEqual(enterTick(ctx, target), { noProfile: true, kinds: ['a', 'b'] });
    assert.deepEqual(enterBudget(target), { pending: true, timeout: 0, interval: 300 });
    assert.doesNotMatch(ctx.help().note, /still re-checking/);
    installProfiles(ctx, [], target);
    assert.deepEqual(enterTick(ctx, target), { noEnter: true }, 'no profiles at all → nothing to wait for');
    assert.equal(enterBudget(target), null);
  } finally { Date.now = realNow; }
});

test('a fresh install (a reboot) restarts the detect clock; a re-selection keeps it', () => {
  const realNow = Date.now; let now = 3_000_000; Date.now = () => now;
  try {
    const { ctx, target } = fresh(mkNode('S'));
    const list = [{ kind: 'a', detect: 'false' }];
    installProfiles(ctx, list, target);
    now += 6000;
    ctx.help();                                                       // re-selection with the same list
    assert.equal(enterBudget(target).timeout, 4000, 'clock kept');
    installProfiles(ctx, [...list], target);                         // the driver re-installs after a navigation
    assert.equal(enterBudget(target).timeout, 10000, 'clock restarted');
  } finally { Date.now = realNow; }
});

// ---------- sample / sampled / unsample in the eval context ----------

test('sample in the eval context: expression strings see helpers; samplers outlive a ctx rebuild; builtins can\'t be shadowed', () => {
  const scene = mkNode('S');
  const { ctx, target } = fresh(scene);
  installProfiles(ctx, [{ kind: 'k', helpers: { phase: { impl: '() => globalThis.__ph' } } }], target);
  globalThis.__ph = 'idle';
  try {
    assert.equal(ctx.sample('ph', 'phase()', { every: 'pull' }).ok, true);   // a string → compiled with the context
    globalThis.__ph = 'playing';
    assert.deepEqual(ctx.sampled('ph', { consume: true }).rows.map((r) => r.v), ['playing']);
    // a rebuilt context on the same target (what a re-install does) still sees the sampler
    const ctx2 = makeContext({ rt, root: () => scene, target });
    globalThis.__ph = 'idle';
    assert.deepEqual(ctx2.sampled('ph', { consume: true }).rows.map((r) => r.v), ['idle']);
    assert.deepEqual(ctx2.unsample('ph'), { ok: true, stopped: ['ph'] });
    assert.equal(ctx.sampled('ph').ok, false);
    // a string startOn is a condition, compiled the same way
    assert.equal(ctx.sample('c', '1', { every: 'pull', startOn: "phase() === 'playing'" }).state, 'armed');
    ctx.unsample();
  } finally { delete globalThis.__ph; }
  const names = ctx.help().builtins.map((b) => b.sig.split('(')[0]);
  for (const n of ['sample', 'sampled', 'unsample']) assert.ok(names.includes(n), `card lists ${n}`);
  const r = installProfiles(ctx, [{ kind: 'bad', helpers: { sample: { impl: '() => 1' } } }], target);
  assert.match(r.errors.join('\n'), /sample: shadows a builtin/);
});

// ---------- the outer page: top helpers ----------


test('installTop: helpers compiled with the DOM builtins in scope; live-checked card; reserved names refused', async () => {
  const btn = { id: 'ok', textContent: 'OK', getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40 }) };
  const fakeDoc = { querySelector: (s) => (s === '#ok' ? btn : null), querySelectorAll: (s) => (s === 'button' ? [btn] : []) };
  const saved = { document: globalThis.document, location: globalThis.location };
  globalThis.document = fakeDoc; globalThis.location = { href: 'https://lobby.example/play' };
  try {
    const r = installTop({ kind: 'k', helpers: {
      okBtn: { sig: 'okBtn()', impl: "() => $('#ok')", check: 'okBtn()' },
      okAt: { impl: "() => rect(okBtn())" },                     // a top helper using another + a builtin
      gone: { impl: "() => $('#nope')", check: 'gone()' },
      $: { impl: '() => 1' },
    } });
    assert.deepEqual(r.helpers, ['okBtn', 'okAt', 'gone']);
    assert.match(r.errors.join('\n'), /\$: shadows a top builtin/);
    const T = globalThis.__copseTop;
    assert.equal(T.kind, 'k');
    assert.deepEqual(T.ctx.okAt(), { x: 10, y: 20, w: 100, h: 40, cx: 60, cy: 40 }, 'rect gives the centre a real click would use');
    assert.equal(T.ctx.$$('button').length, 1);
    assert.equal(await T.ctx.until(() => T.ctx.okBtn(), 100, 5), btn);
    const c = T.card();
    assert.equal(c.url, 'https://lobby.example/play');
    const by = Object.fromEntries(c.helpers.map((h) => [h.name, h]));
    assert.equal(by.okBtn.check.ok, true);
    assert.equal(by.gone.check.ok, false);
    assert.equal(by.$.check.error, 'not installed');
    assert.ok(c.builtins.includes('rect(elOrSelector)'));
    // reinstall replaces the set
    installTop({ kind: 'k2', helpers: { only: { impl: '() => 2' } } });
    assert.equal(globalThis.__copseTop.kind, 'k2');
    assert.equal(globalThis.__copseTop.ctx.okBtn, undefined);
  } finally { globalThis.document = saved.document; globalThis.location = saved.location; delete globalThis.__copseTop; }
});

test('installTop is self-contained (the driver serializes it into another frame by source)', () => {
  // eslint-disable-next-line no-new-func
  const rebuilt = new Function('return (' + installTop.toString() + ')')();
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  try { assert.deepEqual(rebuilt({ kind: 'x', helpers: { a: { impl: '() => 1' } } }), { kind: 'x', helpers: ['a'], errors: [] }); }
  finally { delete globalThis.document; delete globalThis.__copseTop; }
});

test('checkProfileSources covers top helpers; profileToInjectable converts top helper functions', () => {
  const errs = checkProfileSources({ kind: 'k', top: { helpers: { rect: { impl: '() => 1' }, bad: { impl: '(' }, ok: { impl: "() => $('#x')", check: 'ok()' } } } });
  assert.match(errs.join('\n'), /top\.rect: shadows a top builtin/);
  assert.match(errs.join('\n'), /top\.bad\.impl/);
  assert.equal(errs.length, 2);
  const p = profileToInjectable({ kind: 'k', top: { helpers: { f: () => 1, g: { impl: () => 2, check: () => g() } } } }); // eslint-disable-line no-undef
  assert.equal(typeof p.top.helpers.f.impl, 'string');
  assert.equal(typeof p.top.helpers.g.check, 'string');
  assert.deepEqual(checkProfileSources(p), []);
});

// ---------- preboot ----------


// run a generated preboot script in a fake page: `location.href` + a fresh `window`
const runPreboot = (code, href) => {
  const win = {};
  // eslint-disable-next-line no-new-func
  new Function('window', 'location', code)(win, { href });
  return win;
};

test('prebootSources: self-guarded by match, records {ran,url} or {error}, never throws into the page', () => {
  const [a, b, c] = prebootSources([{ kind: 'acme', preboot: {
    lang: { match: '[?&]game=', src: 'window.forced = "en";' },
    boom: 'throw new Error("nope")',
    fn: () => { window.fromFn = 1; },   // eslint-disable-line no-undef
  } }]);
  assert.deepEqual([a.name, b.name, c.name], ['acme.lang', 'acme.boom', 'acme.fn']);
  const game = runPreboot(a.code, 'https://g.example/?game=abc');
  assert.equal(game.forced, 'en');
  assert.equal(game.__copsePreboot['acme.lang'].url, 'https://g.example/?game=abc');
  const lobby = runPreboot(a.code, 'https://lobby.example/');
  assert.equal(lobby.forced, undefined, 'match did not fit → did not run');
  assert.equal(lobby.__copsePreboot['acme.lang'], undefined);
  const w = runPreboot(b.code, 'x');
  assert.deepEqual(w.__copsePreboot['acme.boom'], { error: 'nope' });
  assert.equal(runPreboot(c.code, 'x').fromFn, 1, 'a closure-free function becomes source');
});

test('coercePreboot: object as-is, a .js path becomes {file: text}, anything else is one inline script; broken input fails loud', () => {
  assert.deepEqual(coercePreboot({ a: 'x = 1' }), { a: 'x = 1' });
  assert.deepEqual(coercePreboot('window.x = 1'), { inline: 'window.x = 1' });
  assert.deepEqual(coercePreboot(null), {});
  const dir = mkdtempSync(join(tmpdir(), 'copse-pb-'));
  const ok = join(dir, 'early.js'); writeFileSync(ok, 'window.__early = 1;');
  assert.deepEqual(coercePreboot(ok), { early: 'window.__early = 1;' });
  assert.throws(() => coercePreboot(join(dir, 'typo.js')), /preboot file not found/, 'a path-looking string that does not exist is a typo, not inline source');
  const mod = join(dir, 'mod.mjs'); writeFileSync(mod, "import x from 'y'; window.z = x;");
  assert.throws(() => coercePreboot(mod), /does not compile/, 'an ES module cannot be a preboot script');
  assert.throws(() => coercePreboot({ bad: 'if (' }), /preboot bad does not compile/);
  assert.throws(() => coercePreboot({ re: { match: '(', src: '1' } }), /match is not a valid regex/);
  assert.equal(prebootSources([{ kind: 'session', preboot: { inline: 'window.y = 2' } }])[0].name, 'session.inline');
});

test('checkProfileSources: preboot must compile as statements and its match must be a valid regex', () => {
  assert.deepEqual(checkProfileSources({ kind: 'k', preboot: { a: 'window.x = 1; if (x) { y() }', b: { match: '[?&]game=', src: 'z()' } } }), []);
  const errs = checkProfileSources({ kind: 'k', preboot: { bad: 'if (', re: { match: '(', src: '1' }, none: { match: 'x' } } });
  assert.match(errs.join('\n'), /preboot\.bad:/);
  assert.match(errs.join('\n'), /preboot\.re\.match:/);
  assert.match(errs.join('\n'), /preboot\.none: needs a source string/);
});


// ---------- review fixes (2026-12) ----------

test('wrap / hook: stacked layers can be removed in any order — no wrapper is left behind', () => {
  const run = (order) => {
    const calls = []; const obj = { m() { calls.push('orig'); return 'r'; } };
    const un = {
      A: wrap(obj, 'm', function (o, a) { calls.push('A'); return o.apply(this, a); }),
      B: wrap(obj, 'm', function (o, a) { calls.push('B'); return o.apply(this, a); }),
      C: wrap(obj, 'm', function (o, a) { calls.push('C'); return o.apply(this, a); }),
    };
    const seen = [];
    for (const k of order) { assert.equal(un[k](), true); assert.equal(un[k](), false, 'a second unwrap is a no-op'); calls.length = 0; obj.m(); seen.push(calls.join('')); }
    return { seen, own: Object.prototype.hasOwnProperty.call(obj, 'm'), fn: obj.m };
  };
  assert.deepEqual(run(['A', 'B', 'C']).seen, ['CBorig', 'Corig', 'orig'], 'bottom first: the removed layers turn transparent at once');
  assert.deepEqual(run(['B', 'C', 'A']).seen, ['CAorig', 'Aorig', 'orig'], 'middle first');
  assert.deepEqual(run(['C', 'A', 'B']).seen, ['BAorig', 'Borig', 'orig']);
  const last = run(['A', 'C', 'B']);
  assert.equal(last.own, true, 'an own method is put back as an own property');
  assert.equal(last.fn.name, 'm', 'the ORIGINAL function is back, not a transparent wrapper');
  // an inherited method: the own wrapper is deleted, the prototype's resolves again
  const proto = { m() { return 'p'; } }; const o = Object.create(proto);
  const u1 = wrap(o, 'm', (orig) => 'w1'); const u2 = wrap(o, 'm', (orig) => 'w2');
  u1(); u2();
  assert.equal(Object.prototype.hasOwnProperty.call(o, 'm'), false);
  assert.equal(o.m(), 'p');
});

test('hook(A), hook(B), unhook(A), unhookAll() → A never runs again (the reproduced leak)', () => {
  const { ctx } = fresh(mkNode('S'));
  const calls = []; const obj = { m() { calls.push('orig'); } };
  const unA = ctx.hook(obj, 'm', function (o, a) { calls.push('A'); return o.apply(this, a); });
  ctx.hook(obj, 'm', function (o, a) { calls.push('B'); return o.apply(this, a); });
  assert.equal(unA(), true);
  assert.equal(ctx.unhookAll(), 1, 'only B was still live');
  obj.m();
  assert.deepEqual(calls, ['orig']);
  assert.equal(Object.prototype.hasOwnProperty.call(obj, 'm') && obj.m.name, 'm');
});

test('a sampler startOn and a hook on the same method coexist and both come off cleanly', () => {
  const { ctx } = fresh(mkNode('S'));
  const calls = []; const view = { show() { calls.push('show'); } };
  ctx.sample('s', () => 1, { every: 'pull', startOn: [view, 'show'] });
  const un = ctx.hook(view, 'show', function (o, a) { calls.push('hook'); return o.apply(this, a); });
  view.show();                                                    // starts the sampler (its layer unwraps) — the hook stays
  assert.equal(ctx.sampled('s').state, 'running');
  view.show();
  assert.deepEqual(calls, ['hook', 'show', 'hook', 'show']);
  un(); calls.length = 0; view.show();
  assert.deepEqual(calls, ['show'], 'both layers gone, the original runs alone');
  assert.equal(view.show.name, 'show');
  ctx.unsample();
});

test('detect is retried only during the detect wait — afterwards eval / help() stop paying for it', () => {
  const realNow = Date.now; let now = 5_000_000; Date.now = () => now;
  let n = 0; globalThis.__cnt = () => { n++; return false; };
  try {
    const { ctx, target } = fresh(mkNode('S'));
    installProfiles(ctx, [{ kind: 'k', detect: '__cnt()' }], target);
    const atInstall = n;
    now += 3000; ctx.help(); assert.equal(n, atInstall + 1, 'within the wait: help() re-detects once');
    now += 60000; const before = n; ctx.help(); ctx.help(); enterTick(ctx, target);
    assert.equal(n, before, 'past the wait: no more detect calls');
  } finally { Date.now = realNow; delete globalThis.__cnt; }
});

test('object-method shorthand in a profile works (fnSrc turns it into a function expression)', () => {
  assert.equal(fnSrc(function f(a) { return a; }).startsWith('function f'), true);
  assert.equal(fnSrc((a) => a), '(a) => a');
  const p = profileToInjectable({ kind: 'm', helpers: { model(name) { return 'm:' + name; }, async later(x) { return x; }, *gen() { yield 1; } }, detect() { return true; } });
  assert.match(p.helpers.model.impl, /^function model\(name\)/);
  assert.match(p.helpers.later.impl, /^async function later\(x\)/);
  assert.match(p.helpers.gen.impl, /^function\* gen\(\)/);
  assert.deepEqual(checkProfileSources(p), []);
  const { ctx, target } = fresh(mkNode('S'));
  const r = installProfiles(ctx, [JSON.parse(JSON.stringify(p))], target);
  assert.deepEqual(r.errors, []);
  assert.equal(ctx.model('x'), 'm:x');
  assert.deepEqual([...ctx.gen()], [1]);
});

test('a broken profile file fails loud with its path (it used to be silently dropped)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'copse-prof-'));
  const bad = join(dir, 'broken.mjs'); writeFileSync(bad, 'export default [{ kind: "x", detect: "1" ');
  await assert.rejects(resolveProfiles({ profiles: [bad] }), (e) => /profile file failed to load/.test(e.message) && e.message.includes(bad));
  await assert.rejects(resolveProfiles({ profiles: [join(dir, 'missing.mjs')] }), /profile file not found/);
});

test('installTop with no helpers still provides the DOM builtins (frame:"top" without a top profile)', () => {
  globalThis.document = { querySelector: () => ({ getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }) }), querySelectorAll: () => [] };
  try {
    const r = installTop({ kind: null, key: '|', helpers: {} });
    assert.deepEqual(r.helpers, []);
    const T = globalThis.__copseTop;
    assert.equal(T.key, '|', 'the installed set is keyed, so the driver knows when to reinstall');
    assert.equal(typeof T.ctx.$, 'function');
    assert.deepEqual(T.ctx.rect('#x'), { x: 0, y: 0, w: 10, h: 10, cx: 5, cy: 5 });
  } finally { delete globalThis.document; delete globalThis.__copseTop; }
});
