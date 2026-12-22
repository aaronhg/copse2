// @ts-check
// Auto-installing entry for the Cocos PROBE bundle (built to dist/copse.inject.cocos.probe.js by `npm run build`).
// esbuild wraps this as a self-contained IIFE — one file, no import/export. Like inject.js it runs before
// the engine boots (addInitScript / addScriptToEvaluateOnNewDocument), so it polls for `cc` and calls
// installProbe(cc) (→ window.__copse) as soon as it appears.
//
// The load surface for a metrics / `--until` driver (mast): loadMetrics, the `--until` conditions, the tree
// recorder, find/press/reachable. No eval context, profiles, get/call or logs — esbuild drops them (this entry
// never imports them), so reachability is the only heavy piece. A strict SUBSET of the full Cocos bundle:
// same names, same meanings, so a driver written against this one also works on copse.inject.cocos.js.
import { installProbe, findCC } from './runtime.js';

const g = /** @type {any} */ (globalThis);
const findCc = () => findCC(g);

/** Install once `cc` is reachable. @returns {boolean} whether it installed. */
function tryInstall() {
  const cc = findCc();
  if (!cc) return false;
  installProbe(cc);
  return true;
}

if (!tryInstall()) {
  // Poll a bounded window (~10s) so we never leak a forever-interval on a page with no `cc`
  // (a released, tree-shaken build, or a non-Cocos frame).
  let tries = 0;
  const id = setInterval(() => {
    if (tryInstall() || ++tries >= 600) clearInterval(id);
  }, 16);
}
