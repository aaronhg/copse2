// @ts-check
// Samplers — a time series of runtime state, captured IN-PAGE and read back later.
//
// The diagnostic this exists for (docs/PROFILES.md): "what colour is every tile
// while the board animates" — a state that lives for a few hundred ms, so it has to be sampled in-page at
// 40-60ms, ARMED before the action, and READ after it, across several evals. Hand-rolling that in eval
// (setInterval + a global + cleanup) went wrong in the three ways this module closes: intervals left
// running (silent pollution of later observations), a callback that threw on every tick (153 ticks, zero
// rows, no error anywhere), and guessing when to start (three empty runs) instead of starting when the
// game calls the function you care about (`startOn`).
//
// One sampler = { what to read (fn), when (every ms, or 'pull' = on each read), for how long, how many rows,
// what to keep (every value / only changes / per-key deltas) }. Rows are copied at sample time (a live object
// read later would show its LATER state). Every tick's throw is caught and kept (deduped), never swallowed.
//
// Keyed mode (`keyBy`) makes the value a list of items and stores per-key deltas — {changed, removed, base}.
// With `every:'pull'` that is exactly what the tree recorder (src/cocos/tree-record.js) does, so the recorder
// can later become a preset of this module (`foldKeyed` merges the rows of one read into its drain() shape).
// The recorder itself is unchanged: mast's extension depends on `__copse.record`.
//
// PURE over an injected env ({now, setTimer, clearTimer}) → unit-testable with a fake clock.

import { wrap } from './wrap.js';
import { parseDur } from './eval-cond.js';

/** @typedef {{i:number, t:number, v?:any, error?:string, changed?:any[], removed?:any[], base?:boolean}} Row */

const copy = (v) => {
  if (v === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(v)); } catch { /* cyclic / unserialisable → structural fallback */ }
  try {
    const seen = new WeakSet();
    return JSON.parse(JSON.stringify(v, (_k, x) => {
      if (typeof x === 'function') return '[fn]';
      if (x && typeof x === 'object') { if (seen.has(x)) return '[cycle]'; seen.add(x); }
      return x;
    }));
  } catch { try { return String(v); } catch { return '[unserializable]'; } }
};
const key = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };
const msg = (e) => (e && e.message) || String(e);

/**
 * Merge the keyed rows of ONE read into a single changeset — the tree recorder's drain() shape. A key
 * removed and then seen again ends up in `changed`; one changed and then removed ends up in `removed` (or, after
 * a base, just disappears).
 * @param {Row[]} rows @param {string} keyBy
 * @returns {{changed:any[], removed:any[], base:boolean}}
 */
export function foldKeyed(rows, keyBy) {
  let base = false; const changed = new Map(); const removed = new Set();
  for (const r of rows || []) {
    if (r.error) continue;
    if (r.base) { base = true; changed.clear(); removed.clear(); }
    for (const it of r.changed || []) { const k = it[keyBy]; removed.delete(k); changed.set(k, it); }
    for (const k of r.removed || []) { changed.delete(k); removed.add(k); }
  }
  // after a base the changeset IS the whole state (the consumer rebuilds from `changed`), so a key that came
  // and went inside the window is simply absent — listing it as removed would be noise
  return { changed: [...changed.values()], removed: base ? [] : [...removed], base };
}

/**
 * @param {{now?:()=>number, setTimer?:(fn:()=>void, ms:number)=>any, clearTimer?:(h:any)=>void}} [env]
 */
export function makeSamplers(env = {}) {
  const now = env.now || (() => Date.now());
  const setTimer = env.setTimer || ((fn, ms) => setInterval(fn, ms));
  const clearTimer = env.clearTimer || ((h) => clearInterval(h));
  /** @type {Map<string, any>} */
  const all = new Map();

  const finish = (s, reason) => {
    if (s.state === 'done') return;
    if (s.timer != null) { clearTimer(s.timer); s.timer = null; }
    if (s.unhook) { try { s.unhook(); } catch { /* */ } s.unhook = null; }
    s.state = 'done'; s.reason = reason;
  };

  // Keyed rows can't just be shifted out: the first row is the BASE the rest are deltas on, so dropping it
  // loses every key that never changed again. Merge the two oldest rows instead — base+delta → a new base,
  // delta+delta → one combined delta (right for a consumer that already holds the state before them).
  const mergeKeyed = (s, a, b) => {
    if (a.error || b.error) return a.error ? b : a;   // an error row carries no state
    if (a.base) {
      const m = new Map(a.changed.map((it) => [it[s.keyBy], it]));
      for (const it of b.changed || []) m.set(it[s.keyBy], it);
      for (const k of b.removed || []) m.delete(k);
      return { i: b.i, t: b.t, base: true, changed: [...m.values()], removed: [] };
    }
    const f = foldKeyed([a, b], s.keyBy);
    return { i: b.i, t: b.t, changed: f.changed, removed: f.removed };
  };
  const push = (s, row) => {
    if (s.overflow !== 'drop' && s.rows.length >= s.limit) { finish(s, 'limit'); return; }
    s.rows.push(row);
    while (s.rows.length > s.limit) {
      if (s.keyBy && s.rows.length >= 2) s.rows.splice(0, 2, mergeKeyed(s, s.rows[0], s.rows[1]));
      else s.rows.shift();
      s.dropped++;
    }
  };

  const begin = (s) => {
    if (s.state !== 'armed') return;
    if (now() - s.created >= s.armFor) { finish(s, 'never-started'); return; }
    s.state = 'running'; s.t0 = now(); s.armedMs = s.t0 - s.created;
    if (s.unhook) { try { s.unhook(); } catch { /* */ } s.unhook = null; }
  };

  // One tick: read, copy, keep what the mode keeps. A throw becomes an error row (consecutive duplicates
  // collapse to one row; errors.count still counts them all).
  const tick = (s) => {
    // an armed sampler whose start never comes must not linger (its interval and its hook would stay forever)
    if (s.state === 'armed' && now() - s.created >= s.armFor) { finish(s, 'never-started'); return; }
    if (s.state === 'armed' && typeof s.startOn === 'function') {
      let go = false; try { go = !!s.startOn(); } catch { go = false; }
      if (go) begin(s);
    }
    if (s.state !== 'running') return;
    const t = now() - s.t0;
    if (t >= s.for) { finish(s, 'duration'); return; }
    s.ticks++;
    let v;
    try {
      v = s.fn();
      if (v && typeof v.then === 'function') throw new Error('sample fn returned a Promise — it must be synchronous');
    } catch (e) {
      const m = msg(e);
      s.errors.count++; if (s.errors.first == null) s.errors.first = m;
      if (s.lastError !== m) { s.lastError = m; push(s, { i: s.seq++, t, error: m }); }
      return;
    }
    s.lastError = null;
    if (s.keyBy) {
      const list = Array.isArray(v) ? v : (v == null ? [] : [v]);
      const cur = new Map();
      for (const item of list) {
        if (!item || typeof item !== 'object' || item[s.keyBy] == null) continue;
        let out;
        if (s.fields) { out = { [s.keyBy]: item[s.keyBy] }; for (const f of s.fields) if (item[f] !== undefined) out[f] = item[f]; }
        else out = item;
        cur.set(item[s.keyBy], copy(out));
      }
      const base = s.last == null; const changed = []; const removed = [];
      for (const [k, it] of cur) { if (base || !s.last.has(k) || key(s.last.get(k)) !== key(it)) changed.push(it); }
      if (!base) for (const k of s.last.keys()) if (!cur.has(k)) removed.push(k);
      s.last = cur;
      if (base || changed.length || removed.length) push(s, { i: s.seq++, t, changed, removed, ...(base ? { base: true } : {}) });
      return;
    }
    const c = copy(v);
    if (s.changesOnly) { const k = key(c); if (s.seq > 0 && s.lastKey === k) return; s.lastKey = k; }
    push(s, { i: s.seq++, t, v: c });
  };

  /**
   * Start (or replace) a sampler.
   * @param {string} name
   * @param {()=>any} fn  read the state — SYNCHRONOUS; its return is copied at sample time
   * @param {{every?:number|string|'pull', for?:number|string, armFor?:number|string, limit?:number, overflow?:'stop'|'drop', changesOnly?:boolean,
   *          keyBy?:string, fields?:string[], startOn?:(()=>any)|[any,string]|{obj:any,method:string}}} [o]
   */
  function start(name, fn, o = {}) {
    if (!name || typeof name !== 'string') throw new Error('sample: a name is required (read it back with sampled(name))');
    if (typeof fn !== 'function') throw new Error('sample: `what` must be a function (or an expression string)');
    if (all.has(name)) finish(all.get(name), 'replaced');
    const pull = o.every === 'pull';
    const every = pull ? 'pull' : Math.max(10, parseDur(o.every, 50) || 50);   // '100ms' / 0.5s / 100 all work
    const forMs = o.for == null ? (pull ? Infinity : 10000) : (o.for === Infinity ? Infinity : parseDur(o.for, NaN));
    if (Number.isNaN(forMs)) throw new Error(`sample: can't read for:${JSON.stringify(o.for)} — use ms, '5s', '2m' or Infinity`);
    const s = {
      name, fn, every,
      for: forMs,
      // how long an armed sampler waits for startOn before giving up ('never-started'); arming early and the
      // game acting later is the normal case, so the default is generous — but bounded
      armFor: o.armFor != null ? parseDur(o.armFor, 60000) : (Number.isFinite(forMs) ? Math.max(forMs, 60000) : 600000),
      limit: Math.max(1, Number(o.limit) || 2000),
      overflow: o.overflow === 'drop' ? 'drop' : 'stop',
      changesOnly: !!o.changesOnly, keyBy: o.keyBy || null, fields: Array.isArray(o.fields) ? o.fields : null,
      startOn: null, unhook: null,
      state: 'armed', reason: null, created: now(), t0: null, armedMs: null,
      rows: [], seq: 0, cursor: 0, dropped: 0, ticks: 0,
      errors: { count: 0, first: null }, lastError: null, lastKey: null, last: null, timer: null,
    };
    all.set(name, s);
    const so = o.startOn;
    if (so == null) begin(s);
    else if (typeof so === 'function') s.startOn = so;
    else {
      const [obj, method] = Array.isArray(so) ? so : [so && so.obj, so && so.method];
      if (!obj || typeof obj[method] !== 'function') { all.delete(name); throw new Error(`sample: startOn — ${method} is not a function on the given object`); }
      // via wrap(): stacking with hook() (or another sampler) on the same method stays removable in any order
      s.unhook = wrap(obj, method, function (orig, args) { begin(s); if (!pull) tick(s); return orig.apply(this, args); });
    }
    if (!pull) { s.timer = setTimer(() => tick(s), /** @type {number} */ (every)); if (s.state === 'running') tick(s); }
    return status(s);
  }

  const status = (s) => ({
    ok: true, name: s.name, state: s.state, every: s.every,
    ...(s.reason ? { reason: s.reason } : {}),
    ...(s.armedMs != null ? { armedMs: s.armedMs } : {}),
  });

  /**
   * Read a sampler's rows. `since` = return rows with i >= since; `consume` = return what's new since the last
   * consuming read and drop it from memory. 'pull' samplers take one sample first. No name → a summary of all.
   * @param {string} [name] @param {{since?:number, consume?:boolean}} [o]
   */
  function read(name, o = {}) {
    if (name == null) return [...all.values()].map((s) => ({ name: s.name, state: s.state, ...(s.reason ? { reason: s.reason } : {}), rows: s.rows.length, ticks: s.ticks, dropped: s.dropped, errors: s.errors.count }));
    const s = all.get(name);
    if (!s) return { ok: false, name, error: `no sampler named ${JSON.stringify(name)} — start one with sample(name, fn, opts)`, names: [...all.keys()] };
    if (s.every === 'pull') tick(s);
    else if (s.state === 'running' && now() - s.t0 >= s.for) finish(s, 'duration');
    const from = o.consume ? s.cursor : (Number(o.since) || 0);
    const rows = s.rows.filter((r) => r.i >= from);
    if (o.consume) { s.cursor = s.seq; s.rows = s.rows.filter((r) => r.i >= s.cursor); }
    return {
      ...status(s), ticks: s.ticks, rows, next: s.seq, dropped: s.dropped,
      ...(s.errors.count ? { errors: { ...s.errors } } : {}),
      ...(s.keyBy ? { keyBy: s.keyBy } : {}),
    };
  }

  /** Stop and forget a sampler (no name → all of them). Restores a startOn hook. */
  function stop(name) {
    const names = name == null ? [...all.keys()] : (all.has(name) ? [name] : []);
    for (const n of names) { finish(all.get(n), 'stopped'); all.delete(n); }
    return { ok: true, stopped: names };
  }

  return { start, read, stop, tick: (name) => { const s = all.get(name); if (s) tick(s); } };
}
