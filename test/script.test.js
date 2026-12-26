// The deterministic script runner, tested in Node over a fake Driver — no engine, no
// browser, no LLM. Proves: subset-match semantics (primitives/objects/array-contains +
// mismatch paths), the default ok/errors judgment, expect-overrides-gate, sleep,
// stop-on-first-fail vs continueOnFail, and the {step, result} report shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, runScripts, subsetMatch } from '../src/script.js';

// A fake Driver: eval answers from a table keyed by the expression (mirrors test/mcp.test.js's fakeCp).
// `errs[expr]` attaches console errors the way the real driver does for anything logged during an eval.
function fakeDriver(overrides = {}, table = {}, errs = {}) {
  const T = { "state()": 'idle', "proxy('AppDataProxy').score": 100, 'act()': true, ...table };
  return {
    calls: [],
    eval(expr, o) {
      this.calls.push(['eval', expr, o]);
      const r = expr in T ? { ok: true, value: T[expr] } : { ok: false, error: `ReferenceError: ${expr} is not defined` };
      if (errs[expr]) r.errors = errs[expr];
      return r;
    },
    logs(since = 0) { if (typeof since === 'number') this.calls.push(['logs', since]); return []; },   // {level} is the runner looking for errors, not a step
    ...overrides,
  };
}

// ---------- subsetMatch ----------

test('subsetMatch: primitives ===, object subset, extra actual keys ignored', () => {
  assert.equal(subsetMatch(1, 1), null);
  assert.equal(subsetMatch({ ok: true }, { ok: true, value: 7, extra: 'x' }), null);
  const m = subsetMatch({ value: '100' }, { ok: true, value: '95' });
  assert.deepEqual(m, { path: 'value', expected: '100', actual: '95' });
});

test('subsetMatch: arrays are CONTAINS — each expected element matches SOME actual element', () => {
  const actual = { changed: { activated: [{ ref: 'A' }, { ref: 'B', label: 'hi' }] } };
  assert.equal(subsetMatch({ changed: { activated: [{ ref: 'B' }] } }, actual), null);
  const m = subsetMatch({ changed: { activated: [{ ref: 'C' }] } }, actual);
  assert.equal(m.path, 'changed.activated[0]');
  assert.deepEqual(m.expected, { ref: 'C' });
});

test('subsetMatch: type mismatches fail with a path', () => {
  assert.ok(subsetMatch([1], { a: 1 }));            // expected array, actual object
  assert.ok(subsetMatch({ a: 1 }, null));           // expected object, actual null
  assert.equal(subsetMatch(null, null), null);      // null === null
  assert.ok(subsetMatch({ a: { b: 2 } }, { a: { b: 3 } }).path === 'a.b');
});

// ---------- runScript ----------

test('a green flow: expects hold, per-step {step, ok, ms}; eval auto-captures its value', async () => {
  const d = fakeDriver();
  const r = await runScript(d, {
    name: 'one-round',
    steps: [
      { op: 'eval', expr: 'state()', expect: { value: 'idle' } },
      { op: 'eval', expr: 'act()', expect: { ok: true } },
      { op: 'eval', expr: "proxy('AppDataProxy').score", expect: { value: 100 }, timeout: '90s' },
    ],
  });
  assert.equal(r.pass, true);
  assert.equal(r.name, 'one-round');
  assert.equal(r.failedAt, undefined);
  assert.equal(r.steps.length, 3);
  for (const s of r.steps) { assert.equal(s.ok, true); assert.equal(typeof s.ms, 'number'); }
  assert.deepEqual(r.steps[0].result, { ok: true, value: 'idle' });   // eval → auto-captured
  assert.deepEqual(d.calls[2], ['eval', "proxy('AppDataProxy').score", { timeout: '90s' }]); // timeout passes through
  assert.deepEqual(d.calls[0], ['eval', 'state()', {}]);
  const f = fakeDriver({}, { "rect('#ok')": { cx: 1 } });
  await runScript(f, { steps: [{ op: 'eval', expr: "rect('#ok')", frame: 'top' }] });
  assert.deepEqual(f.calls[0], ['eval', "rect('#ok')", { frame: 'top' }], 'a step\'s frame reaches the driver');
});

test('capture: eval auto-captures on green; capture:false opts out; logs captures only with capture:true', async () => {
  const d = fakeDriver();
  const r = await runScript(d, {
    steps: [
      { op: 'eval', expr: 'state()' },
      { op: 'eval', expr: 'state()', capture: false },
      { op: 'logs' },
      { op: 'logs', capture: true },
    ],
  });
  assert.equal(r.pass, true);
  assert.deepEqual(r.steps[0].result, { ok: true, value: 'idle' });
  assert.equal(r.steps[1].result, undefined);
  assert.equal(r.steps[2].result, undefined);
  assert.deepEqual(r.steps[3].result, []);
});

test('a mismatch fails the step with a path, carries the full result, and stops the run', async () => {
  const d = fakeDriver();
  const r = await runScript(d, {
    steps: [
      { op: 'eval', expr: 'state()', expect: { value: 'paused' } },
      { op: 'eval', expr: 'act()' },
    ],
  });
  assert.equal(r.pass, false);
  assert.equal(r.failedAt, 0);
  assert.equal(r.steps.length, 1);                       // stopped — act never ran
  assert.deepEqual(r.steps[0].mismatch, { path: 'value', expected: 'paused', actual: 'idle' });
  assert.deepEqual(r.steps[0].result, { ok: true, value: 'idle' });
  assert.equal(d.calls.length, 1);
});

test('continueOnFail runs every step; failedAt is the FIRST failure', async () => {
  const d = fakeDriver();
  const r = await runScript(d, {
    continueOnFail: true,
    steps: [
      { op: 'eval', expr: 'state()', expect: { value: 'wrong' } },
      { op: 'eval', expr: 'state()', expect: { value: 'idle' } },
      { op: 'eval', expr: 'state()', expect: { value: 'also-wrong' } },
    ],
  });
  assert.equal(r.pass, false);
  assert.equal(r.failedAt, 0);
  assert.equal(r.steps.length, 3);
  assert.deepEqual(r.steps.map((s) => s.ok), [false, true, false]);
});

test('no expect: an eval that threw in-page (ok:false) fails; a driver throw is captured as a fail', async () => {
  const good = await runScript(fakeDriver(), { steps: [{ op: 'eval', expr: 'state()' }] });
  assert.equal(good.pass, true);
  const bad = await runScript(fakeDriver(), { steps: [{ op: 'eval', expr: 'typo()' }] });
  assert.equal(bad.pass, false);
  assert.match(bad.steps[0].result.error, /typo/);
  const threw = await runScript(fakeDriver({ eval() { throw new Error('kaboom'); } }), { steps: [{ op: 'eval', expr: 'x' }] });
  assert.equal(threw.pass, false);
  assert.equal(threw.steps[0].result.reason, 'threw');
  assert.match(threw.steps[0].result.error, /kaboom/);
});

test('a thrown step keeps the driver error CLASS, not just its sentence', async () => {
  // The runner stops at the first failed step and has no retry, so "the game was still booting" and "your
  // selector is wrong" must be distinguishable as DATA. Prose is unusable here — nobody should have to
  // regex an error sentence to decide whether a rerun is worth it.
  const boom = (recoverable, code) => Object.assign(new Error('nope'), { copse: true, recoverable, code });
  const r1 = await runScript({ eval: async () => { throw boom(true, 'init-pending'); } }, { steps: [{ op: 'eval', expr: 'x' }] });
  assert.equal(r1.steps[0].result.recoverable, true);
  assert.equal(r1.steps[0].result.code, 'init-pending');

  const r2 = await runScript({ eval: async () => { throw boom(false, 'op-timeout'); } }, { steps: [{ op: 'eval', expr: 'x' }] });
  assert.equal(r2.steps[0].result.code, 'op-timeout');
  // absent, not `false` — a plain error carries no claim either way, and inventing one would be a lie
  assert.equal('recoverable' in r2.steps[0].result, false);

  const plain = await runScript({ eval: async () => { throw new Error('kaboom'); } }, { steps: [{ op: 'eval', expr: 'x' }] });
  assert.equal('recoverable' in plain.steps[0].result, false);
  assert.equal('code' in plain.steps[0].result, false);
});

test('errors gate: result.errors fails even a matching expect; allowErrors or an explicit errors expect opts out', async () => {
  const d = fakeDriver({}, {}, { 'act()': [{ level: 'error', text: 'TypeError: boom' }] });
  const gated = await runScript(d, { steps: [{ op: 'eval', expr: 'act()', expect: { ok: true } }] });
  assert.equal(gated.pass, false);
  assert.equal(gated.steps[0].gate, 'errors');
  const allowed = await runScript(d, { steps: [{ op: 'eval', expr: 'act()', allowErrors: true }] });
  assert.equal(allowed.pass, true);
  const asserted = await runScript(d, { steps: [{ op: 'eval', expr: 'act()', expect: { errors: [{ text: 'TypeError: boom' }] } }] });
  assert.equal(asserted.pass, true);                     // explicitly asserting the error IS the test
});

test('errors gate: ignoreErrors drops matching background noise (step or script level); a non-matching error still fails', async () => {
  const sse = { level: 'error', text: 'EventSource\'s response has a MIME type ("text/plain")… Aborting the connection.' };
  const d = fakeDriver({}, {}, { 'act()': [sse] });
  const step = (extra = {}) => ({ op: 'eval', expr: 'act()', ...extra });
  assert.equal((await runScript(d, { steps: [step()] })).steps[0].gate, 'errors');          // unfiltered → gates
  assert.equal((await runScript(d, { steps: [step({ ignoreErrors: 'EventSource|MIME type' })] })).pass, true);
  assert.equal((await runScript(d, { ignoreErrors: ['EventSource'], steps: [step()] })).pass, true); // script level
  const d2 = fakeDriver({}, {}, { 'act()': [{ level: 'pageerror', text: 'TypeError: boom' }] });
  assert.equal((await runScript(d2, { steps: [step({ ignoreErrors: 'EventSource' })] })).steps[0].gate, 'errors');
});

test("errorGate:'uncaught' tolerates a console.error but still fails on a real throw; 'off' disables the gate", async () => {
  const consoleErr = { level: 'error', text: '[GameLog] a recoverable warning logged via console.error' };
  const thrown = { level: 'pageerror', text: 'TypeError: cannot read x of undefined' };
  const withErrs = (errs) => fakeDriver({}, {}, { 'act()': errs });
  const step = (g) => ({ op: 'eval', expr: 'act()', errorGate: g });
  assert.equal((await runScript(withErrs([consoleErr]), { steps: [step('uncaught')] })).pass, true);
  assert.equal((await runScript(withErrs([thrown]), { steps: [step('uncaught')] })).steps[0].gate, 'errors');
  assert.equal((await runScript(withErrs([thrown]), { steps: [step('off')] })).pass, true);
});

test('sleep waits and passes; unknown / driver-unsupported ops fail loud', async () => {
  const d = fakeDriver();
  const t0 = Date.now();
  const slept = await runScript(d, { steps: [{ op: 'sleep', ms: 30 }, { op: 'eval', expr: 'state()' }] });
  assert.equal(slept.pass, true);
  assert.ok(Date.now() - t0 >= 25, 'actually slept');
  for (const op of ['frobnicate', 'press', 'get', 'pmGet']) {   // removed ops are unknown now, not silently mapped
    const r = await runScript(d, { steps: [{ op }] });
    assert.equal(r.pass, false);
    assert.equal(r.steps[0].result.reason, 'unknown-op');
  }
  const unsupported = await runScript({ eval: d.eval.bind(d) }, { steps: [{ op: 'screenshot' }] });
  assert.equal(unsupported.pass, false);
  assert.equal(unsupported.steps[0].result.reason, 'unsupported-op');
});

test('input.click / input.touch / input.key / viewport steps reach the driver with their targets', async () => {
  const calls = [];
  const d = { inputClick: (t, o) => (calls.push(['c', t, o]), { ok: true }), inputTouch: (t, o) => (calls.push(['t', t, o]), { ok: true }), inputKey: (k, o) => (calls.push(['k', k, o]), { ok: true }), viewport: (o) => (calls.push(['v', o]), { ok: true }) };
  const r = await runScript(d, { steps: [
    { op: 'input.click', at: [10, 20], holdMs: 100, button: 'right' },
    { op: 'input.touch', node: 'Canvas/Btn' },
    { op: 'input.key', key: 'Space' },
    { op: 'viewport', width: 1600, height: 900 },
    { op: 'viewport', reset: true },
  ] });
  assert.equal(r.pass, true);
  assert.deepEqual(calls, [['c', { at: [10, 20] }, { button: 'right', holdMs: 100 }], ['t', { node: 'Canvas/Btn' }, {}], ['k', 'Space', {}], ['v', { width: 1600, height: 900 }], ['v', { reset: true }]]);
  const missing = await runScript({}, { steps: [{ op: 'input.click', at: [1, 1] }] });
  assert.equal(missing.steps[0].result.reason, 'unsupported-op', 'a driver without real input says so');
});

test('an empty script proves nothing → pass:false', async () => {
  assert.equal((await runScript(fakeDriver(), { steps: [] })).pass, false);
  assert.equal((await runScript(fakeDriver(), {})).pass, false);
});

test('errors nobody waited for count for the step they were logged in; those from before the script do not', async () => {
  const log = [{ level: 'error', text: 'at boot' }], d = fakeDriver({ logs: () => log, screenshot: () => { log.push({ level: 'pageerror', text: 'meanwhile' }); return { ok: true }; } });
  const run = (more = {}) => runScript(d, { ...more, steps: [{ op: 'eval', expr: 'act()' }, { op: 'screenshot' }] });
  const r = await run(); assert.deepEqual([r.pass, r.failedAt, r.steps[1].errors[0].text], [false, 1, 'meanwhile']);
  assert.equal((await run({ ignoreErrors: 'meanwhile' })).pass, true); assert.equal((await run({ errorGate: 'off' })).pass, true);
});

test('runScripts: a reload that fails, or that does not get into the game, fails that script only', async () => {
  const s = { name: 's', script: { steps: [{ op: 'eval', expr: 'act()' }] } }; let n = 0;
  const d = fakeDriver({ lastEnter: { status: 'done' }, reload() { n++; if (n === 1) throw new Error('tab is gone'); this.lastEnter = { status: n === 2 ? 'timeout' : 'done', fired: [] }; } });
  const r = await runScripts(d, [s, s, s, s]);
  assert.deepEqual(r.suites.map((x) => x.result.reason || x.result.pass), [true, 'reload-failed', 'not-entered', true]); assert.equal(r.failed, 2);
});

test('runScripts: no game on the page is not a pass', async () => {
  const s = [{ name: 's', script: { steps: [{ op: 'screenshot' }] } }], run = async (d) => (await runScripts(fakeDriver({ screenshot: () => ({ ok: true }), ...d }), s)).pass;
  assert.equal(await run({ installed: false, engine: 'cocos' }), false);
  assert.equal(await run({ lastEnter: { status: 'no-profile', kinds: ['k'] } }), true);
});

test('verdict: a later success does not make up for a failure, "" is not 0, and a step\'s own ignoreErrors wins', async () => {
  const d = (value, errors) => fakeDriver({ eval: async () => ({ ok: true, value, ...(errors ? { errors } : {}) }) }), ev = (o) => ({ op: 'eval', expr: '1', ...o });
  assert.equal((await runScript(d(1), { continueOnFail: true, steps: [ev({ expect: { value: 2 } }), ev({ expect: { value: 1 } })] })).pass, false);
  assert.equal((await runScript(d(''), { steps: [ev({ expect: { value: 0 } })] })).pass, false);
  assert.equal((await runScript(d(1, [{ level: 'error', text: 'coins' }]), { ignoreErrors: 'coins', steps: [ev({ ignoreErrors: 'sse' })] })).pass, false);
});
