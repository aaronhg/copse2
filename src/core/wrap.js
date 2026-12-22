// @ts-check
// Wrapping a live method so it can be UNWRAPPED cleanly — even when wrappers are stacked and removed in
// any order. Shared by the eval context's hook() and the sampler's startOn, so they see each other's layers.
//
// The trap this exists for: wrap A, then wrap B on top, then remove A. A is not on top, so it can't simply
// put its original back — that would drop B. A naive version only drops A's record and leaves A's wrapper
// in the chain; when B is removed later it restores ITS original, which is A's wrapper, and A's function
// keeps running forever with nothing left that knows how to remove it.
//
// Here a removed layer that isn't on top turns TRANSPARENT (it just calls its original), and whoever
// restores later walks down past every removed layer to the first live one (or the real original). So a
// removed wrapper never runs its body again, and the chain heals as soon as the layers above it go.

/** wrapper fn → its record, for walking the chain on restore */
const WRAPS = new WeakMap();

/**
 * Replace obj[method] with a wrapper that calls `body.call(this, orig, args)`. Returns unwrap() → true the
 * first time (the layer no longer runs), false after.
 * @param {any} obj @param {string} method
 * @param {(this:any, orig:Function, args:any[]) => any} body
 */
export function wrap(obj, method, body) {
  if (!obj || typeof obj[method] !== 'function') throw new Error(`hook: ${method} is not a function on the given object`);
  const orig = obj[method];
  const rec = { obj, method, orig, hadOwn: Object.prototype.hasOwnProperty.call(obj, method), removed: false, wrapped: /** @type {any} */ (null) };
  rec.wrapped = function (...args) { return rec.removed ? orig.apply(this, args) : body.call(this, orig, args); };
  WRAPS.set(rec.wrapped, rec);
  obj[method] = rec.wrapped;
  return function unwrap() {
    if (rec.removed) return false;
    rec.removed = true;
    if (obj[method] === rec.wrapped) restore(rec);
    return true;
  };
}

/** Put back the first live layer below `rec` (skipping removed ones), or the real original. */
function restore(rec) {
  let fn = rec.orig, hadOwn = rec.hadOwn;
  while (WRAPS.has(fn) && WRAPS.get(fn).removed) { const r = WRAPS.get(fn); fn = r.orig; hadOwn = r.hadOwn; }
  if (hadOwn) rec.obj[rec.method] = fn; else delete rec.obj[rec.method];
}
