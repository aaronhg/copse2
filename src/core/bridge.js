// @ts-check
// The ENGINE-NEUTRAL half of the in-page bridge — everything `__copse.*` does that doesn't
// need to know which engine is underneath. Hoisted out of src/cocos/runtime.js's install()
// so a second engine layer (see docs/ENGINES.md) reuses ONE implementation instead of forking
// the eval context / profiles / patch and having every bug fixed twice.
//
// Pure over the same `Runtime` adapter the rest of core uses, plus a small ENGINE port for the
// things that genuinely need the engine: projecting a node to screen pixels (visualManifest), the
// coupling self-diagnostic (probe), and optionally press.
// An engine layer supplies those; everything else here is engine-blind.
//
// This module is the whole `__copse` surface EXCEPT the installer itself: the engine layer
// calls makeBridge(...) and assigns the result to `target.__copse`.
import { snapshot, resolve, press, get, call, reachable, splitMember } from './index.js';
import { makeContext, installProfiles, ensureActive, card, enterTick, enterBudget } from './profile.js';

/**
 * The engine port: the only things the bridge can't do without knowing the engine.
 * @typedef {object} EnginePort
 * @property {(sel:string)=>any} visualManifest  node → screen rect + mask rects in viewport CSS px
 * @property {()=>any} probe                  engine-coupling self-diagnostic
 * @property {(path:string, opts?:any)=>any} [press]  OPTIONAL: replace core's press entirely (see below)
 */

/**
 * Build the full in-page API. The caller (an engine layer's `install`) assigns it to `target.__copse`.
 * @param {{rt: import('./index.js').Runtime, root: ()=>any, target?: any, engine: EnginePort}} opts
 */
export function makeBridge({ rt, root, target = globalThis, engine }) {
  const ctx = makeContext({ rt, root, target, tapImpl: rt.emitTouch ? (n) => rt.emitTouch(n) : undefined });

  // ---- patch: wrap a live method to verify a fix WITHOUT rebuilding ----
  // Wraps the method on the INSTANCE (scoped, restorable), binds `this` correctly, and runs the
  // before/after hooks under try/catch so a buggy hook can't break the original call — the three
  // things testers kept getting wrong hand-writing monkey-patches on the running game.
  const PATCHES = target.__copsePatches || (target.__copsePatches = new Map());
  // Traced calls are stamped against ONE epoch + ONE sequence counter shared by every patch, so calls
  // recorded by DIFFERENT patches are directly comparable — per-patch origins made a merged timeline
  // silently wrong, and cross-method ORDER ("did the mediator's handler run before the command?") is the
  // whole reason to trace a chain. `t` (ms since the first patch) answers "how long apart"; `i` answers
  // "which first" — Date.now() is ms-granular and a synchronous command chain runs well inside one
  // millisecond, so t alone can't order it. Both reset on patch_clear() (clear-all) → a fresh timeline.
  const patchEpoch = () => target.__copsePatchEpoch || (target.__copsePatchEpoch = Date.now());
  const patchSeq = () => (target.__copsePatchSeq = (target.__copsePatchSeq || 0) + 1);
  // Nesting depth, shared like the seq. A framework's dispatch is DEPTH-FIRST: measured on a real dispatch chain, one
  // sendNotification's observer list gets interrupted by the whole subtree each observer kicks off (observer
  // #1 of `appEvAction` ran a command that sent 20 more notifications before observer #2 of `appEvAction`
  // was reached). A flat list of that reads as nonsense — `d` is what lets a reader indent it back into the
  // tree it actually was, and it's the axis coir's static flow output is already shaped along.
  const patchDepth = (delta) => (target.__copsePatchDepth = (target.__copsePatchDepth || 0) + delta);
  const compileHook = (src) => { if (!src) return null; if (typeof src === 'function') return src; return (0, eval)('(' + src + ')'); };
  // Cheap, cycle-safe truncation for traced args/ret — a live object graph is huge/circular.
  const traceVal = (v, d = 0) => {
    if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v;
    if (d >= 3) return '…';
    if (Array.isArray(v)) { const h = v.slice(0, 8).map((x) => traceVal(x, d + 1)); if (v.length > 8) h.push(`…(+${v.length - 8})`); return h; }
    const o = {}; let i = 0;
    for (const k of Object.keys(v)) { if (i++ >= 12) { o['…'] = 1; break; } try { o[k] = traceVal(v[k], d + 1); } catch { o[k] = '…'; } }
    return o;
  };

  const restore = (sel) => { const p = PATCHES.get(sel); if (!p) return false; try { if (p.hadOwn) p.target[p.member] = p.orig; else delete p.target[p.member]; } catch { /* */ } PATCHES.delete(sel); return true; };
  // The wrap machinery behind patch — before/after/replace hooks, trace, and restore.
  function wrapTarget(sel, tgt, member, hooks) {
    if (typeof tgt[member] !== 'function') return { ok: false, reason: 'not-a-method', ref: sel };
    let before, after, replace, label;
    try { before = compileHook(hooks.before); after = compileHook(hooks.after); replace = compileHook(hooks.replace); label = compileHook(hooks.label); }
    catch (e) { return { ok: false, reason: 'bad-hook', error: (e && e.message) || String(e) }; }
    if (PATCHES.has(sel)) restore(sel);              // re-patching the same selector replaces
    const hadOwn = Object.prototype.hasOwnProperty.call(tgt, member);
    const orig = tgt[member];
    const errors = [];
    // trace:true records each call {i (shared seq), t (ms since the shared epoch), args, ret[, threw]} into
    // a ring buffer — read via patch_calls (per-sel, or merged across patches). The runtime companion to
    // coir's STATIC command flow: confirm real order + timing live.
    const trace = !!hooks.trace; const traceMax = hooks.traceMax || 200; const calls = []; const t0 = patchEpoch();
    const wrapper = function (...args) {
      // Stamp seq/depth/label on ENTRY, not at the trace push below (which happens after the original
      // returns). Three reasons, all load-bearing: a nested call returns FIRST, so exit-stamping would order
      // a caller after its own callee; depth must be read before the callee increments it; and `label` must
      // see the receiver as it was on the way IN — MacroCommand.execute ends with `this.subCommands.splice(0)`,
      // so a label reading self.subCommands at exit reports an empty list on every macro, every time.
      let a = args; const started = Date.now(); const seq = trace ? patchSeq() : 0;
      const depth = trace ? patchDepth(1) - 1 : 0;
      if (before) { try { const r = before(a, this); if (Array.isArray(r)) a = r; } catch (e) { errors.push('before: ' + ((e && e.message) || e)); } }
      let lbl;
      if (trace && label) { try { lbl = label(a, this); } catch (e) { errors.push('label: ' + ((e && e.message) || e)); } }
      let ret, threw = null;
      try { ret = replace ? replace(a, this) : orig.apply(this, a); } catch (e) { threw = e; }   // orig/replace throw still propagates (below)
      if (after && !threw) { try { const r = after(a, ret, this); if (r !== undefined) ret = r; } catch (e) { errors.push('after: ' + ((e && e.message) || e)); } }
      if (trace) {
        patchDepth(-1);   // before the push, and before the rethrow below — every escape path is past this point
        // A label REPLACES args: a labelled hook is one whose caller already said what it wants recorded, and
        // these hooks' raw args (a Notification object) truncate into noise that costs tokens per row.
        calls.push({ i: seq, d: depth, t: started - t0, ...(lbl !== undefined ? { label: traceVal(lbl) } : { args: traceVal(a) }), ...(threw ? { threw: (threw && threw.message) || String(threw) } : { ret: traceVal(ret) }) });
        if (calls.length > traceMax) calls.shift();
      }
      if (threw) throw threw;
      return ret;
    };
    try { tgt[member] = wrapper; } catch (e) { return { ok: false, reason: 'unwritable', error: (e && e.message) || String(e) }; }
    PATCHES.set(sel, { target: tgt, member, hadOwn, orig, errors, calls, trace });
    return { ok: true, ref: sel, method: member, hooks: ['before', 'after', 'replace', 'label'].filter((k) => hooks[k]), ...(trace ? { trace: true } : {}) };
  }
  function patchImpl(sel, hooks = {}) {
    let comp, member;
    try { const p = splitMember(sel); const n = resolve(root(), rt, p.path); if (!n) return { ok: false, reason: 'not-found', ref: sel }; comp = rt.getComponent(n, p.comp); member = p.member; }
    catch (e) { return { ok: false, reason: 'bad-selector', error: (e && e.message) || String(e) }; }
    if (!comp) return { ok: false, reason: 'no-component', ref: sel };
    return wrapTarget(sel, comp, member, hooks);
  }
  // Read a traced patch's recorded calls (empty if the patch wasn't trace:true / doesn't exist). NO sel →
  // the MERGED timeline across every traced patch: each call tagged with its `sel`, ordered by the shared
  // seq — the cross-method question ("what actually ran, in what order") that a per-selector read can't
  // answer without the caller hand-merging origins that used to be incomparable. `traced` names the patches
  // in scope, so an empty timeline reads as "these were armed, nothing fired" rather than an ambiguous blank.
  function patchCallsImpl(sel) {
    if (sel) { const p = PATCHES.get(sel); return { ok: !!p, ref: sel, calls: p && p.calls ? p.calls.slice() : [] }; }
    const traced = []; const calls = [];
    for (const [k, p] of PATCHES) { if (!p.trace) continue; traced.push(k); for (const c of p.calls) calls.push({ sel: k, ...c }); }
    calls.sort((a, b) => a.i - b.i);
    // `dt` (gap from the previous row) is the merged view's payload, not a convenience. Measured on a real
    // chain, 96 of 102 sends land in four same-millisecond bursts and everything interesting is the silence
    // BETWEEN them (+134ms board animation, +1848ms result animation) — a column of near-identical `t`s hides exactly
    // the thing you opened the timeline to find. Only meaningful once merged, hence not recorded per patch.
    let prev = 0;
    for (const c of calls) { const dt = c.t - prev; prev = c.t; c.dt = dt; }
    return { ok: true, traced, calls };
  }
  function patchClearImpl(sel) {
    const errsOf = (k) => { const p = PATCHES.get(k); return p && p.errors.length ? p.errors.slice() : null; };
    if (sel) { const he = errsOf(sel); const ok = restore(sel); return { ok: true, cleared: ok ? [sel] : [], ...(he ? { hookErrors: { [sel]: he } } : {}) }; }
    const all = [...PATCHES.keys()]; const hookErrors = {};
    for (const k of all) { const he = errsOf(k); if (he) hookErrors[k] = he; }
    for (const k of all) restore(k);
    delete target.__copsePatchEpoch; delete target.__copsePatchSeq;   // nothing left to compare against → next patch starts a fresh timeline
    return { ok: true, cleared: all, ...(Object.keys(hookErrors).length ? { hookErrors } : {}) };
  }

  const api = {
    snapshot: (opts) => snapshot(root(), rt, opts),
    interactive: (opts) => snapshot(root(), rt, { onlyInteractive: true, reachability: true, ...opts }), // pressable list, with reachability
    // press is the ONE primitive an engine may need to replace outright rather than adapt: Cocos
    // CALLS the wired handler (reachability an opt-in gate), while an engine with no serialized
    // handlers must drive real input through its own pipeline and is therefore inherently gated
    // (docs/ENGINES.md §4). An engine that supplies `engine.press` owns the whole contract — it
    // must return the same `{ok, ref, drove, …}` shape so callers stay engine-agnostic.
    press: engine.press ? (path, opts) => engine.press(path, opts) : (path, opts) => press(root(), rt, path, opts),
    get: (sel) => get(root(), rt, sel),
    call: (sel, ...args) => call(root(), rt, sel, args),
    reachable: (sel) => reachable(root(), rt, sel),       // { reachable, blockedBy }
    // Node-anchored VISUAL manifest (screen rect + dynamic mask rects in viewport CSS px) — the companion to
    // `reachable`; the driver screenshots + downsamples + compares (src/sensors/pixel.js). Engine-supplied.
    visualManifest: (sel) => engine.visualManifest(sel),
    probe: () => engine.probe(),                          // engine-coupling self-diagnostic
    logs: (since = 0) => (target.__copseLogs || []).filter((l) => l.t > since), // console + uncaught errors
    patch: (sel, hooks) => patchImpl(sel, hooks),         // wrap a live method to verify a fix pre-rebuild
    patch_clear: (sel) => patchClearImpl(sel),            // restore patched method(s)
    patch_calls: (sel) => patchCallsImpl(sel),            // a trace:true patch's recorded calls (order/timing); no sel → merged across all traced patches
    // ---- the eval context: builtins + the active profile's helpers (src/core/profile.js) ----
    // The driver's eval runs every expression with `ctx` in scope, so find()/tap()/until()/state()… are
    // bare names there. installProfiles() picks the profile for THIS page and compiles its helpers into
    // ctx; help() is the interface card; enterTick() runs one tick of the profile's enter recipe.
    ctx,
    installProfiles: (list) => installProfiles(ctx, list, target),
    ensureProfile: () => ensureActive(ctx, target),   // re-try detect if none applied yet (the driver calls it before each eval)
    help: () => card(ctx, target),
    enterTick: (o) => enterTick(ctx, target, o),
    enterBudget: () => enterBudget(target),
    rt, // exposed for ad-hoc poking from a console
  };
  return api;
}
