// @ts-check
// Pure core. Walk / address / drive a live node tree through a minimal
// `Runtime` adapter, so the logic is testable in Node against a fake tree (the
// Cocos `cc.*` glue lives in src/cocos/ — the only engine-coupled layer).
//
// Addressing matches coir's selector grammar so the two tools share a vocabulary:
//   • node path  `Canvas/Panel/ShopBtn`   (segments are node names, '/'-joined)
//   • `[i]`      `Canvas/Item[1]`          (i-th among same-name siblings)
//   • member     `Canvas/Score:Label.string`  (`path:Comp.member` for get/call)
// Paths are RELATIVE to the scene root (the root node itself is not a segment),
// so the top level reads `Canvas`, not `Scene/Canvas`. `#N` absolute indices are
// intentionally unsupported (no stable absolute index in a live tree).

/**
 * The only surface copse2 needs from the engine. runtime.js implements it over
 * `cc.*`; tests implement it over plain objects.
 * @typedef {object} Runtime
 * @property {(n:any)=>string} name
 * @property {(n:any)=>any[]} children
 * @property {(n:any)=>boolean} isActive                 // active in hierarchy
 * @property {(n:any)=>{type:string,raw:any}[]} components
 * @property {(n:any,type:string)=>any} getComponent     // by class name; null if none
 * @property {(c:any,prop:string)=>any} readProp
 * @property {boolean} [dottedMembers]  readProp follows `a.b` (Pixi); without it a member is one name
 * @property {(c:any,method:string,args:any[])=>any} callMethod
 * @property {(n:any)=>any} asButton                     // the Button comp, or null
 * @property {(b:any)=>boolean} isInteractable
 * @property {(n:any)=>boolean} [touchable]             // OPTIONAL: no Button, but it has a press listener of its own (a mask that only swallows touches doesn't count)
 * @property {(n:any)=>boolean} [touchEnabled]          // with touchable: false when a component of the game's says interactable:false
 * @property {(b:any)=>{target?:string,component?:string,handler?:string,data?:any}[]} clickHandlers
 * @property {(b:any)=>number} fireClickHandlers         // run serialized clickEvents; returns count
 * @property {(n:any,b:any)=>void} emitClick             // emit CLICK for code-registered listeners
 * @property {(n:any)=>boolean} [emitTouch]              // OPTIONAL: synthesize a tap (touch-start→end) for touch-wired buttons
 * @property {(n:any)=>{type:string,fn?:string,target?:string}[]} [codeHandlers]  // OPTIONAL: user node.on() listeners (engine-internal + Button's own filtered out)
 * @property {(n:any)=>{reachable:boolean|'unsure',reachableFraction?:number,partial?:boolean,blockedBy?:string|null,occludedBy?:string|null,visible?:boolean,reason?:string,via?:Object<string,string>}} [reachable]     // OPTIONAL: can a TOUCH reach it (z-order / BlockInputEvents)? tri-state true|false|'unsure' (fail loud on can't-judge). `reachableFraction`/`partial` = multi-point coverage; `blockedBy` = top covering consumer; `occludedBy` = an opaque sprite hiding it visually; `visible` (opacity/scale!==0); `via` = which detection tier resolved it (cross-version provenance) — all separate signals
 * @property {(o?:{centreOnly?:boolean, occlusion?:boolean})=>(n:any)=>any} [reachableBatch]  // OPTIONAL: `reachable` for MANY nodes of the tree as it is right now — indexes the scene once. The returned function is only valid until the caller yields: never keep it across an await/tick. centreOnly: skip the corner samples (no reachableFraction/partial); occlusion:false: skip occludedBy
 * @property {boolean} [alwaysIndex]       // OPTIONAL: emit `name[i]` even for a unique name — for engines whose names are TYPES, not identities (see segOf)
 * @property {(n:any)=>number[]|null} [position]  // OPTIONAL: local position, for the tree recorder's `motion` snapshot
 * @property {(n:any)=>number|null} [opacity]            // OPTIONAL: opacity/alpha, for the tree recorder's `motion` snapshot
 */

const joinSeg = (path, seg) => (path ? `${path}/${seg}` : seg);

// A child's path segment: bare name, or `name[i]` when a sibling shares the name.
//
// `rt.alwaysIndex` makes the `[i]` unconditional. This exists for engines whose node "names" are
// TYPES rather than identities (Pixi — see docs/ENGINES.md §3), where same-name siblings are the
// norm rather than the exception. Without it a ref is unstable across the 1→2 transition: a lone
// `Text` becomes `Text[0]` the moment a second Text spawns beside it, so a `watch`/`diff` over a
// live scene reports one disappearance and two appearances instead of one changed value. Emitting
// the index from the start keeps existing refs fixed as siblings come and go — and `resolve` already
// treats `Name` and `Name[0]` identically, so nothing needs to learn a new grammar.
// Cocos leaves this unset: its names are real identities and its refs interop with coir's.
//
// Named for a whole sibling list at once, in one pass: counting same-name siblings per child is quadratic in
// the list, and long lists of same-named cells are exactly what a game's scroll views and grids are.
function segsOf(kids, rt) {
  if (kids.length === 1 && !rt.alwaysIndex) return [rt.name(kids[0])];
  const names = kids.map((c) => rt.name(c));
  const total = new Map(); for (const nm of names) total.set(nm, (total.get(nm) || 0) + 1);
  const seen = new Map();
  return names.map((nm) => {
    if (!rt.alwaysIndex && total.get(nm) === 1) return nm;
    const i = seen.get(nm) || 0; seen.set(nm, i + 1);
    return `${nm}[${i}]`;
  });
}

/**
 * Visit the tree depth-first in document order: `visit(node, ref, active)`, where returning `true` ends the
 * whole walk (and is what walkTree then returns). An inactive node ends its subtree unless `includeInactive`.
 * @param {any} root @param {Runtime} rt @param {(node:any, ref:string, active:boolean)=>any} visit @param {{includeInactive?:boolean}} [opts]
 */
export function walkTree(root, rt, visit, { includeInactive = false } = {}) {
  const kidsOf = (node, path) => {
    const kids = rt.children(node); if (!kids.length) return false;
    const segs = segsOf(kids, rt);
    for (let i = 0; i < kids.length; i++) {
      const active = rt.isActive(kids[i]);
      if (!active && !includeInactive) continue;
      const ref = joinSeg(path, segs[i]);
      if (visit(kids[i], ref, active) === true || kidsOf(kids[i], ref)) return true;
    }
    return false;
  };
  return !!root && kidsOf(root, '');   // a not-yet-booted / mid-swap / torn-down scene (getScene()===null) → nothing, never a null-tree crash
}

// Drop empty fields from a click handler descriptor (target/data are usually "").
const slimClick = (h) => {
  const o = {};
  if (h.component) o.component = h.component;
  if (h.handler) o.handler = h.handler;
  if (h.target) o.target = h.target;
  if (h.data) o.data = h.data;
  return o;
};

/**
 * Structured view of the live tree: one slim descriptor per node, keyed by a paste-able
 * `ref` (the node's bare name is just the ref's last segment, so it's not repeated).
 * Only non-default fields are emitted: `active` only when false; `button`/`interactable`/
 * `click` on buttons; `touch` on a node that only has press listeners; `label` when a Label is present; `reachable`(+`blockedBy` when
 * covered); `codeHandlers` when any. Raw `components` are OFF by default (`{components:true}`
 * to include — they're minified noise on release builds).
 * @param {any} root @param {Runtime} rt
 * @param {{onlyInteractive?:boolean, includeInactive?:boolean, reachability?:boolean, relevant?:boolean, components?:boolean, motion?:boolean}} [opts]
 *        relevant: keep only nodes with a testable surface (button | label | codeHandlers) —
 *          cuts structural/visual noise (bones, backgrounds). reachability: opt-in, the one expensive field.
 */
export function snapshot(root, rt, { onlyInteractive = false, includeInactive = false, reachability = false, relevant = false, components = false, motion = false } = {}) {
  const out = [];
  // one reachability context for this whole snapshot — it indexes the scene once instead of once per button
  const reach = !reachability || !rt.reachable ? null : rt.reachableBatch ? rt.reachableBatch({ centreOnly: true }) : (/** @type {any} */ n) => /** @type {any} */ (rt).reachable(n);
  walkTree(root, rt, (node, path, active) => {
    const btn = rt.asButton(node);
    const label = rt.getComponent(node, 'Label');
    const labelStr = label ? rt.readProp(label, 'string') : undefined;
    const ch = rt.codeHandlers ? rt.codeHandlers(node) : null;
    const hasCode = !!(ch && ch.length);
    const touch = !btn && hasCode && !!rt.touchable && rt.touchable(node);   // a button in all but the component
    const keep = onlyInteractive ? !!btn || touch : relevant ? (!!btn || labelStr != null || hasCode) : true;
    if (keep) {
      const desc = { ref: path };
      if (!active) desc.active = false;                                 // omit when true (the default)
      if (motion) {                                                    // tree-recorder fields: active ALWAYS present + local position + opacity
        desc.active = active;
        const pos = rt.position ? rt.position(node) : null; if (pos) desc.position = pos;
        const op = rt.opacity ? rt.opacity(node) : null; if (op != null) desc.opacity = op;
      }
      if (components) desc.components = rt.components(node).map((c) => c.type);
      if (btn) {
        desc.button = true; desc.interactable = rt.isInteractable(btn); desc.click = rt.clickHandlers(btn).map(slimClick);
      } else if (touch) { desc.touch = true; desc.interactable = !rt.touchEnabled || rt.touchEnabled(node); }
      if (btn || touch) {
        if (reach) { const r = reach(node); desc.reachable = r.reachable; if (r.reachable === false && r.blockedBy) desc.blockedBy = r.blockedBy; if (r.occludedBy) desc.occludedBy = r.occludedBy; if (r.visible === false) desc.visible = false; }
      }
      if (labelStr != null) desc.label = labelStr;
      if (hasCode) desc.codeHandlers = ch;
      out.push(desc);
    }
  }, { includeInactive });
  return out;
}


/**
 * Resolve a node path (with `[i]`) to a live node, or null. Bare name → first
 * same-name sibling. Relative to the scene root.
 * @param {any} root @param {Runtime} rt @param {string} path
 */
export function resolve(root, rt, path) {
  let cur = root;
  for (const seg of String(path).split('/').filter(Boolean)) {
    const m = /^(.*?)(?:\[(\d+)\])?$/.exec(seg);
    if (!m) return null;
    const name = m[1];
    const idx = m[2] != null ? Number(m[2]) : null;
    const same = rt.children(cur).filter((c) => rt.name(c) === name);
    cur = idx != null ? same[idx] : same[0];
    if (!cur) return null;
  }
  return cur === root ? null : cur;
}

/**
 * "Press" a button WITHOUT pixels or input: run its serialized clickEvents (the
 * editor-wired handlers — what coir sees statically) AND emit CLICK (so code-
 * registered `node.on(CLICK, …)` listeners fire too). If nothing was serialized
 * (`fired===0`) — typical of buttons wired via raw `touch-start/end` rather than
 * `click` (e.g. some games) — synthesize a tap so they actuate too (`rt.emitTouch`,
 * best-effort, engine-only). A node without a Button but with a press listener of its own (`rt.touchable`) gets the same tap. Honors `interactable` unless `force`. Returns
 * `{ok, ref, fired, touched?}` or `{ok:false, ref, reason}`.
 * NOTE this tests the handler LOGIC, not whether a player could reach the button. By default z-order /
 * overlap / on-screen are NOT checked (see README "What it can't test"); pass `reachableGate:true` to refuse
 * a press to a button that's a confident `reachable:false` (covered) — the same reachability signal
 * `execute` surfaces as a fact (and arbor's loop vetoes on).
 * @param {any} root @param {Runtime} rt @param {string} path @param {{force?:boolean, reachableGate?:boolean}} [opts]
 */
export function press(root, rt, path, { force = false, reachableGate = false } = {}) {
  const node = resolve(root, rt, path);
  if (!node) return { ok: false, ref: path, reason: 'not-found' };
  const btn = rt.asButton(node);
  if (!btn && !(rt.touchable && rt.touchable(node))) return { ok: false, ref: path, reason: 'not-a-button' };
  if (!force && !(btn ? rt.isInteractable(btn) : !rt.touchEnabled || rt.touchEnabled(node))) return { ok: false, ref: path, reason: 'disabled' };
  // OPT-IN reachability gate — the same reachability signal `execute` reports as a fact, here on the bare
  // primitive (so MCP/CLI `press` can refuse driving a button a player can't reach: covered / off-screen). OFF by
  // default, because copse2's whole point is to drive the handler LOGIC regardless of reachability (`force`
  // also skips it). Gates only on a confident `reachable:false` (names blockedBy); 'unsure' is not a refusal.
  if (reachableGate && !force && rt.reachable) {
    const r = rt.reachable(node);
    if (r.reachable === false) return { ok: false, ref: path, reason: 'unreachable', blockedBy: r.blockedBy ?? null };
  }
  const fired = btn ? rt.fireClickHandlers(btn) : 0;
  const code = (rt.codeHandlers ? rt.codeHandlers(node) : null) || [];
  const droveClick = !!btn && code.some((h) => h.type === 'click'); // a real user on('click') that emitClick will reach
  if (btn) rt.emitClick(node, btn);
  const res = { ok: true, ref: path, fired };
  // Synthesize a tap ONLY when nothing else drove the button (no serialized clickEvent AND no code on('click')).
  let touched = false;
  if (fired === 0 && !droveClick && typeof rt.emitTouch === 'function') touched = !!rt.emitTouch(node);
  if (touched) res.touched = true;
  // `drove` = what the press actually actuated — so a press that drove NOTHING is never misread as a pass.
  const drove = [];
  if (fired > 0) drove.push('clickEvent');   // ran serialized clickEvents (solid)
  if (droveClick) drove.push('click');       // emitClick reached a real on('click') listener
  if (touched) drove.push('touch');          // dispatched a synthetic tap (best-effort — confirm via `changed`)
  res.drove = drove.length ? drove : 'nothing';
  // `wired` (only on the ambiguous cases): did the button have ANY handler at all (serialized clickEvent OR
  // code-registered)? drove:'nothing' + wired:false = a button wired to NOTHING (dead — a real finding);
  // drove:['touch'] + wired:false = a synthetic tap into a button with no visible handler (suspect, verify).
  if (!drove.length || drove.includes('touch')) {
    res.wired = ((btn && rt.clickHandlers ? rt.clickHandlers(btn) : []).length > 0) || code.length > 0;
  }
  return res;
}

/**
 * Best-effort reachability — copse2's headline caveat made checkable. Calling a handler
 * (`press`) ≠ a player being able to reach the button; this asks whether the button is
 * actually on top at its own center, or covered by an overlay / BlockInputEvents / a
 * later-drawn panel. Engine-coupled via `rt.reachable`; the pure core just resolves and
 * delegates. Returns `{ok, ref, reachable, reachableFraction?, partial?, blockedBy, occludedBy?,
 * visible, reason?, via?}` — `via:{consumer,camera}` = which detection tier resolved it (cross-
 * version provenance); `reason` names a can't-judge ('unsure'/false) cause.
 * @param {any} root @param {Runtime} rt @param {string} path
 */
export function reachable(root, rt, path) {
  const node = resolve(root, rt, path);
  if (!node) return { ok: false, ref: path, reason: 'not-found' };
  if (!rt.reachable) return { ok: false, ref: path, reason: 'unsupported' };
  const r = rt.reachable(node);
  // reachable is tri-state: true | false | 'unsure' (can't judge → fail loud, not a confident pass).
  // Pass the full signal set through (fraction/partial/reason/via) so provenance is visible to callers.
  return {
    ok: true, ref: path, reachable: r.reachable, blockedBy: r.blockedBy ?? null, visible: r.visible ?? true,
    ...(r.reachableFraction != null ? { reachableFraction: r.reachableFraction } : {}),
    ...(r.partial ? { partial: true } : {}),
    ...(r.occludedBy ? { occludedBy: r.occludedBy } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.via ? { via: r.via } : {}),
  };
}

// "Canvas/Score:Label.string" → { path, comp, member }. Exported so the cocos layer
// (patch) can address a component method with the same grammar get/call use.
export function splitMember(sel) {
  const c = String(sel).indexOf(':');
  if (c < 0) throw new Error(`selector needs ":Comp.member" — got "${sel}"`);
  const path = sel.slice(0, c);
  const rest = sel.slice(c + 1);
  // An engine namespace belongs to the class name: `cc.Label.string`, as coir prints it. For `sp.Skeleton` it is the only name.
  // Never split at the LAST dot instead: a member may contain dots.
  const ns = /^(?:cc|sp|dragonBones)\.(?=[^.]+\.)/.exec(rest);
  const d = rest.indexOf('.', ns ? ns[0].length : 0);
  if (d < 0) throw new Error(`selector needs "Comp.member" after ':' — got "${rest}"`);
  return { path, comp: rest.slice(0, d), member: rest.slice(d + 1) };
}

/** splitMember for the calls that answer `{ok:false, reason}`: a selector that can't be read is an answer like the others. */
export function parseMember(sel) {
  try { return splitMember(sel); } catch (e) {
    const own = /^([^:]*)\.(_[^./:]+)$/.exec(String(sel));   // `Canvas/Title._lpos`: how coir writes a node's own property
    return { bad: { ok: false, ref: sel, reason: 'bad-selector', error: e.message + (own ? `. For the node's own property: "${own[1]}:Node.${own[2]}"` : '') } };
  }
}
/** `X:cc.Label` reads as component "cc", member "Label". No such component → the member name was forgotten. */
const noComponent = (sel, comp, member) => (/^(?:cc|sp|dragonBones)$/.test(comp) && /^\w+$/.test(member)
  ? { ok: false, ref: sel, reason: 'no-member', hint: `"${comp}.${member}" is a component: add the member, "${sel}.<member>"` }
  : { ok: false, ref: sel, reason: 'no-component' });

/**
 * Read `path:Comp.prop` for assertions. The pseudo-component `Node` reads a NODE
 * intrinsic instead of a component member, e.g. `Canvas/Panel:Node.active` →
 * `node.active` (handy for visibility checks; see also `node()`).
 * @param {any} root @param {Runtime} rt @param {string} sel
 */
export function get(root, rt, sel) {
  const { path, comp, member, bad } = parseMember(sel);
  if (bad) return bad;
  const node = resolve(root, rt, path);
  if (!node) return { ok: false, ref: sel, reason: 'not-found' };
  const c = comp === 'Node' ? node : rt.getComponent(node, comp);
  if (!c) return noComponent(sel, comp, member);
  const value = rt.readProp(c, member);
  // `Label._color.r` read a member literally named "_color.r": ok, and no value. That looked like an answer.
  if (value === undefined && (rt.dottedMembers ? /\[/ : /[.[]/).test(member)) {
    const first = member.split(/[.[]/)[0];
    return { ok: false, ref: sel, reason: 'member-path', hint: `a selector reads one whole member: read "${path}:${comp}.${first}" and take the rest from its value` };
  }
  return { ok: true, ref: sel, value };
}

/** Call `path:Comp.method(...args)` directly (drive any game logic, not just buttons). */
export function call(root, rt, sel, args = []) {
  const { path, comp, member, bad } = parseMember(sel);
  if (bad) return bad;
  const node = resolve(root, rt, path);
  if (!node) return { ok: false, ref: sel, reason: 'not-found' };
  const c = rt.getComponent(node, comp);
  if (!c) return noComponent(sel, comp, member);
  // A green {ok:true} must mean the method EXISTED and ran — not "value:undefined because it's missing/typo'd"
  // (the old behaviour made a misspelled method indistinguishable from a real void method).
  if (typeof rt.readProp(c, member) !== 'function') return { ok: false, ref: sel, reason: 'no-method' };
  return { ok: true, ref: sel, value: rt.callMethod(c, member, args) };
}

/**
 * Diff two snapshots → what an action changed. The general way to judge UI
 * state-machine transitions ("press a panel button → its block opens"): snapshot
 * (ideally `{includeInactive:true}`), act, snapshot, diff.
 *  - appeared/disappeared/activated/deactivated: the node **descriptors** (each carries
 *    `ref` + `label`/`button`/`click`…), NOT bare refs — so opening a panel hands you its
 *    contents directly, no follow-up snapshot to read labels. (appeared/disappeared = the
 *    node existed in only one snapshot; activated/deactivated = present in both, `active` flipped.)
 *  - labelChanged: `{ ref, from, to }` for nodes whose `label` value changed.
 * @param {{ref:string,active?:boolean,label?:any}[]} before
 * @param {{ref:string,active?:boolean,label?:any}[]} after
 */
export function diff(before, after) {
  const b = new Map((before || []).map((d) => [d.ref, d]));
  const a = new Map((after || []).map((d) => [d.ref, d]));
  const appeared = [], disappeared = [], activated = [], deactivated = [], labelChanged = [];
  for (const [ref, da] of a) {
    const db = b.get(ref);
    if (!db) { appeared.push(da); continue; }      // descriptor, not just ref
    // slim snapshots omit `active` when true, so treat "not false" as active.
    const wasActive = db.active !== false, isActive = da.active !== false;
    if (!wasActive && isActive) activated.push(da);
    if (wasActive && !isActive) deactivated.push(da);
    if ((da.label ?? null) !== (db.label ?? null)) labelChanged.push({ ref, from: db.label ?? null, to: da.label ?? null });
  }
  for (const [ref, db] of b) if (!a.has(ref)) disappeared.push(db);
  return { appeared, disappeared, activated, deactivated, labelChanged };
}
