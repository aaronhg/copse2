// @ts-check
// The Cocos `cc.*` adapter for copse2 + the `window.__copse` installer. This is the
// ONLY engine-coupled file (plus reachable.js, split out of it); everything in core/
// is pure over the Runtime shape. Injected into a running Cocos 3.x WebGL game
// (dev/preview, where `cc` is reachable).
//
// Two installers over ONE runtime (cocosRuntime = base + `reachable`):
//   • install(cc)      — the full bridge (dist/copse.inject.cocos.js): eval context + profiles + the driver
//                        surface + the load surface below. A SUPERSET of the probe bridge.
//   • installProbe(cc) — the load surface only (dist/copse.inject.cocos.probe.js, mast): loadMetrics, the
//                        `--until` conditions, the tree recorder, find/press/reachable.
import { snapshot, resolve, press, reachable, walkTree } from '../core/index.js';
import { makeBridge } from '../core/bridge.js';
import { makeReachable } from './reachable.js';
import { makeVisualManifest, frameRectToViewport } from './visual.js';
import { probe } from './probe.js';
import { makeCocosSurface, findAnchors } from './anchors.js';
import { namedRefs } from '../core/anchors.js';
import { refOf } from '../core/refpath.js';
import { synthTap } from './geom.js';
import { makeTreeRecorder } from './tree-record.js'; // live node-tree recorder (continuous-stream drain)
import { safeBool } from '../core/eval-cond.js';

const stripCc = (t) => (typeof t === 'string' && t.startsWith('cc.') ? t.slice(3) : t);

// Node-structural events the engine itself registers (UITransform/Node internals) —
// filtered out of codeHandlers so only USER node.on() listeners remain. (mouse-* is
// dropped by prefix; Button's own touch-* is dropped by target identity.)
const ENGINE_EVENTS = new Set([
  'transform-changed', 'size-changed', 'anchor-changed', 'parent-changed',
  'active-in-hierarchy-changed', 'child-added', 'child-removed', 'child-reorder',
  'sibling-order-changed', 'childrenSiblingOrderChanged', 'node-destroyed',
  'layer-changed', 'mobility-changed', 'scene-changed-for-persists',
]);

// `click` is not one: only cc.Button turns a touch into it, so without a Button no player can cause it.
const PRESS_EVENTS = new Set(['touch-start', 'touch-end']);
// Engine components that listen for touches on their own node: a touch there scrolls, drags, types or is swallowed. PageView is a ScrollView.
const ENGINE_LISTENERS = ['BlockInputEvents', 'ScrollView', 'Slider', 'EditBox', 'RichText'];

/**
 * The engine-coupled BASE runtime: everything except `reachable`. Pure over `cc` — no reachability
 * (that's reachable.js, attached only by the full `cocosRuntime`). Enough to drive handlers
 * (`press`/`call`), read state (`get`), and surface code handlers (`codeHandlers`).
 * @param {any} cc
 */
function baseRuntime(cc) {
  const { Button } = cc;
  const CLICK = Button?.EventType?.CLICK ?? 'click';
  const typeName = (c) => c?.constructor?.name || 'Unknown';
  /** Every listener on `n` that is not cc.Button's own: visit(type, info); returning true stops. Compared by object: names are mangled. */
  const listeners = (n, visit) => {
    const ep = n._eventProcessor; if (!ep) return false;
    const btn = Button ? n.getComponent(Button) : null;
    for (const key of ['capturingTarget', 'bubblingTarget', '_capturingTarget', '_bubblingTarget']) {
      const inv = ep[key]; if (!inv) continue;
      const table = inv._callbackTable || inv.callbackTable; if (!table) continue;
      for (const type of Object.keys(table)) {
        for (const ci of (table[type].callbackInfos || table[type]._callbackInfos) || []) {
          if (ci && !(btn && ci.target === btn) && visit(type, ci) === true) return true;
        }
      }
    }
    return false;
  };

  return {
    name: (n) => n.name,
    children: (n) => n.children || [],
    isActive: (n) => !!n.activeInHierarchy,
    components: (n) => (n.components || []).map((c) => ({ type: typeName(c), raw: c })),
    // getComponent accepts a class or a registered class-name string across versions;
    // try the name as-given, then the cc-built-in class, then the stripped name (when that is a different name).
    getComponent: (n, type) => {
      const bare = stripCc(type);
      return n.getComponent(type) || (cc[bare] && n.getComponent(cc[bare])) || (bare !== type && n.getComponent(bare))
        || (!cc[bare] && bare === type && n.getComponent(`cc.${type}`)) || null;   // `cc` without the class: its registered name still works
    },
    readProp: (c, p) => c[p],
    // node intrinsics for the tree recorder: LOCAL position (3.x Vec3 / 2.x x,y) rounded to drop sub-pixel
    // jitter, and opacity (3.x UIOpacity component / 2.x node.opacity). null when unavailable.
    position: (n) => { try { const p = n.position || (n.x != null ? { x: n.x, y: n.y } : null); return p ? [Math.round(p.x), Math.round(p.y)] : null; } catch { return null; } },
    opacity: (n) => { try { const o = cc.UIOpacity ? n.getComponent(cc.UIOpacity) : null; return o ? o.opacity : (typeof n.opacity === 'number' ? n.opacity : null); } catch { return null; } },
    callMethod: (c, m, args) => (typeof c[m] === 'function' ? c[m](...args) : undefined),
    asButton: (n) => (Button ? n.getComponent(Button) : n.getComponent('cc.Button')) || null,
    isInteractable: (b) => b.interactable !== false,
    // The game's own button component usually has cc.Button's switch under the same name; false on any component means "not now".
    touchEnabled: (n) => !(n.components || []).some((c) => { try { return c.interactable === false; } catch { return false; /* a getter of the game's: no answer is not a no */ } }),
    // A button without cc.Button: a node the GAME listens to for a press. The engine's own listeners don't count (a mask, a
    // scroll area, a slider: pressing that would move it), nor does a node that only follows a drag.
    touchable: (n) => listeners(n, (type, ci) => PRESS_EVENTS.has(type) && !ENGINE_LISTENERS.some((k) => {
      const K = cc[k] || (cc.js && cc.js.getClassByName && cc.js.getClassByName(`cc.${k}`)); return !!K && ci.target instanceof K;
    })),
    clickHandlers: (b) =>
      (b.clickEvents || []).map((h) => ({
        target: h.target?.name,
        component: h._componentName || h.component,
        handler: h.handler,
        data: h.customEventData,
      })),
    // Run each serialized clickEvent the way the Button does internally.
    fireClickHandlers: (b) => {
      const hs = b.clickEvents || [];
      for (const h of hs) if (typeof h.emit === 'function') h.emit([b]);
      return hs.length;
    },
    emitClick: (n, b) => {
      // Unguarded on purpose: `emit` is a no-op when there are no `on('click')` listeners, but a listener
      // that THROWS must surface (the "doesn't-crash" signal) — matching fireClickHandlers, which also
      // propagates. A swallowed throw here would let `press` return ok:true over a genuinely broken handler.
      n.emit(CLICK, b);
    },

    // Synthesize a tap (touch-start → touch-end) on the node so buttons wired via raw
    // `node.on(TOUCH_*)` (not `click`) actuate — some games do this. The touch
    // is placed at the node's screen centre (same space worldToScreen/hitTest use) so a
    // handler's inside-node check on TOUCH_END passes. Best-effort: returns false if the
    // engine shapes don't line up (older/newer EventTouch signatures, no camera).
    // START → TOUCH_END: the ACTUATION phase pair, so a Button's own inside-node check on TOUCH_END
    // passes and its handler runs. (The probe path in installProbe passes endType:'cancel' to observe a
    // touch WITHOUT actuating — same code, one parameter. See geom.js `synthTap`.)
    emitTouch: (n) => synthTap(cc, n, { endType: 'end' }),

    // USER node.on() listeners, read from the engine's NodeEventProcessor. Filters out
    // engine-internal node events + mouse-* + the Button's OWN touch listeners, leaving
    // real handlers (a `click`, or a non-Button `touch-*` like an input-swallowing mask).
    // Identity (target object) survives minification; names (fn/target class) often don't.
    codeHandlers: (n) => {
      const out = [];
      listeners(n, (type, ci) => {
        if (ENGINE_EVENTS.has(type) || type.indexOf('mouse-') === 0) return;
        out.push({ type, fn: (ci.callback && ci.callback.name) || undefined, target: (ci.target && ci.target.constructor && ci.target.constructor.name) || undefined });
      });
      return out;
    },
  };
}

/**
 * The FULL copse2 Runtime over a live `cc`: base + best-effort `reachable` (z-order / occlusion).
 * @param {any} cc @returns {import('../core/index.js').Runtime}
 */
export function cocosRuntime(cc) {
  return { ...baseRuntime(cc), ...makeReachable(cc) };
}

/**
 * Find the live `cc` engine, walking this window and its **same-origin** (i)frames
 * (games are often inside a nested iframe). Cross-origin frames throw on access and
 * are skipped — for those, inject INTO that frame instead (the puppeteer driver does
 * this via `page.frames()`; a console paste, via the DevTools frame selector).
 * @param {any} [win] @param {number} [depth] @returns {any|null}
 */
export function findCC(win = globalThis, depth = 0) {
  try { if (win.cc && win.cc.director && win.cc.director.getScene) return win.cc; } catch { /* cross-origin */ }
  if (depth > 6) return null;
  let frames; try { frames = win.frames; } catch { return null; }
  for (let i = 0; i < (frames ? frames.length : 0); i++) {
    try { const c = findCC(frames[i], depth + 1); if (c) return c; } catch { /* cross-origin */ }
  }
  return null;
}

/**
 * OPT-IN console capture: patch `console.*` + uncaught errors into a capped ring buffer,
 * readable via `__copse.logs(since?)`. **Not run by default** — patching `console.*` makes it
 * non-native, which can trip `isNative` guards (some builds wipe their own globals when they
 * detect a patched `console`). The puppeteer driver captures console passively over CDP instead;
 * only call this for a console-paste where you want `__copse.logs()`. Idempotent.
 * @param {any} [target] @param {number} [max]
 */
export function startLogCapture(target = globalThis, max = 1000) {
  if (target.__copseLogs) return target.__copseLogs;
  const buf = []; target.__copseLogs = buf;
  const safe = (a) => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); } };
  const push = (level, text, extra) => { buf.push({ level, text, t: Date.now(), ...extra }); if (buf.length > max) buf.shift(); };
  const c = target.console || (typeof console !== 'undefined' ? console : null);
  if (c) for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = c[k];
    if (typeof orig !== 'function') continue;
    c[k] = (...args) => { try { push(k, args.map(safe).join(' ')); } catch { /* ignore */ } return orig.apply(c, args); };
  }
  try {
    if (target.addEventListener) {
      target.addEventListener('error', (e) => push('error', e.message || String(e.error || 'error'), { stack: e.error && e.error.stack }));
      target.addEventListener('unhandledrejection', (e) => push('error', 'unhandledrejection: ' + safe(e.reason)));
    }
  } catch { /* ignore */ }
  return buf;
}

/**
 * Build the in-page `visualManifest(sel)` — resolve sel→node, project its screen rect + dynamic mask rects
 * to VIEWPORT CSS px (via the game-canvas metrics), the geometry a driver needs to sign a node's pixels.
 * SHARED by install() (the full QA surface) and installProbe() (so mast's `--until drawn:` can read a node's
 * rect for its gated pixel confirm) — one implementation, not two. `rect:null` (+ reason) when unprojectable.
 * @param {any} cc @param {any} rt @returns {(sel:string)=>any}
 */
function makeVisualManifestFn(cc, rt) {
  const manifestOf = makeVisualManifest(cc);
  // Game-canvas metrics for the frame→viewport map (engine/DOM glue — the pure transform is in visual.js).
  const canvasMetrics = () => {
    const canvas = (cc.game && cc.game.canvas) || (typeof document !== 'undefined' && document.querySelector && document.querySelector('canvas')) || null;
    if (!canvas) return null;
    const bcr = (canvas.getBoundingClientRect && canvas.getBoundingClientRect()) || null;
    return { fw: canvas.width, fh: canvas.height, left: bcr ? bcr.left : 0, top: bcr ? bcr.top : 0, cssW: bcr ? bcr.width : canvas.width, cssH: bcr ? bcr.height : canvas.height };
  };
  return (sel) => {
    const n = resolve(cc.director.getScene(), rt, sel);
    if (!n) return null;
    const m = manifestOf(n);
    const cm = canvasMetrics();
    if (!m.rect || !cm) return { ref: m.ref || sel, rect: null, maskRects: [], visible: m.visible, via: m.via, reason: cm ? (m.reason || 'no-rect') : 'no-canvas' };
    // frameRectToViewport still returns null when the canvas momentarily has 0 width/height (resize / scene
    // transition) — canvasMetrics is truthy but fw/fh are 0. Don't return rect:null with no reason.
    const rect = frameRectToViewport(m.rect, cm);
    if (!rect) return { ref: m.ref, rect: null, maskRects: [], visible: m.visible, via: m.via, reason: 'no-canvas-size' };
    return { ref: m.ref, visible: m.visible, via: m.via, rect, maskRects: m.maskRects.map((r) => frameRectToViewport(r, cm)).filter(Boolean) };
  };
}

/**
 * Install the FULL bridge as `target.__copse` (default `globalThis`/`window`). The
 * driver then calls e.g. `__copse.snapshot()` / `__copse.press('Canvas/ShopBtn')`.
 * @param {any} cc @param {any} [target]
 */
export function install(cc, target = globalThis) {
  // NOTE: we deliberately do NOT startLogCapture() here — patching the page's `console.*`
  // makes them non-native, which can trip `isNative` guards (some builds wipe their own globals
  // when they detect a patched `console`). The puppeteer driver captures console passively via CDP
  // (`page.on('console')`) instead — no page-visible patching. For console-paste use
  // where you want `__copse.logs()`, opt in explicitly with `copse.startLogCapture()`.
  const rt = cocosRuntime(cc);
  const root = () => cc.director.getScene();

  // ---- the ENGINE PORT: the only things src/core/bridge.js can't do without knowing it's Cocos ----
  // Everything else on `__copse` (the eval context + profiles / patch / the read+drive surface) is
  // engine-blind and lives in core/bridge.js, shared with any future engine layer (docs/ENGINES.md).

  // node→screen-rect projection is the shared `visualManifest` (viewport CSS px, resolution-policy
  // correct) — `screenshot` reuses its `.rect` for clipping, so there's ONE projection, not two.
  const visualManifest = makeVisualManifestFn(cc, rt);

  const api = makeBridge({
    rt,
    root,
    target,
    engine: {
      visualManifest,
      probe: () => probe(cc, target),               // reads the active profile off `target`
    },
  });
  // anchors(): which nodes carry a GAME-authored component, and what is callable on it. On a dev
  // build `snapshot({components:true})` already tells you the class names, so this is mostly
  // redundant — its value is the RELEASE build, where those names are mangled to `e`/`t` while the
  // methods survive intact. Same tool, same shape as the Pixi lane; different place to look
  // (components, not the node itself). See docs/ENGINES.md §3 and src/cocos/anchors.js.
  api.anchors = (opts = {}) => {
    const scene = root();
    if (!scene) return [];
    const surface = makeCocosSurface(cc, scene);
    return findAnchors(cc, scene, (n) => refOf(n, scene), { ...opts, surface })
      .map(({ node: n, obj, ref, depth, tier, lifecycle, score, methods }) => {
        const all = namedRefs(obj, surface, { isDisplay: (v) => !!(v && typeof v === 'object' && Array.isArray(v.children)) });
        const cap = opts.namedCap ?? 25;
        return {
          ref, depth, tier, ...(lifecycle ? { lifecycle } : {}), score,
          component: (obj && obj.constructor && obj.constructor.name) || 'Unknown',  // mangled on release — that's the point
          sel: `${ref}:${(obj && obj.constructor && obj.constructor.name) || '?'}`,
          methods, named: all.slice(0, cap), namedTotal: all.length,
        };
      });
  };
  // the load surface too, so the full bridge is a SUPERSET of the probe bridge (a metrics/`--until` driver
  // works on either bundle). visualManifest is the bridge's own.
  Object.assign(api, makeLoadSurface(cc, rt, root, visualManifest));
  target.__copse = api;
  return api;
}

/**
 * Pending downloads from the asset manager (best-effort across engine versions) — the "assets-idle"
 * signal (returns to 0 after having been >0). Engine-coupled, so it lives here beside the runtimes.
 * @param {any} cc @returns {{known:boolean, pending:number}}
 */
function assetsPending(cc) {
  const am = cc && cc.assetManager; let pend = 0, known = false;
  if (am && am.downloader) {
    const dl = am.downloader, dn = dl._downloading;
    if (dn && typeof dn.count === 'number') { pend += dn.count; known = true; }
    else if (dn && dn._map && typeof dn._map.size === 'number') { pend += dn._map.size; known = true; }
    if (dl._queue && typeof dl._queue.length === 'number') { pend += dl._queue.length; known = true; }
  }
  return { known, pending: pend };
}

/**
 * The LOAD surface — what a load-metrics / `--until` driver needs (mast). Shared by both installers, so the
 * full bridge is a superset of the probe bridge:
 *   loadMetrics()  → { cc, scene, assetsKnown, assetsPending, firstReachable } — one-call poll for a metrics driver
 *   firstClickable → name of the first ACTIVE clickable (cc.Button OR code/touch-handler node) that is
 *                    reachable at its centre under z-order (broader than interactive(): any code handler counts, a mask's too)
 *   find(name,{enabled}) → ref of the first interactive control whose ref contains `name` and that is reachable
 *                    [+enabled] (the `--until` reachable condition / press finder), or null. NOT the eval builtin
 *                    find(path) — that one resolves a node by path.
 *   until(specs)   → the `--until` HELD conditions (scene-switch / assets-idle / label-filled / reachable / active /
 *                    gone / drawn / expr), baselines kept in this closure
 *   record         → the live tree recorder ({start, drain}, tree-record.js)
 *   assets()       → { known, pending } asset downloads
 * @param {any} cc @param {any} rt @param {() => any} root @param {(sel:string) => any} visualManifest
 */
function makeLoadSurface(cc, rt, root, visualManifest) {
  // Both ask only "is it reachable", node by node, and stop at the first yes — so: one scene index per call, no
  // corner samples, no occlusion pass, and no reachability at all for a control the name already rules out.
  const reachableNow = () => { const reach = rt.reachableBatch({ centreOnly: true, occlusion: false }); return (n) => reach(n).reachable === true; };
  const firstClickable = () => {
    let hit = null; const isReachable = reachableNow();
    walkTree(root(), rt, (n) => {
      const clickable = !!rt.asButton(n) || !!(rt.codeHandlers && (rt.codeHandlers(n) || []).length);
      if (clickable && isReachable(n)) { hit = n.name || '?'; return true; }
    });
    return hit;
  };
  // Resolve a NAME (substring, case-insensitive) to the first interactive control whose ref matches AND is
  // reachable [and, when enabled, interactable] — returns its ref (for a `--until` reachable/press-finder).
  const find = (name, opts) => {
    const q = (name || '').toLowerCase(); const wantEnabled = !!(opts && opts.enabled);
    let hit = null; const isReachable = reachableNow();
    const others = [];   // press listeners without a cc.Button: they count only when the name matches no Button on screen
    walkTree(root(), rt, (n, ref) => {
      if (q && ref.toLowerCase().indexOf(q) < 0) return false;
      const btn = rt.asButton(n);
      if (!btn) { if (rt.touchable(n)) others.push({ n, ref }); return false; }
      const interactable = !!rt.isInteractable(btn);
      if ((wantEnabled && !interactable) || !isReachable(n)) return false;
      hit = { ref, interactable }; return true;
    });
    const other = hit ? null : others.find((x) => (!wantEnabled || rt.touchEnabled(x.n)) && isReachable(x.n));
    // A Button that matches but is not ready (disabled, covered) means "wait", not "take its neighbour".
    // One that is not shown does not count, as between two Buttons: some hidden panel nearly always matches a short name.
    if (other && !walkTree(root(), rt, (n, ref) => ref.toLowerCase().indexOf(q) >= 0 && !!rt.asButton(n))) hit = { ref: other.ref, interactable: rt.touchEnabled(other.n) };
    return hit;
  };
  // --- `--until` HELD conditions — moved here from mast until.js's pageEvalSource so copse2 is the SINGLE
  // cc-eval source: the CLI (forage.js) and the extension (plugin.bg.js) both call __copse.until(specs).
  // Baselines persist across ticks in this frame's closure (was window.__copseUntil). Reuses find/assets/rt.
  let _boot = null, _seen = false, _lblBase = null;
  const _activeSeen = new Set();   // `gone:<path>` latch: paths seen activeInHierarchy at least once
  const meaningful = (s) => s != null && String(s).trim() !== '' && String(s).trim() !== '0';
  // synthetic touch (opt-in via reachable.dispatch): START → CANCEL at the node's screen centre, so the
  // node OBSERVES a touch (confirming a hit test) but NO click fires — this is a probe, not an actuation.
  // Same implementation as emitTouch's actuation above; `endType` is the only real difference, and it
  // used to be the only INTENDED one — the two hand-maintained copies had also drifted on which camera
  // they projected through (`cams[0]` here vs `cams[cams.length - 1]` there). See geom.js `synthTap`.
  const synthTouch = (n) => synthTap(cc, n, { endType: 'cancel', root: root() });
  // A node at a copse2 path (case-sensitive) exists AND is activeInHierarchy. No scene yet → false (resolve
  // would walk a null root, and a throw here used to drop EVERY condition of the tick — see until() below).
  const activeAt = (scene, path) => { const n = (scene && path) ? resolve(scene, rt, path) : null; return !!(n && rt.isActive(n)); };
  // Evaluate the selected PAGE conditions → { held:[{id,node,detail}], scene, assets } for a --until composer.
  // Each condition runs in its OWN try: one that throws is reported in `errors` and the rest still count.
  // (It used to be one try around the loop: `active:` on a not-yet-booted scene threw, the whole tick returned
  // null, and a later `assets-idle` never saw the pre-boot downloads — so it could never hold.)
  const until = (specs) => { try {
    const scene = root(); const sceneName = (scene && (scene.name || scene._name)) || null;
    const a = assetsPending(cc); const held = [], pixelPending = [], errors = [];
    for (const cs of (specs || [])) { try {
      const id = cs.id, mods = cs.mods || [], arg = (cs.arg || '').toLowerCase(), KEY = cs.key || id;
      if (id === 'scene-switch') {
        if (_boot == null && sceneName) _boot = sceneName;
        if (sceneName && _boot && sceneName !== _boot) held.push({ id: KEY, node: null, detail: { from: _boot, to: sceneName } });
      } else if (id === 'assets-idle') {
        if (a.known) { if (a.pending > 0) _seen = true; if (_seen && a.pending === 0) held.push({ id: KEY, node: null, detail: { pending: 0 } }); }
      } else if (id === 'label-filled') {
        if (!_lblBase) _lblBase = {}; let hit = null;
        (function w(n) { if (hit || !n) return; const l = rt.getComponent(n, 'cc.Label');
          if (l && n.uuid) { if (meaningful(l.string)) { if (_lblBase[n.uuid]) hit = { name: n.name || '?', str: ('' + l.string).slice(0, 40) }; } else { _lblBase[n.uuid] = true; } }
          const ch = rt.children(n) || []; for (let j = 0; j < ch.length; j++) w(ch[j]); })(scene);
        if (hit) held.push({ id: KEY, node: hit.name, detail: hit });
      } else if (id === 'reachable') {
        const en = mods.indexOf('enabled') >= 0, disp = mods.indexOf('dispatch') >= 0;
        const hit = find(arg, { enabled: en });
        if (hit) { let ok = true; if (disp) { const nd2 = resolve(root(), rt, hit.ref); ok = nd2 ? synthTouch(nd2) : false; } if (ok) held.push({ id: KEY, node: hit.ref, detail: { ref: hit.ref, enabled: en, dispatched: disp } }); }
      } else if (id === 'active') {
        // a node (copse2 path, case-sensitive) exists AND is activeInHierarchy. `!active:Loading` also holds
        // PRE-boot (nothing there yet) — for "it was there and now it's gone" use `gone:` below instead.
        if (activeAt(scene, cs.arg)) { _activeSeen.add(cs.arg); held.push({ id: KEY, node: cs.arg, detail: { ref: cs.arg } }); }
      } else if (id === 'gone') {
        // LATCHED: holds once the node at <path> has been seen activeInHierarchy AND now isn't (deactivated,
        // destroyed, or its scene replaced). Never holds pre-boot, so it needs no `active:` stage before it.
        // Only activeInHierarchy counts — a node faded to opacity 0 but still active is not gone.
        if (activeAt(scene, cs.arg)) _activeSeen.add(cs.arg);
        else if (cs.arg && _activeSeen.has(cs.arg)) held.push({ id: KEY, node: cs.arg, detail: { ref: cs.arg, seen: true } });
      } else if (id === 'drawn') {
        // PREARM ONLY (cheap, in-page): find the reachable [+enabled] control + project its viewport rect. The
        // "did it ACTUALLY render on screen" pixel confirm is the DRIVER's job (screenshot that rect) — a WebGL
        // canvas can't be read in-page. Reported as pixelPending, NOT held; the driver gates the screenshot on this.
        const den = mods.indexOf('enabled') >= 0;
        const dhit = find(arg, { enabled: den });
        if (dhit) { const m = visualManifest(dhit.ref); if (m && m.rect) pixelPending.push({ key: KEY, ref: dhit.ref, rect: m.rect }); }
      } else if (id === 'expr') {
        // an arbitrary in-page boolean condition — the SAME safeBool path watch's `until:` gates through,
        // so a --until playbook and a watch stop share one condition vocabulary (eval-cond.js).
        if (safeBool(cs.arg)) held.push({ id: KEY, node: null, detail: { expr: cs.arg } });
      }
    } catch (e) { errors.push({ key: cs && (cs.key || cs.id), error: (e && e.message) || String(e) }); } }
    return { held, scene: sceneName, assets: a.known ? { known: true, pending: a.pending } : null, pixelPending, ...(errors.length ? { errors } : {}) };
  } catch { return null; } };
  return {
    loadMetrics: () => { const scene = root(); const a = assetsPending(cc);
      return { cc: true, scene: (scene && (scene.name || scene._name)) || null, assetsKnown: a.known, assetsPending: a.pending, firstReachable: firstClickable() }; },
    firstClickable,
    find,
    until,   // --until HELD conditions (single source for mast's CLI and extension); returns pixelPending for `drawn`
    record: makeTreeRecorder(() => snapshot(root(), rt, { motion: true, includeInactive: true })), // live recorder: drain() → only the nodes changed since the last drain
    assets: () => assetsPending(cc),
  };
}

/**
 * Install the PROBE bridge as `target.__copse`: the load surface + the drive bits a `--until` playbook needs
 * (interactive / reachable / press / snapshot / visualManifest) + the coupling self-diagnostic `probe()`. No
 * eval context, profiles, get/call or logs, so esbuild drops them from dist/copse.inject.cocos.probe.js.
 * Same names, same meanings as the full bridge — it's a strict subset.
 * @param {any} cc @param {any} [target]
 */
export function installProbe(cc, target = globalThis) {
  const rt = cocosRuntime(cc);            // base + reachable (reachable.js) — reachability is the reused core
  const root = () => cc.director.getScene();
  const visualManifest = makeVisualManifestFn(cc, rt); // node → viewport rect, for the `drawn` prearm
  const api = {
    probe: () => probe(cc, target),       // engine-coupling self-diagnostic — same as the full bridge's
    ...makeLoadSurface(cc, rt, root, visualManifest),
    visualManifest,
    interactive: (opts) => snapshot(root(), rt, { onlyInteractive: true, reachability: true, ...opts }),
    snapshot: (opts) => snapshot(root(), rt, opts),
    reachable: (sel) => reachable(root(), rt, sel),
    press: (path, opts) => press(root(), rt, path, opts),   // drive a node past intros (a `--until` press: action)
    rt,
  };
  target.__copse = api;
  return api;
}
