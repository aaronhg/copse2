// @ts-check
// tree-record.js — live node-tree recorder for the CONTINUOUS stream. On each drain() it re-snapshots the
// tree and returns only the nodes whose recorder fields (active/position/opacity/label) CHANGED since the last
// drain, plus the refs that disappeared — an in-page diff. That delta-only result is what lets the driver poll
// at a fine cadence (~150ms) without transferring the whole tree each time (the 500ms full-snapshot sampling's
// cost). PURE over an injected takeSnapshot() → unit-testable without a live engine. (A later optimization can
// gate the re-snapshot on setter-hooks/transform-dirty so idle frames skip the walk entirely.)
const FIELDS = ['active', 'position', 'opacity', 'label'];
const proj = (d) => { const o = {}; for (const f of FIELDS) if (d[f] !== undefined) o[f] = d[f]; return o; };
// Field-identical is the answer for almost every node of almost every drain, so ask that first; anything else
// goes through the JSON comparison that DEFINES sameness here (NaN ≡ null, structural labels).
const identical = (a, b) => a.active === b.active && a.opacity === b.opacity && a.label === b.label
  && (a.position === b.position || !!(a.position && b.position && a.position.length === 2 && b.position.length === 2 && a.position[0] === b.position[0] && a.position[1] === b.position[1]));
const same = (a, b) => identical(a, b) || JSON.stringify(proj(a)) === JSON.stringify(proj(b));

/**
 * @param {() => Array<{ref?:string, active?:boolean, position?:number[], opacity?:number, label?:string}> | null} takeSnapshot
 * @returns {{ start: () => void, stop: () => void, drain: () => { changed: any[], removed: string[], base: boolean } }}
 */
export function makeTreeRecorder(takeSnapshot) {
  let last = null; // Map<ref, item> from the previous drain
  return {
    start() { last = null; },
    stop() { last = null; },
    // → { changed:[{ref,active?,position?,opacity?,label?}], removed:[ref], base } . base=true on the first
    // drain (everything is "changed"); the driver stamps time/stage and folds it into the recording.
    drain() {
      const list = takeSnapshot() || [];
      const cur = new Map();
      for (const d of list) if (d && d.ref != null) cur.set(d.ref, d);
      const base = last == null, changed = [], removed = [];
      for (const [ref, node] of cur) { const prev = last && last.get(ref); if (!prev || !same(prev, node)) changed.push({ ref, ...proj(node) }); }
      if (last) for (const ref of last.keys()) if (!cur.has(ref)) removed.push(ref);
      last = cur;
      return { changed, removed, base };
    },
  };
}
