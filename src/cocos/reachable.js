// @ts-check
// The reachability signal, split out of runtime.js because it is half the engine code on its own.
// `makeReachable(cc)` is SELF-CONTAINED re: cc CLASS resolution — it re-resolves the cc classes it needs (the
// same feature-probe/fallback ladder runtime.js uses), so it has no dependency on the base runtime. Its imports
// are the shared node→ref path helper (refpath.js), so this and visual.js emit the same ref grammar, and geom.js
// for camera/visibility. `camOf`/`visibleOf` used to be duplicated here AND in visual.js, with both headers
// promising to keep them in lockstep by hand; geom.js makes that structural.
//
// Best-effort geometric reachability (Rung 2+3): replay the engine's input z-order over the live
// tree. See the returned method's contract below + CLAUDE.md "Capability boundary" for the honest
// limits (no alpha hit-areas, no event-penetration, single-frame; answers "would a TOUCH reach it").
import { refOf } from '../core/refpath.js';
import { camOf, collectCameras, visibleOf } from './geom.js';

// camOf (node → its rendering camera) and visibleOf (opacity/scale collapse, up the chain) live in
// geom.js — shared with visual.js, which needs the identical answers.

/**
 * Build the `reachable(node)` / `reachableBatch()` methods over a live `cc`. Self-contained — resolves the classes it
 * needs from `cc` (with the same tree-shake-safe class-NAME-string fallback runtime.js uses), so
 * it shares nothing with the base runtime. Cross-Cocos-version strategy: PROBE capabilities at
 * runtime, never branch on a version string (protected/forked builds lie); degrade down a ladder
 * to a public-API floor and fail LOUD ('unsure') instead of guessing.
 * @param {any} cc
 * @typedef {{reachable:boolean|'unsure', reachableFraction?:number, partial?:boolean, blockedBy?:string|null, occludedBy?:string|null, visible?:boolean, reason?:string, via?:{consumer:string,camera:string}}} Reachability
 * @returns {{reachable:(n:any)=>Reachability, reachableBatch:(o?:{centreOnly?:boolean, occlusion?:boolean})=>(n:any)=>Reachability}}
 */
export function makeReachable(cc) {
  const { Button, UITransform, BlockInputEvents, Vec2, Vec3 } = cc;
  const UIRenderer = cc.UIRenderer || cc.Renderable2D; // the 2D-renderable base (Sprite/Label/…) — visual-occlusion probe
  // Some builds don't expose every class as a `cc.*` global (tree-shaking) — `cc.UITransform` was UNDEFINED on a
  // real 3.8.6 preview, which silently made reachable() return 'unsure' for EVERY button. getComponent accepts the
  // registered class-NAME string regardless, so fall back to it (verified: 'cc.UITransform' resolves when the class doesn't).
  const UIT = UITransform || 'cc.UITransform';
  const UIR = UIRenderer || 'cc.UIRenderer';
  const BIE = BlockInputEvents || 'cc.BlockInputEvents';
  const BTN = Button || 'cc.Button';

  // ---- version-adaptive reachability primitives (Rung 2+3) -----------------------------------
  const batcher2d = () => { const r = cc.director && cc.director.root; return (r && (r.batcher2D || r._batcher)) || null; };
  let _caps = null;
  const caps = (sampleUT) => {
    if (_caps) return _caps;
    const b = batcher2d();
    let hasCamPrio = false; try { hasCamPrio = !!sampleUT && typeof sampleUT.cameraPriority === 'number'; } catch { /* */ }
    _caps = {
      version: cc.ENGINE_VERSION || cc.VERSION || '?',
      hasGetFirstRenderCamera: !!b && typeof b.getFirstRenderCamera === 'function',
      hasCameraPriority: hasCamPrio,
    };
    return _caps;
  };
  // Does a node carry a USER pointer listener (a custom button's click / touch-* on()), not cc.Button's
  // own? Same _eventProcessor walk + identity filter as codeHandlers — the listener-table consumer tier.
  const hasPtrListener = (n) => {
    const ep = n._eventProcessor; if (!ep) return false;
    const btn = Button ? n.getComponent(Button) : null;
    for (const key of ['capturingTarget', 'bubblingTarget', '_capturingTarget', '_bubblingTarget']) {
      const inv = ep[key]; if (!inv) continue;
      const table = inv._callbackTable || inv.callbackTable; if (!table) continue;
      for (const type of Object.keys(table)) {
        if (type !== 'click' && type.indexOf('touch-') !== 0) continue;
        const infos = (table[type].callbackInfos || table[type]._callbackInfos) || [];
        for (const ci of infos) if (ci && !(btn && ci.target === btn)) return true;
      }
    }
    return false;
  };
  // Is `n` an input consumer, by which tier? Ladder, all feature-detected (most -> least authoritative):
  //   engine   — NodeEventProcessor.shouldHandleEventTouch (3.4+) = the engine's own pointer-dispatch-list
  //              membership, the exact criterion (catches a raw touch-listener overlay a class check misses)
  //   listener — a user node.on('click'/'touch-*') (older engines, or when shouldHandleEventTouch is mangled)
  //   class    — a cc.Button / cc.BlockInputEvents (the public-API floor)
  const consumerTier = (n) => {
    const ep = n._eventProcessor;
    // ADDITIVE: shouldHandleEventTouch===true catches a raw touch-listener overlay the class check misses,
    // but a `false` must NOT short-circuit — a cc.Button is a consumer even when the getter momentarily
    // reads false (returning the raw value here wrongly EXCLUDED a real Button on a live build).
    if (ep && ep.shouldHandleEventTouch === true) return 'engine';
    if (hasPtrListener(n)) return 'listener';
    if (n.getComponent(BTN) || n.getComponent(BIE)) return 'class';
    return null;
  };
  // node -> its render camera. Authoritative via batcher2D.getFirstRenderCamera (3.6+): a NULL result means
  // the node isn't rendered -> not hittable (no cams[0] guess). Older engines fall back to the camOf heuristic.
  // IMPORTANT: getFirstRenderCamera returns the low-level render-pipeline Camera, NOT the cc.Camera COMPONENT —
  // and only the component's worldToScreen is correct (the raw one returned (0,0) on a live 3.x preview). So we
  // map the returned scene-camera back to its owning component (`comp.camera === raw`) for projection; the raw
  // result is used only for the authoritative rendered/not-rendered decision.
  const renderCamOf = (n, cams) => {
    const b = batcher2d();
    if (b && typeof b.getFirstRenderCamera === 'function') {
      let raw; try { raw = b.getFirstRenderCamera(n); } catch { raw = undefined; }
      if (raw !== undefined) {
        if (!raw) return { cam: null, authoritative: true }; // engine says it isn't rendered
        const comp = cams.find((c) => c === raw || c.camera === raw || c._camera === raw);
        return { cam: comp || camOf(n, cams), authoritative: true };
      }
    }
    return { cam: camOf(n, cams), authoritative: false };
  };
  // node -> draw-order camera priority: authoritative UITransform.cameraPriority (3.6+) else camOf's.
  const camPriorityOf = (n, cams, c) => {
    if (c.hasCameraPriority) { try { const ut = n.getComponent(UIT); const p = ut && ut.cameraPriority; if (typeof p === 'number') return p; } catch { /* */ } }
    const cam = camOf(n, cams); return (cam && cam.priority) || 0;
  };
  // World sample points across the node's rect: corners (inset, so they land INSIDE the rect, not on
  // the exact boundary) + center, from `getBoundingBoxToWorld` — the same world-AABB projection the
  // single-point check used (proven to hitTest on real builds), now scale/rotation-aware via the engine.
  const CORNERS = [[0.05, 0.05], [0.95, 0.05], [0.05, 0.95], [0.95, 0.95]], CENTRE = [0.5, 0.5];
  const samplePoints = (n, centreOnly) => {
    const ut = n.getComponent(UIT); if (!ut) return [];
    let box; try { box = ut.getBoundingBoxToWorld(); } catch { return []; }
    if (!box) return [];
    return (centreOnly ? [CENTRE] : [...CORNERS, CENTRE]).map((f) => new Vec3(box.x + f[0] * box.width, box.y + f[1] * box.height, 0));
  };

  // THE SCENE INDEX — everything a reachability answer needs that does not depend on WHICH node is asked about,
  // gathered in one walk. Asking about one button costs that walk anyway; asking about every button used to
  // repeat it (and re-derive each node's draw key through indexOf up the chain) per button.
  //   order — draw order under one camera: position in the depth-first walk. That is exactly the comparison of
  //           two sibling-index chains (an ancestor's chain is a prefix, and sorts first).
  //   end   — the last `order` inside the node's subtree, so ancestry is a range check.
  // Only valid for the tree as it is RIGHT NOW: built and dropped inside one synchronous call, never kept.
  // It visits nodes the caller never asked about, some half torn down, so it reads only what a plain per-node scan
  // would: nothing but `children` on an inactive node, and a renderer's visibility not until it is actually in the
  // way (`shown`). A getter that throws on an unrelated node must not take the whole answer down.
  const byKeyDesc = (a, b) => b.prio - a.prio || b.order - a.order;   // top-most first
  const indexScene = (root, cams, c, occlusion) => {
    const at = new Map(), consumers = [], renderers = []; let order = 0;
    (function walk(x) {
      const e = { node: x, ut: null, prio: 0, order: order++, end: 0, bad: null, vis: null };
      at.set(x, e);
      if (x.activeInHierarchy !== false && x.getComponent && (e.ut = x.getComponent(UIT))) {
        const consumer = consumerTier(x), renderer = occlusion && x.getComponent(UIR);
        if (consumer) { e.prio = camPriorityOf(x, cams, c); consumers.push(e); }
        // no priority to sort by → first in line; the error counts only if this renderer turns out to be in the way
        else if (renderer) { try { e.prio = camPriorityOf(x, cams, c); } catch (err) { e.prio = Infinity; e.bad = { err }; } }
        if (renderer) renderers.push(e);
      }
      for (const ch of x.children || []) walk(ch);
      e.end = order - 1;
    })(root);
    return { at, consumers: consumers.sort(byKeyDesc), renderers: renderers.sort(byKeyDesc) };
  };
  const shown = (e) => { if (e.vis === null) e.vis = visibleOf(cc, e.node); if (e.vis && e.bad) throw e.bad.err; return e.vis; };
  const hits = (ut, p) => { try { return !!ut.hitTest(p); } catch { return false; } };   // coord-space mismatch → no hit

  // Best-effort geometric reachability (Rung 2+3): replay the engine's input z-order over the live
  // tree. Consumer set = consumerTier (engine shouldHandleEventTouch -> listener -> Button/BIE),
  // ordered top-most first by [render-camera priority, …sibling-index]. Sample the button's OWN rect at
  // multiple points; the CENTRE (the tappable point) DECIDES, the corners only inform the fraction. Signals:
  //   • reachable: true | 'unsure' | false — would a TOUCH reach it. CENTRE self -> true (corners covered
  //     -> still tappable, flagged partial); CENTRE blocked -> false (names blockedBy); CENTRE missed ->
  //     'unsure' (no UITransform/camera/projection/hit, authoritative getFirstRenderCamera===null, or covered
  //     by a non-consumer) — fail LOUD, never a confident pass.
  //   • reachableFraction (0..1) + partial; blockedBy — the top INPUT consumer covering the centre / most corners.
  //   • occludedBy — an opaque RENDERER drawn on top, hiding it VISUALLY (input ignores opacity, so
  //     this never flips reachable). Best-effort, centre-point, no alpha hit-areas.
  //   • via:{consumer,camera} — which detection tier resolved it (provenance for cross-version trust).
  // `scene` caches what the nodes of one batch share; `centreOnly` skips the corner samples, `occlusion:false` the
  // occludedBy pass — for callers that don't report those fields. Neither can change `reachable`.
  /** @param {any} n @param {{cams?:any[], index?:any}} scene @param {{centreOnly?:boolean, occlusion?:boolean}} [o] @returns {Reachability} */
  const evaluate = (n, scene, { centreOnly = false, occlusion = true } = {}) => {
    const visible = visibleOf(cc, n); // separate signal (opacity/scale === 0) — never affects `reachable`
    const root = cc.director.getScene();
    const ui = n.getComponent(UIT); if (!ui) return { reachable: 'unsure', blockedBy: null, visible, reason: 'no-uitransform' };
    const c = caps(ui);
    const cams = scene.cams || (scene.cams = collectCameras(cc, root));   // name-string fallback: `cc.Camera` is undefined on some release builds
    if (!cams.length) return { reachable: 'unsure', blockedBy: null, visible, reason: 'no-camera' };
    const rc = renderCamOf(n, cams);
    const via = { consumer: consumerTier(n) || 'forced', camera: rc.authoritative ? 'render' : 'heuristic' };
    // authoritative getFirstRenderCamera returned null → the engine wouldn't render/hit-test it → not reachable.
    if (rc.authoritative && !rc.cam) return { reachable: false, blockedBy: null, visible, reason: 'no-render-camera', via };
    const useCam = rc.cam || camOf(n, cams);
    const idx = scene.index || (scene.index = indexScene(root, cams, c, occlusion));
    // the target is ALWAYS a candidate, consumer or not (inactive too), at its own place in the draw order
    const seen = idx.at.get(n);
    const me = { node: n, ut: ui, prio: camPriorityOf(n, cams, c), order: seen ? seen.order : -1, end: seen ? seen.end : -1 };
    const related = (e) => (e.order <= me.order && me.order <= e.end) || (me.order <= e.order && e.order <= me.end);   // itself, an ancestor or a descendant
    const topAt = (p) => {
      let asked = false;   // has the target had its turn, at its own place in the order?
      for (const e of idx.consumers) {
        if (!asked && byKeyDesc(me, e) <= 0) { asked = true; if (hits(ui, p)) return me; }
        if (e.node !== n && hits(e.ut, p)) return e;
      }
      return !asked && hits(ui, p) ? me : null;
    };
    // MULTI-POINT: over the button's own rect, what FRACTION of sample points have it (or anc/desc) on top?
    // CENTRE-primary: the centre (the LAST sample) is the tappable truth and DECIDES reachable; the corners
    // only inform the fraction.
    const pts = samplePoints(n, centreOnly);
    let self = 0, blocked = 0; const blockers = {};
    let centerState = 'miss', centerBlocker = null, centrePoint = null;
    for (let i = 0; i < pts.length; i++) {
      let sp = null; try { const o = new Vec3(); useCam.worldToScreen(pts[i], o); sp = new Vec2(o.x, o.y); } catch { /* projection failed */ }
      if (!sp) continue;
      const centre = i === pts.length - 1; if (centre) centrePoint = sp;
      const top = topAt(sp);
      if (!top) continue;
      if (related(top)) { self++; if (centre) centerState = 'self'; continue; }
      const ref = refOf(top.node, root); blocked++; blockers[ref] = (blockers[ref] || 0) + 1;
      if (centre) { centerState = 'blocked'; centerBlocker = ref; }
    }
    // occludedBy — best-effort VISUAL occlusion at the centre (an opaque renderer drawn ABOVE; input ignores
    // opacity, so this is a SEPARATE signal that never flips `reachable`). No alpha hit-areas. Top-most first,
    // so the first hit is the answer and nothing below the target needs asking.
    let occ = null;
    if (centrePoint && occlusion) for (const e of idx.renderers) {
      if (byKeyDesc(e, me) >= 0) break;
      if (!related(e) && hits(e.ut, centrePoint) && shown(e)) { occ = e.node; break; }
    }
    // The CENTRE decides reachable: self → true (corners covered → still tappable at the centre, flagged
    // `partial`); blocked → false (an overlay covers the tap point; names the blocker); missed → 'unsure'.
    const considered = self + blocked;
    const frac = considered ? self / considered : 0;
    const reachable = /** @type {boolean|'unsure'} */ (centerState === 'self' ? true : centerState === 'blocked' ? false : 'unsure');
    const out = { reachable, reachableFraction: Math.round(frac * 100) / 100, visible, via };
    if (reachable === 'unsure' && considered === 0) out.reason = 'no-hit';
    if (reachable === false) out.blockedBy = centerBlocker;
    else if (reachable === true && frac < 1) { out.partial = true; out.blockedBy = Object.keys(blockers).sort((a, b) => blockers[b] - blockers[a])[0] || null; }
    if (occ) out.occludedBy = refOf(occ, root); // touch may reach but an opaque sprite hides it
    return out;
  };
  return {
    reachable: (n) => evaluate(n, {}),
    reachableBatch: (o) => { const scene = {}; return (n) => evaluate(n, scene, o); },
  };
}
