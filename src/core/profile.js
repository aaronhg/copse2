// @ts-check
// Profiles — the ONE place framework / game knowledge enters copse2 (copse2 core ships none).
//
// copse2's interface is `eval`: the AI writes JS that runs in the game frame and composes what it needs.
// What copse2 owes it is a good EVAL CONTEXT — a set of names in scope for every eval. Two kinds:
//   • BUILTINS (engine-neutral, always there): find / walk / synthTap / sleep / until / hook / unhookAll /
//     sample / sampled / unsample / help
//   • PROFILE HELPERS (framework / game-template specific): e.g. proxy() / mediator() / notify() / state() for a
//     PureMVC game. They come from a PROFILE, loaded from copse.profiles.mjs (this machine's, git-ignored),
//     a per-project one, or connect({profiles}). The first profile whose `detect` holds on THIS page wins.
//
// A profile also carries the ENTER recipe — how to bring a freshly loaded game to a playable state:
//   enter: { done: "<expr>", steps: [{ name, when: "<expr>", do: "<expr>" }, …], timeout, interval }
// The driver calls enterTick() on an interval: done → finished; else the FIRST step whose `when` holds runs
// its `do`. A step that never applies (no ClickToPlay on this game) simply never fires, so ONE recipe covers
// games with and without an intro gate. The loop lives in the driver (Node), not here, so a reload or a
// lost execution context mid-enter just means the next tick runs in the new context.
//
// Everything a profile contributes is a SOURCE STRING: it's injected into the page and functions don't
// survive the CDP JSON boundary. Each is compiled with the eval context in scope (`with (ctx)`), so a
// helper can call another helper or a builtin by bare name — resolved at CALL time, so definition order
// doesn't matter. Pure over (ctx, target): testable in Node with a fake runtime.
import { jsonSafe } from './eval-cond.js';
import { makeSamplers } from './sampler.js';
import { wrap } from './wrap.js';

/** @typedef {{sig?:string, doc?:string, impl:string, check?:string}} HelperSpec */
/** @typedef {{name:string, when:string, do:string}} EnterStep */
/** @typedef {{done:string, steps?:EnterStep[], timeout?:number, interval?:number}} EnterSpec */
/** @typedef {{kind:string, detect?:string, detectWait?:number, helpers?:Record<string,HelperSpec>, enter?:EnterSpec, top?:{helpers?:Record<string,HelperSpec>}, preboot?:Record<string,string|{match?:string, src:string}>}} Profile */

// How long a page keeps re-trying `detect` when no profile applied at install time. Profiles are installed
// the moment copse2 injects, which can be before the framework exists (a PureMVC facade is built by the
// first scene's startup), so "no profile yet" is retried — by enter, help() and every eval — until one
// detects or this runs out. A profile can raise it with `detectWait` (ms). Kept short because a page that
// simply isn't any profile's framework pays it on every connect.
export const DEFAULT_DETECT_WAIT = 10000;

// Compile `src` (an expression) with ctx in scope. `new Function` bodies are sloppy-mode, so `with` is
// legal there even though this module (and the bundle) is strict.
// eslint-disable-next-line no-new-func
const compile = (src) => /** @type {(ctx:any)=>any} */ (new Function('__ctx', 'with (__ctx) { return (' + src + '\n); }'));
/**
 * Evaluate an expression string with the eval context in scope. Throws what the expression throws. The scope
 * is a CHILD of ctx (same as the driver's eval), so a stray assignment in a step can't clobber a helper.
 */
export const evalIn = (ctx, src) => compile(String(src))(Object.create(ctx));

const IDENT = /^[A-Za-z_$][\w$]*$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

/** Signatures + one-liners for the builtins — the card lists these verbatim. */
export const BUILTIN_DOCS = [
  { name: 'find', sig: 'find(path)', doc: "node by path from the scene root ('Canvas/Panel/Btn', '[i]' picks among same-name siblings); null if missing" },
  { name: 'walk', sig: 'walk(fn, from?)', doc: 'depth-first over nodes; fn(node, depth) returning true stops the walk and returns that node' },
  { name: 'synthTap', sig: 'synthTap(nodeOrPath)', doc: "a SYNTHETIC tap inside the engine: touch-start → touch-end dispatched straight onto the node (touch-wired buttons too); no browser input, so an overlay does NOT block it. For a real click (hit-tested, isTrusted) use the input_click tool. Returns true (the engine tap ran), 'emit-only' (only a bare touch-end reached listeners — not a guaranteed click), or false (nothing listened)" },
  { name: 'sleep', sig: 'sleep(ms)', doc: 'await sleep(500)' },
  { name: 'until', sig: 'until(cond, timeoutMs=30000, intervalMs=100)', doc: 'await until a function / expression string is truthy; resolves its value, throws on timeout' },
  { name: 'hook', sig: 'hook(obj, method, fn)', doc: 'wrap obj[method]: fn(orig, args) runs with the same `this` (call orig.apply(this, args) yourself); returns unhook(). Wrap the function that DISPATCHES, not only the convenience method that calls it: an async path may skip the latter' },
  { name: 'unhookAll', sig: 'unhookAll()', doc: 'restore every hook() still in place' },
  { name: 'sample', sig: "sample(name, what, { every=50|'pull', for=10000, limit=2000, overflow='stop'|'drop', changesOnly, keyBy, fields, startOn })", doc: "record a time series IN-PAGE without blocking: `what` (fn or expression string) is read every `every` ms (or on each sampled() with 'pull'), copied at sample time, throws kept as error rows. startOn: [obj,'method'] starts on the game's first call to it, or a condition. changesOnly keeps value changes; keyBy:'ref' turns a list into per-key deltas {changed, removed, base}. Auto-stops at `for` ms / `limit` rows" },
  { name: 'sampled', sig: 'sampled(name?, { since, consume })', doc: 'read a sampler → { state, reason?, rows:[{i,t,v}|{i,t,error}|{i,t,changed,removed,base?}], next, dropped, errors? }; consume:true returns only what is new and frees it; no name → a summary of all' },
  { name: 'unsample', sig: 'unsample(name?)', doc: 'stop and forget a sampler (no name → all); restores a startOn hook. Read with sampled() first' },
  { name: 'help', sig: 'help()', doc: 'this card: the profile in effect, its helpers (live-checked) and these builtins' },
];
const BUILTIN_NAMES = new Set(BUILTIN_DOCS.map((d) => d.name));

/**
 * The engine-neutral builtins. `tapImpl(node)` is the engine's tap (Cocos: rt.emitTouch); without one, a
 * node with `emit` gets a bare 'touch-end' — what game code that hand-wires TOUCH_END listens for.
 * @param {{rt: any, root: ()=>any, target: any, tapImpl?: (n:any)=>boolean}} o
 */
export function makeBuiltins({ rt, root, target, tapImpl }) {
  const nodeOf = (x) => (typeof x === 'string' ? find(x) : x);
  function find(path) {
    let cur = root();
    if (!cur) return null;
    for (const seg of String(path).split('/').filter(Boolean)) {
      const m = /^(.*?)(?:\[(\d+)\])?$/.exec(seg);
      if (!m) return null;
      const same = rt.children(cur).filter((c) => rt.name(c) === m[1]);
      cur = m[2] != null ? same[Number(m[2])] : same[0];
      if (!cur) return null;
    }
    return cur;
  }
  function walk(fn, from) {
    const start = from ? nodeOf(from) : root();
    let hit = null;
    (function rec(n, d) {
      if (hit || !n) return;
      if (fn(n, d) === true) { hit = n; return; }
      for (const c of rt.children(n)) { rec(c, d + 1); if (hit) return; }
    })(start, 0);
    return hit;
  }
  // true = the engine tap ran (a Cocos EventTouch pair, or Pixi pointer events on listeners that exist).
  // 'emit-only' = only a bare emit('touch-end') reached listeners — NOT a guaranteed click (a Cocos Button
  // needs the touch-start first). false = nothing listened, so nothing happened.
  function synthTap(x) {
    const n = nodeOf(x);
    if (!n) return false;
    if (tapImpl) { try { if (tapImpl(n)) return true; } catch { /* fall through to the bare emit */ } }
    if (typeof n.emit !== 'function') return false;
    const listens = typeof n.hasEventListener === 'function' ? !!n.hasEventListener('touch-end') : null;
    const r = n.emit('touch-end');
    return (listens != null ? listens : r === true) ? 'emit-only' : false;
  }
  // hook() layers stack and can be removed in ANY order without leaking a wrapper (see wrap.js).
  const HOOKS = target.__copseHooks || (target.__copseHooks = []);   // live unwrap() functions
  function hook(obj, method, fn) {
    const unwrap = wrap(obj, method, fn);
    const unhook = () => { const i = HOOKS.indexOf(unhook); if (i >= 0) HOOKS.splice(i, 1); return unwrap(); };
    HOOKS.push(unhook);
    return unhook;
  }
  function unhookAll() {
    let n = 0;
    while (HOOKS.length) { if (HOOKS[HOOKS.length - 1]()) n++; }
    return n;
  }
  return { find, walk, synthTap, sleep, hook, unhookAll };
}

/**
 * `until` needs the context (an expression string is evaluated with ctx in scope), so it's bound per ctx.
 * @param {any} ctx
 */
const makeUntil = (ctx) => async function until(cond, timeoutMs = 30000, intervalMs = 100) {
  const test = typeof cond === 'function' ? cond : () => evalIn(ctx, cond);
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await test(); } catch { v = undefined; }
    if (v) return v;
    if (Date.now() - t0 >= timeoutMs) throw new Error(`until: not true within ${timeoutMs}ms — ${typeof cond === 'function' ? 'fn' : cond}`);
    await sleep(intervalMs);
  }
};

/**
 * Build a fresh eval context: builtins + help(). Profile helpers are added by installProfiles().
 * @param {{rt:any, root:()=>any, target:any, tapImpl?:(n:any)=>boolean}} o
 */
export function makeContext(o) {
  const ctx = /** @type {any} */ ({ ...makeBuiltins(o) });
  ctx.until = makeUntil(ctx);
  // samplers live on the target, so they outlive a ctx rebuild (they die with the page, like everything in it)
  const SAMPLERS = o.target.__copseSamplers || (o.target.__copseSamplers = makeSamplers());
  const asFn = (x) => (typeof x === 'string' ? () => evalIn(ctx, x) : x);
  ctx.sample = (name, what, opts = {}) => SAMPLERS.start(name, asFn(what), { ...opts, ...(typeof opts.startOn === 'string' ? { startOn: asFn(opts.startOn) } : {}) });
  ctx.sampled = (name, opts) => SAMPLERS.read(name, opts);
  ctx.unsample = (name) => SAMPLERS.stop(name);
  ctx.help = () => card(ctx, o.target);
  return ctx;
}

/** @param {any} p @returns {Profile|null} */
function normalize(p) {
  if (!p || typeof p !== 'object' || typeof p.kind !== 'string' || !p.kind) return null;
  return p;
}

/**
 * Install profiles into ctx: pick the first whose `detect` holds, compile its helpers into ctx. Replaces any
 * helpers a previous install put there (builtins are never touched — a profile can't shadow them).
 * State lands on `target.__copseProfile` so help()/enterTick()/probe() read the same answer.
 * @param {any} ctx @param {any[]} list @param {any} target
 */
export function installProfiles(ctx, list, target) {
  const prev = target.__copseProfile;
  const since = prev && prev.list === list ? prev.since : Date.now();   // a RE-selection keeps the clock
  if (prev) for (const k of prev.helperNames || []) delete ctx[k];
  const profiles = (Array.isArray(list) ? list : []).map(normalize).filter(Boolean);
  const errors = [];
  let active = null;
  for (const p of /** @type {Profile[]} */ (profiles)) {
    if (!p.detect) { active = p; break; }                         // no detect = "applies everywhere"
    let hit = false; try { hit = !!evalIn(ctx, p.detect); } catch (e) { errors.push(`${p.kind}.detect: ${(e && e.message) || e}`); }
    if (hit) { active = p; break; }
  }
  const helperNames = [];
  if (active && active.helpers) {
    for (const [name, spec] of Object.entries(active.helpers)) {
      if (!IDENT.test(name)) { errors.push(`${active.kind}.${name}: not a valid identifier`); continue; }
      if (BUILTIN_NAMES.has(name)) { errors.push(`${active.kind}.${name}: shadows a builtin — rename it`); continue; }
      const src = spec && (typeof spec === 'string' ? spec : spec.impl);
      if (!src) { errors.push(`${active.kind}.${name}: no impl`); continue; }
      try { ctx[name] = evalIn(ctx, src); helperNames.push(name); }
      catch (e) { errors.push(`${active.kind}.${name}: ${(e && e.message) || e}`); }
    }
  }
  target.__copseProfile = { list, since, kinds: profiles.map((p) => p && p.kind), active, helperNames, errors, lastEnter: prev ? prev.lastEnter : null };
  return { active: active ? active.kind : null, helpers: helperNames, errors };
}

/** ms this page is still willing to wait for a profile to detect (0 = stop trying). */
function detectWaitLeft(target) {
  const st = target.__copseProfile;
  if (!st || st.active || !st.kinds || !st.kinds.length) return 0;
  const wait = Math.max(DEFAULT_DETECT_WAIT, ...(Array.isArray(st.list) ? st.list : []).map((p) => (p && Number(p.detectWait)) || 0));
  return Math.max(0, st.since + wait - Date.now());
}

/**
 * No profile applied yet but some are installed → re-run detection (the framework may have come up since).
 * Cheap when a profile is already active (returns at once). Returns the active kind or null.
 * @param {any} ctx @param {any} target
 */
export function ensureActive(ctx, target) {
  const st = target.__copseProfile;
  if (!st) return null;
  if (!st.active && st.kinds && st.kinds.length && detectWaitLeft(target) > 0) installProfiles(ctx, st.list, target);   // bounded: past the wait, stop paying for detect on every eval
  const now = target.__copseProfile;
  return now.active ? now.active.kind : null;
}

// A one-line rendering of a check value: objects by their class name (a proxy is an object you poke, not
// a thing to dump), scalars as JSON, everything capped.
const show = (v) => {
  if (v && typeof v === 'object') {
    const n = v.constructor && v.constructor.name;
    if (n && n !== 'Object' && n !== 'Array') return `<${n}>`;
  }
  let s; try { s = JSON.stringify(jsonSafe(v)); } catch { s = String(v); }
  return s === undefined ? String(v) : (s.length > 80 ? s.slice(0, 77) + '...' : s);
};

/**
 * The interface card — what the AI is told is in scope. Built from the active profile + builtins and
 * LIVE-checked against this page (a helper whose check throws or returns null/undefined is marked ✗), so a
 * stale profile shows up as ✗ here instead of as a wrong answer later.
 * @param {any} ctx @param {any} target
 */
export function card(ctx, target) {
  ensureActive(ctx, target);
  const st = target.__copseProfile || {};
  const p = st.active;
  const helpers = [];
  if (p && p.helpers) {
    for (const name of Object.keys(p.helpers)) {
      const spec = p.helpers[name] || {};
      const row = /** @type {any} */ ({ name, sig: spec.sig || name, doc: spec.doc || '' });
      if (!(st.helperNames || []).includes(name)) row.check = { ok: false, error: 'not installed' };
      else if (spec.check) {
        try {
          const v = evalIn(ctx, spec.check);
          row.check = (v && typeof v.then === 'function') ? { ok: true, value: '(promise)' } : (v == null ? { ok: false, error: `${spec.check} → ${v}` } : { ok: true, value: show(v) });
        } catch (e) { row.check = { ok: false, error: (e && e.message) || String(e) }; }
      }
      helpers.push(row);
    }
  }
  return {
    profile: p ? p.kind : null,
    available: st.kinds || [],
    helpers,
    builtins: BUILTIN_DOCS.map((d) => ({ sig: d.sig, doc: d.doc })),
    enter: p && p.enter ? { done: p.enter.done, steps: (p.enter.steps || []).map((s) => s.name), last: st.lastEnter || null } : null,
    ...(!p && st.kinds && st.kinds.length ? { note: `no profile detected on this page (installed: ${st.kinds.join(', ')}) — only the builtins are in scope${detectWaitLeft(target) ? '; still re-checking detect' : ''}` } : {}),
    ...(st.errors && st.errors.length ? { errors: st.errors } : {}),
  };
}

/**
 * One tick of the ENTER recipe. Returns {done:true} when `done` holds; otherwise runs the first step whose
 * `when` holds and returns {done:false, fired:name}; {done:false} when nothing applied this tick.
 * No profile active yet: {done:false, pending:'detect'} while detection is still being retried, then
 * {noProfile:true, kinds}. {noEnter:true} when no profiles are installed or the active one has no recipe.
 * A `when`/`done` that throws counts as false (the page is mid-load — that's what ticking is for); a `do`
 * that throws is reported, not swallowed. `look`: only say where the recipe stands — no step runs.
 * @param {any} ctx @param {any} target @param {{look?:boolean}} [o]
 */
export function enterTick(ctx, target, { look = false } = {}) {
  ensureActive(ctx, target);
  const st = target.__copseProfile;
  if (st && !st.active && st.kinds && st.kinds.length) return detectWaitLeft(target) > 0 ? { done: false, pending: 'detect' } : { noProfile: true, kinds: st.kinds };
  const e = st && st.active && st.active.enter;
  if (!e || !e.done) return { noEnter: true };
  let done = false; try { done = !!evalIn(ctx, e.done); } catch { done = false; }
  if (done) return { done: true };
  if (look) return { done: false };
  for (const s of e.steps || []) {
    let hit = false; try { hit = !!evalIn(ctx, s.when); } catch { hit = false; }
    if (!hit) continue;
    try {
      const r = evalIn(ctx, s.do);
      // an async `do` must not become an unhandled rejection; its failure shows on the next card instead
      if (r && typeof r.then === 'function') r.then(null, (err) => { if (st) st.errors = [...(st.errors || []), `${st.active.kind}.enter.${s.name}: ${(err && err.message) || err}`]; });
      return { done: false, fired: s.name };
    }
    catch (err) { return { done: false, fired: s.name, error: (err && err.message) || String(err) }; }
  }
  return { done: false };
}

/**
 * The enter budget the active profile asks for (the driver's loop uses these). While detection is still
 * pending: {pending:true, timeout: the detect wait left, interval:300} — the driver re-asks once a profile
 * applies. null when there is nothing to wait for (no profiles, or the active one has no recipe).
 */
export function enterBudget(target) {
  const st = target.__copseProfile;
  const left = detectWaitLeft(target);
  if (left > 0) return { pending: true, timeout: left, interval: 300 };
  if (st && !st.active && st.kinds && st.kinds.length) return { pending: true, timeout: 0, interval: 300 }; // ran out → one tick reports noProfile
  const e = st && st.active && st.active.enter;
  return e ? { timeout: Number(e.timeout) || 60000, interval: Number(e.interval) || 600 } : null;
}

/** A short summary for probe(): which profile applies, which helpers it installed. */
export function describeProfile(target) {
  const st = target && target.__copseProfile;
  if (!st) return { profile: null, available: [], helpers: [] };
  return { profile: st.active ? st.active.kind : null, available: st.kinds || [], helpers: st.helperNames || [] };
}

/**
 * Offline syntax check of a profile (already in injectable, all-strings form): compiles — never runs — every
 * source string, so a typo shows before connecting to a game that takes a minute to boot.
 * @param {any} p @returns {string[]} one message per source that fails to compile
 */
export function checkProfileSources(p) {
  const errs = [];
  const kind = (p && p.kind) || '(unnamed)';
  if (!p || typeof p !== 'object' || typeof p.kind !== 'string' || !p.kind) errs.push(`${kind}: a profile needs a non-empty string \`kind\``);
  const tryCompile = (label, src) => {
    if (src == null) return;
    if (typeof src !== 'string') { errs.push(`${kind}.${label}: expected a source string (or a closure-free function), got ${typeof src}`); return; }
    try { compile(src); } catch (e) { errs.push(`${kind}.${label}: ${(e && e.message) || e}`); }
  };
  if (!p || typeof p !== 'object') return errs;
  tryCompile('detect', p.detect);
  for (const [name, h] of Object.entries(p.helpers || {})) {
    if (!IDENT.test(name)) errs.push(`${kind}.${name}: not a valid identifier`);
    if (BUILTIN_NAMES.has(name)) errs.push(`${kind}.${name}: shadows a builtin — rename it`);
    const impl = typeof h === 'string' ? h : h && h.impl;
    if (!impl) errs.push(`${kind}.${name}: no impl`); else tryCompile(`${name}.impl`, impl);
    if (h && typeof h === 'object') tryCompile(`${name}.check`, h.check);
  }
  for (const [name, spec] of Object.entries(p.preboot || {})) {
    const src = typeof spec === 'string' ? spec : spec && spec.src;
    if (typeof src !== 'string' || !src) { errs.push(`${kind}.preboot.${name}: needs a source string (statements)`); continue; }
    // eslint-disable-next-line no-new-func
    try { new Function(src); } catch (e) { errs.push(`${kind}.preboot.${name}: ${(e && e.message) || e}`); }
    if (spec && typeof spec === 'object' && spec.match != null) { try { new RegExp(String(spec.match)); } catch (e) { errs.push(`${kind}.preboot.${name}.match: ${(e && e.message) || e}`); } }
  }
  if (p.top && p.top.helpers) {
    for (const [name, h] of Object.entries(p.top.helpers)) {
      if (!IDENT.test(name)) errs.push(`${kind}.top.${name}: not a valid identifier`);
      if (TOP_BUILTIN_DOCS.some((d) => d.name === name)) errs.push(`${kind}.top.${name}: shadows a top builtin — rename it`);
      const impl = typeof h === 'string' ? h : h && h.impl;
      if (!impl) errs.push(`${kind}.top.${name}: no impl`); else tryCompile(`top.${name}.impl`, impl);
      if (h && typeof h === 'object') tryCompile(`top.${name}.check`, h.check);
    }
  }
  if (p.enter) {
    if (!p.enter.done) errs.push(`${kind}.enter: needs a \`done\` expression`); else tryCompile('enter.done', p.enter.done);
    for (const [i, st] of (p.enter.steps || []).entries()) {
      const nm = (st && st.name) || `steps[${i}]`;
      if (!st || !st.when || !st.do) { errs.push(`${kind}.enter.${nm}: a step needs \`when\` and \`do\``); continue; }
      tryCompile(`enter.${nm}.when`, st.when); tryCompile(`enter.${nm}.do`, st.do);
    }
  }
  return errs;
}

// ---- the OUTER page: top-frame helpers ------------------------------------------------------------------
// The game usually runs in a (cross-origin) iframe, so an in-game helper can't touch the page around it —
// the same-origin policy blocks window.top.document. The driver can: CDP evaluates in any frame. A profile's
// `top: { helpers }` are installed into the TOP frame with their own small context, and `eval({frame:'top'})`
// runs there. The DOM builtins below are what that layer needs; a real (trusted) click on what they find is
// the driver's job, not the page's.
export const TOP_BUILTIN_DOCS = [
  { name: '$', sig: '$(selector)', doc: 'document.querySelector' },
  { name: '$$', sig: '$$(selector)', doc: 'Array.from(document.querySelectorAll)' },
  { name: 'rect', sig: 'rect(elOrSelector)', doc: '{x, y, w, h, cx, cy} in top-page CSS px (what a real click at cx,cy hits), or null' },
  { name: 'sleep', sig: 'sleep(ms)', doc: 'await sleep(500)' },
  { name: 'until', sig: 'until(cond, timeoutMs=30000, intervalMs=100)', doc: 'await a function / expression string until truthy' },
  { name: 'help', sig: 'help()', doc: 'this card (top-frame part)' },
];

/**
 * Install top-frame helpers on `window.__copseTop`. SELF-CONTAINED on purpose — the driver passes this
 * function straight to frame.evaluate (serialized by source), so it may not reference anything outside
 * itself. Re-installing replaces the previous set.
 * @param {{kind:string|null, key?:string, helpers:Record<string,any>}} spec
 */
export function installTop(spec) {
  const g = /** @type {any} */ (globalThis);
  const doc = g.document;
  const ctx = /** @type {any} */ ({});
  // eslint-disable-next-line no-new-func
  const evalIn = (src) => new Function('__ctx', 'with (__ctx) { return (' + String(src) + '\n); }')(Object.create(ctx));
  ctx.$ = (sel) => doc.querySelector(sel);
  ctx.$$ = (sel) => Array.from(doc.querySelectorAll(sel));
  ctx.rect = (x) => {
    const el = typeof x === 'string' ? doc.querySelector(x) : x;
    if (!el || !el.getBoundingClientRect) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
  };
  ctx.sleep = (ms) => new Promise((res) => setTimeout(res, Math.max(0, Number(ms) || 0)));
  ctx.until = async (cond, timeoutMs = 30000, intervalMs = 100) => {
    const test = typeof cond === 'function' ? cond : () => evalIn(cond);
    const t0 = Date.now();
    for (;;) {
      let v; try { v = await test(); } catch { v = undefined; }
      if (v) return v;
      if (Date.now() - t0 >= timeoutMs) throw new Error('until: not true within ' + timeoutMs + 'ms');
      await ctx.sleep(intervalMs);
    }
  };
  const RESERVED = ['$', '$$', 'rect', 'sleep', 'until', 'help'];
  const names = []; const errors = []; const specs = (spec && spec.helpers) || {};
  for (const name of Object.keys(specs)) {
    const h = specs[name]; const src = typeof h === 'string' ? h : h && h.impl;
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) { errors.push(name + ': not a valid identifier'); continue; }
    if (RESERVED.indexOf(name) >= 0) { errors.push(name + ': shadows a top builtin — rename it'); continue; }
    try { ctx[name] = evalIn(src); names.push(name); } catch (e) { errors.push(name + ': ' + ((e && e.message) || e)); }
  }
  const show = (v) => {
    if (v && typeof v === 'object') { const n = v.constructor && v.constructor.name; if (n && n !== 'Object' && n !== 'Array') return '<' + n + '>'; }
    let s2; try { s2 = JSON.stringify(v); } catch { s2 = String(v); }
    return s2 === undefined ? String(v) : (s2.length > 80 ? s2.slice(0, 77) + '...' : s2);
  };
  const card = () => ({
    kind: spec && spec.kind, url: g.location ? String(g.location.href) : null,
    helpers: Object.keys(specs).map((name) => {
      const h = specs[name] || {}; const row = /** @type {any} */ ({ name, sig: h.sig || name, doc: h.doc || '' });
      if (names.indexOf(name) < 0) row.check = { ok: false, error: 'not installed' };
      else if (h.check) {
        try { const v = evalIn(h.check); row.check = v == null ? { ok: false, error: h.check + ' → ' + v } : { ok: true, value: show(v) }; }
        catch (e) { row.check = { ok: false, error: (e && e.message) || String(e) }; }
      }
      return row;
    }),
    builtins: ['$(selector)', '$$(selector)', 'rect(elOrSelector)', 'sleep(ms)', 'until(cond, timeoutMs, intervalMs)', 'help()'],
    ...(errors.length ? { errors } : {}),
  });
  ctx.help = card;
  g.__copseTop = { kind: spec && spec.kind, key: spec && spec.key, ctx, names, errors, card };
  return { kind: spec && spec.kind, helpers: names, errors };
}
