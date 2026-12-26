// Samplers (src/core/sampler.js) over a FAKE clock + timer — no engine, no browser. Proves: rows are copied
// at sample time, auto-stop on duration / limit, changesOnly, error rows that are kept
// (deduped) instead of swallowed, startOn by hook and by condition (and the hook restored), consume reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeSamplers } from '../src/core/sampler.js';

// a manual clock: advance(ms) fires every interval timer that comes due, in order
function fakeEnv() {
  let t = 1000; const timers = new Map(); let id = 0;
  return {
    env: {
      now: () => t,
      setTimer: (fn, ms) => { const h = ++id; timers.set(h, { fn, ms, next: t + ms }); return h; },
      clearTimer: (h) => { timers.delete(h); },
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let due = null;
        for (const [h, x] of timers) if (x.next <= end && (!due || x.next < due[1].next)) due = [h, x];
        if (!due) break;
        t = due[1].next; due[1].next += due[1].ms; due[1].fn();
      }
      t = end;
    },
    live: () => timers.size,
  };
}

test('timer mode: samples every N ms, copies the value at sample time, stops itself after `for`', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  const state = { tile: { color: 'white' } };
  assert.deepEqual(S.start('c', () => state.tile, { every: 50, for: 200 }), { ok: true, name: 'c', state: 'running', every: 50, armedMs: 0 });
  f.advance(60); state.tile.color = 'grey';               // mutate the SAME object after it was sampled
  f.advance(100);
  const r = S.read('c');
  assert.equal(r.rows[0].v.color, 'white', 'copied at sample time — not the later state');
  assert.ok(r.rows.some((x) => x.v.color === 'grey'));
  assert.deepEqual(r.rows.map((x) => x.t), [0, 50, 100, 150]);
  f.advance(200);
  const done = S.read('c');
  assert.equal(done.state, 'done');
  assert.equal(done.reason, 'duration');
  assert.equal(f.live(), 0, 'no interval left behind');
});

test('limit: stops there', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  let n = 0;
  S.start('a', () => n++, { every: 10, limit: 3 });
  f.advance(100);
  const a = S.read('a');
  assert.deepEqual(a.rows.map((x) => x.v), [0, 1, 2]);
  assert.equal(a.reason, 'limit');
  assert.equal(f.live(), 0);
});

test('changesOnly keeps a row only when the value changes', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  const seq = ['idle', 'idle', 'playing', 'playing', 'playing', 'idle']; let k = 0;
  S.start('s', () => seq[Math.min(k++, seq.length - 1)], { every: 10, changesOnly: true, for: 55 });
  f.advance(100);
  const r = S.read('s');
  assert.deepEqual(r.rows.map((x) => x.v), ['idle', 'playing', 'idle']);
  assert.equal(r.ticks, 6);
});

test('a fn that throws becomes error rows (consecutive duplicates collapsed) — never a silent empty run', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  let k = 0;
  S.start('e', () => { k++; if (k <= 3) throw new Error('tiles is not defined'); return k; }, { every: 10, for: 55 });
  f.advance(100);
  const r = S.read('e');
  assert.deepEqual(r.rows[0], { i: 0, t: 0, error: 'tiles is not defined' });
  assert.equal(r.rows.filter((x) => x.error).length, 1, 'three identical throws → one row');
  assert.deepEqual(r.errors, { count: 3, first: 'tiles is not defined' });
  assert.deepEqual(r.rows.slice(1).map((x) => x.v), [4, 5, 6]);
  S.start('p', () => Promise.resolve(1), { every: 10, for: 15 });
  f.advance(20);
  assert.match(S.read('p').rows[0].error, /synchronous/);
});

test('startOn [obj, method]: armed until the game calls it; first sample at the call; hook restored', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  const proto = { setDim(on) { this.dim = on; return 'ok'; } };
  const view = Object.create(proto); view.dim = false;
  assert.equal(S.start('d', () => view.dim, { every: 20, for: 100, startOn: [view, 'setDim'] }).state, 'armed');
  f.advance(200);
  assert.equal(S.read('d').rows.length, 0, 'nothing while armed');
  assert.equal(view.setDim(true), 'ok', 'the original still runs and returns');
  const r = S.read('d');
  assert.equal(r.state, 'running');
  assert.equal(r.armedMs, 200);
  assert.deepEqual(r.rows[0], { i: 0, t: 0, v: false }, 'sampled AT the call, before the original ran');
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'setDim'), false, 'hook removed on start');
  f.advance(40);
  assert.equal(S.read('d').rows.at(-1).v, true);
  // a sampler stopped while still armed restores the method too
  const own = { go() { return 1; } }; const orig = own.go;
  S.start('x', () => 0, { startOn: [own, 'go'] });
  S.stop('x');
  assert.equal(own.go, orig);
  assert.throws(() => S.start('y', () => 0, { startOn: [own, 'nope'] }), /not a function/);
});

test('startOn condition: polled at `every` while armed', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  const g = { state: 'loading', v: 0 };
  S.start('c', () => g.v++, { every: 10, for: 1000, startOn: () => g.state === 'playing' });
  f.advance(50);
  assert.equal(S.read('c').state, 'armed');
  g.state = 'playing';
  f.advance(25);
  const r = S.read('c');
  assert.equal(r.state, 'running');
  assert.equal(r.armedMs, 60);
  assert.equal(r.rows.length, 2);
});

test('reads: since filters, consume returns only what is new and frees it; no name → summary; unknown name → ok:false', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  let n = 0;
  S.start('a', () => n++, { every: 10, for: 1000 });
  f.advance(35);
  assert.deepEqual(S.read('a', { since: 2 }).rows.map((x) => x.i), [2, 3]);
  const c1 = S.read('a', { consume: true });
  assert.deepEqual(c1.rows.map((x) => x.i), [0, 1, 2, 3]);
  assert.equal(c1.next, 4);
  f.advance(20);
  assert.deepEqual(S.read('a', { consume: true }).rows.map((x) => x.i), [4, 5]);
  assert.deepEqual(S.read('a').rows.map((x) => x.i), [], 'consumed rows are gone from memory');
  assert.deepEqual(S.read().map((x) => x.name), ['a']);
  const miss = S.read('zzz');
  assert.equal(miss.ok, false);
  assert.deepEqual(miss.names, ['a']);
  assert.deepEqual(S.stop(), { ok: true, stopped: ['a'] });
  assert.equal(f.live(), 0);
});

test('same name replaces (the old one stops)', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  S.start('a', () => 1, { every: 10 });
  S.start('a', () => 2, { every: 10 });
  assert.equal(f.live(), 1, 'the replaced sampler\'s interval was cleared');
});


// ---------- review fixes (2026-12) ----------

test("durations: for/every take '5s' / '100ms' like the rest of copse2; an unreadable for throws", () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  let n = 0;
  S.start('d', () => n++, { every: '100ms', for: '0.5s' });
  f.advance(2000);
  const r = S.read('d');
  assert.equal(r.reason, 'duration');
  assert.equal(r.rows.length, 5, '0.5s at 100ms → 5 rows, then it stopped');
  assert.equal(f.live(), 0);
  assert.throws(() => S.start('x', () => 1, { for: 'soon' }), /can't read for/);
});

test('an armed sampler whose start never comes gives up (never-started): interval cleared, hook removed', () => {
  const f = fakeEnv(); const S = makeSamplers(f.env);
  const obj = { go() { return 1; } }; const orig = obj.go;
  S.start('w', () => 1, { every: 20, startOn: [obj, 'go'], armFor: '200ms' });
  f.advance(150);
  assert.equal(S.read('w').state, 'armed');
  f.advance(100);
  const r = S.read('w');
  assert.equal(r.state, 'done');
  assert.equal(r.reason, 'never-started');
  assert.equal(f.live(), 0, 'no interval left');
  assert.equal(obj.go, orig, 'the startOn hook is gone');
  // and the default is generous: arming well before the game acts still works
  const S2 = makeSamplers(f.env); const v = { show() {} };
  S2.start('late', () => 1, { every: 20, for: 100, startOn: [v, 'show'] });
  f.advance(5000); v.show();
  assert.equal(S2.read('late').state, 'running');
  S2.stop();
});
