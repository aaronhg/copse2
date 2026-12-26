// @ts-check
// Deterministic script runner — replay a FROZEN flow (JSON steps + subset-match assertions, see
// docs/SCRIPTS.md) over a copse2 Driver. The zero-LLM half of the loop: an agent explores once with `eval`
// (an MCP session), the evals are frozen into a script (dump_script), and this replays it forever —
// CI-grade, no opinions. Steps are eval / sleep / logs / screenshot, plus real browser input (input.click /
// input.touch / input.key) and viewport — what dump_script records. The game-specific vocabulary lives in the
// profile's helpers (copse.profiles.mjs), so one game template's scripts read the same across its games.
// Pure + zero-dep like harness.js: testable in Node against a fake driver.
//
// Judgment per step:
//   • `expect` present → subsetMatch(expect, result) decides (assert ok:false flows too).
//   • `expect` absent  → result.ok !== false.
//   plus a FACT gate over the step's side effects:
//   • errors gate — result.errors (a console error / uncaught throw DURING the step — the driver
//     collects them for every eval) fails the step even when `expect` matched, unless
//     `allowErrors:true` OR the expect explicitly asserts `errors` (an explicit assertion overrides). An error
//     logged while no eval was running (a `sleep`, a screenshot) counts for the step it was logged in.

/**
 * A script step — the op plus assertion fields, so steps freeze 1:1 out of recorded MCP eval calls.
 * @typedef {Object} ScriptStep
 * @property {'eval'|'sleep'|'logs'|'screenshot'|'input.click'|'input.touch'|'input.key'|'viewport'} op
 * @property {any} [opts]      options passthrough — screenshot
 * @property {string} [expr]   expression — eval
 * @property {string|number} [timeout]  eval only: raise the driver's op deadline for this step ('90s'/ms). A long
 *   poll frozen from a session replays at the 60s default without it, and fails the step it was recorded from.
 * @property {string} [frame]  eval only: 'top' = the outer page (DOM builtins), or a URL substring; omit = the game frame
 * @property {number} [ms]     duration — sleep
 * @property {number} [since]  log index — logs
 * @property {string} [note]   free-text intent, echoed in the report
 * @property {any} [expect]    subset-match assertion on the result
 * @property {boolean} [allowErrors]  don't fail this step on result.errors (opts out of the errors gate entirely)
 * @property {string|string[]} [ignoreErrors]  regex (or list, OR-joined) — errors whose `text` matches are
 *   dropped from the errors GATE (still kept in result.errors); silences known background noise (SSE/MIME/aborted)
 * @property {'all'|'uncaught'|'off'} [errorGate]  gate source floor: 'all' (default: any console-error/throw),
 *   'uncaught' (only a real throw — level 'pageerror' — fails; console.error tolerated), 'off' (= allowErrors)
 * @property {boolean} [capture]  force/suppress capturing THIS passing step's (truncated) result: true = capture
 *   any op, false = suppress even a READ op's auto-capture. Omit → read ops auto-capture, others don't.
 */

/**
 * @typedef {Object} Script
 * @property {string} [name]
 * @property {boolean} [continueOnFail]  keep running after a failed step (default: stop)
 * @property {string|string[]} [ignoreErrors]  errors-gate noise filter applied to EVERY step (a step's own overrides)
 * @property {'all'|'uncaught'|'off'} [errorGate]  errors-gate source floor for EVERY step (a step's own overrides)
 * @property {boolean} [capture]  capture EVERY passing step's (truncated) result (opt-in; overrides the per-op default)
 * @property {ScriptStep[]} steps
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The driver's machine-readable error class (see the `err` factory in drivers/puppeteer.js), lifted off a
// thrown Error so a step result / MCP text can carry it. ONE definition, imported by harness.js and
// mcp/server.js: the same spread written out at three call sites meant a fourth class field would have to
// be added in three places, and missing one would silently drop it on that path only — MCP text would keep
// tagging it while run_script results didn't, so retry logic would diverge by entry point.
// Gated on the `copse2` brand: `code` is ALSO Node's errno convention, so reading any `.code` let a stray
// ECONNREFUSED render as `✗ [ECONNREFUSED] …`, wearing the same shape as a vocabulary it isn't part of.
// Absent, never false: an unbranded Error makes no claim either way, and inventing one would be a lie.
export const errClass = (e) => (e && e.copse
  ? { ...(e.recoverable && e.code !== 'interrupted' ? { recoverable: true } : {})   /* an interrupted call may have happened: "just call again" would do it twice */, ...(e.code ? { code: e.code } : {}) }
  : {});

// Ops whose whole point is the value they return — a green one that omitted its value read as
// counterintuitive ("the value is… what?"). eval is the read (and the drive) of this surface, so a passing
// eval AUTO-captures its (truncated) result; `capture:false` on the step opts out. logs/screenshot stay
// silent unless `capture:true` — their result is large and usually asserted via `expect`, not eyeballed.
const READ_OPS = new Set(['eval']);

// Cap a result so a captured whole-scene snapshot doesn't bloat the output: long arrays keep the first 12
// (+ a marker), long strings sliced, depth bounded. The SAME truncation dump_script applies to `observed`,
// so a captured live-run value and a dumped step read identically. Imported by tools.js (one copy).
export const truncate = (v, depth = 0) => {
  if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > 500 ? v.slice(0, 500) + '…' : v;
  if (depth >= 6) return '…(deep)';
  if (Array.isArray(v)) {
    const head = v.slice(0, 12).map((x) => truncate(x, depth + 1));
    if (v.length > 12) head.push(`…(+${v.length - 12} more)`);
    return head;
  }
  const o = {};
  for (const k of Object.keys(v)) o[k] = truncate(v[k], depth + 1);
  return o;
};

/**
 * expected ⊆ actual. Primitives `===`; objects: every expected key must subset-match;
 * arrays are CONTAINS (each expected element must subset-match SOME actual element).
 * @returns {null | {path:string, expected:any, actual:any}} null on match, else the first mismatch.
 */
export function subsetMatch(expected, actual, path = '') {
  const at = path || '(root)';
  if (expected === null || typeof expected !== 'object') {
    return expected === actual ? null : { path: at, expected, actual };
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return { path: at, expected, actual };
    for (let i = 0; i < expected.length; i++) {
      if (!actual.some((a) => !subsetMatch(expected[i], a))) return { path: `${at}[${i}]`, expected: expected[i], actual };
    }
    return null;
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return { path: at, expected, actual };
  for (const k of Object.keys(expected)) {
    const m = subsetMatch(expected[k], actual[k], path ? `${path}.${k}` : k);
    if (m) return m;
  }
  return null;
}

/** Why a script must not start: the profile's recipe did not get the game to where it can be played. null = go on. */
const notEntered = (driver) => {
  const e = driver.lastEnter;
  if (driver.installed === false && driver.mode !== 'web') return 'there is no game on this page: no engine was found. A plain web page needs --engine none';
  if (!e || !['timeout', 'error'].includes(e.status)) return null;
  const why = e.error || e.lastError;
  return `the game was never entered (enter: ${e.status}${e.fired ? `, fired: ${e.fired.join(', ') || 'nothing'}` : ''}${why ? `, ${why}` : ''}) — the steps would run on a game nobody can play. \`copse2 help <url>\` shows the recipe; --no-enter skips it`;
};
const refused = (script, reason, error) => ({ pass: false, ...(script && script.name ? { name: script.name } : {}), reason, error, steps: [] });

/** Run one step against the driver, capturing throws (a crash is a signal, not a runner failure). */
async function execStep(driver, step) {
  const need = (method) => {
    if (typeof driver[method] !== 'function') return { ok: false, reason: 'unsupported-op', op: step.op };
    return null;
  };
  try {
    switch (step.op) {
      // The script surface is the eval surface: a step is an eval (with the profile's helpers and the
      // builtins in scope, same as the eval tool), a sleep (handled by runScript), a logs read, or a
      // screenshot. Anything framework- or game-specific lives in the profile, not in new ops.
      case 'eval':        return need('eval') || await driver.eval(step.expr, { ...(step.timeout != null ? { timeout: step.timeout } : {}), ...(step.frame ? { frame: step.frame } : {}) });
      case 'input.click': return need('inputClick') || await driver.inputClick(tgt(step), { ...(step.button ? { button: step.button } : {}), ...(step.clickCount ? { clickCount: step.clickCount } : {}), ...(step.holdMs ? { holdMs: step.holdMs } : {}) });
      case 'input.touch': return need('inputTouch') || await driver.inputTouch(tgt(step), step.holdMs ? { holdMs: step.holdMs } : {});
      case 'input.key':   return need('inputKey') || await driver.inputKey(step.key, step.holdMs ? { holdMs: step.holdMs } : {});
      case 'viewport':    return need('viewport') || await driver.viewport({ ...(step.reset ? { reset: true } : { width: step.width, height: step.height }), ...(step.scale ? { scale: step.scale } : {}), ...(step.mobile ? { mobile: true } : {}) });
      case 'logs':        return need('logs') || await driver.logs(step.since || 0);
      case 'screenshot':  return need('screenshot') || await driver.screenshot(step.opts || {});
      default:            return { ok: false, reason: 'unknown-op', op: step.op };
    }
  } catch (e) {
    // Carry the driver's machine-readable class through. A step that failed because the game was still
    // booting (recoverable) is a different fact from one that failed because the selector is wrong, and a
    // runner that stops at the first failure can't tell them apart from prose alone.
    return { ok: false, reason: 'threw', error: e instanceof Error ? e.message : String(e), ...errClass(e) };
  }
}

// the target fields of an input.click / input.touch step
const tgt = (st) => Object.fromEntries(['at', 'css', 'frame', 'node'].filter((k) => st[k] != null).map((k) => [k, st[k]]));

/**
 * Replay a script. Linear, deterministic; a failed step stops the run (later steps
 * depend on earlier state) unless `script.continueOnFail`.
 * @param {any} driver  the same Driver adapter `execute` consumes
 * @param {Script} script
 * @returns {Promise<{pass:boolean, name?:string, reason?:string, error?:string, failedAt?:number, steps:Array<{step:ScriptStep, ok:boolean, ms:number, result?:any, errors?:any[], mismatch?:{path:string,expected:any,actual:any}, gate?:'errors'}>}>}
 *          per-step `{step, result}` mirrors `execute`'s returned steps. A passing step carries a TRUNCATED
 *          `result` when it's a READ op (auto) or step.capture/script.capture is set (and not capture:false);
 *          other passing steps omit it; failing steps carry the full result whole.
 */
export async function runScript(driver, script) {
  const out = { pass: true, steps: [] };
  if (script && script.name) out.name = script.name;
  // Errors the page logged since the last look. An eval reports its own; these are the ones nobody was waiting for.
  let seen = 0;   // the `i` to go on from; a driver whose rows have none keeps them all, so there it is a count
  const news = async () => {
    let rows = null; try { rows = typeof driver.logs === 'function' ? await driver.logs({ level: ['error', 'pageerror'] }) : null; } catch { /* no log to read: the step's own result still counts */ }
    const all = (Array.isArray(rows) ? rows : []).filter((l) => l && (l.level === 'error' || l.level === 'pageerror')), last = all.at(-1);
    const fresh = last && last.i != null ? all.filter((l) => l.i >= seen) : all.slice(seen);
    seen = last && last.i != null ? last.i + 1 : Math.max(seen, all.length);
    return fresh;
  };
  await news();   // what the game logged before the script is not the script's
  for (const step of (script && script.steps) || []) {
    const t0 = Date.now();
    const result = step.op === 'sleep' ? (await sleep(step.ms || 0), undefined) : await execStep(driver, step);
    /** @type {any} */
    const rec = { step, ok: true, ms: Date.now() - t0 };
    const expected = step.op === 'sleep' ? undefined : step.expect;
    if (expected !== undefined) {
      const m = subsetMatch(expected, result);
      if (m) { rec.ok = false; rec.mismatch = m; }
    } else if (result && result.ok === false) {
      rec.ok = false;
    }
    // the errors gate — an explicit expect on `errors` overrides it; `allowErrors` opts out.
    const asserts = (k) => expected !== null && typeof expected === 'object' && !Array.isArray(expected) && k in expected;
    const own = result && Array.isArray(result.errors) ? result.errors : [];
    const late = (await news()).filter((l) => !own.some((e) => e && e.level === l.level && e.text === l.text));
    const errors = [...own, ...late];
    if (rec.ok && !step.allowErrors && !asserts('errors') && errors.length) {
      // Two opt-in levers narrow the gate (step overrides script), so a real crash still fails but background
      // noise doesn't: `errorGate` sets the source floor ('uncaught' → only a real throw, level 'pageerror';
      // 'off' → nothing gates), and `ignoreErrors` drops errors whose text matches a regex (a chatty game's
      // SSE/MIME/aborted warnings). Filtered errors stay in result.errors — visible, just not gating.
      const mode = step.errorGate ?? (script && script.errorGate) ?? 'all';
      const ig = step.ignoreErrors ?? (script && script.ignoreErrors);
      let re = null;
      if (ig) { try { re = new RegExp([].concat(ig).join('|'), 'i'); } catch { re = null; } } // bad pattern → no filter (gate stays strict)
      const gateable = mode === 'off' ? [] : errors.filter((e) =>
        (mode !== 'uncaught' || (e && e.level === 'pageerror')) && !(re && re.test((e && e.text) || '')));
      if (gateable.length) { rec.ok = false; rec.gate = 'errors'; }
    }
    // Failing steps carry the FULL result (untruncated, for debugging). A passing step carries a
    // TRUNCATED result when it's a READ op (auto — the value is the point), or when opted in via
    // step.capture / script.capture; `capture:false` suppresses even a read's auto-capture. Same
    // truncation as dump_script's `observed`, so a live-run value and a dumped step read identically.
    if (late.length) rec.errors = late;
    if (!rec.ok) { if (result !== undefined) rec.result = result; }
    else if (result === undefined) { /* a sleep has nothing to show */ }
    else if (step.capture !== false && (step.capture === true || READ_OPS.has(step.op) || (script && script.capture))) rec.result = truncate(result);
    out.steps.push(rec);
    if (!rec.ok) {
      out.pass = false;
      if (out.failedAt === undefined) out.failedAt = out.steps.length - 1;
      if (!(script && script.continueOnFail)) break;
    }
  }
  if (!out.steps.length) out.pass = false; // an empty script proves nothing
  return out;
}

/**
 * Run several scripts in ONE session — the suite half of `copse2 run <dir>`. Scripts are
 * independent tests, so by default the game is reset (driver.reload) BETWEEN them for
 * isolation (the first runs on the fresh connect); `reset:false` chains them on shared
 * state instead, and a driver without reload (a fake in tests) is a no-op either way.
 * A script is not started on a game the profile's enter recipe did not get into: it fails with `not-entered`.
 * Returns an aggregate + the per-script results (feed `suites` straight to toJUnit).
 * @param {any} driver
 * @param {Array<{name:string, script:Script}>} scripts
 * @param {{reset?:boolean}} [opts]
 * @returns {Promise<{pass:boolean, total:number, failed:number, suites:Array<{name:string, result:Awaited<ReturnType<typeof runScript>>}>}>}
 */
export async function runScripts(driver, scripts, { reset = true } = {}) {
  const suites = [];
  let failed = 0;
  for (let i = 0; i < scripts.length; i++) {
    const { script } = scripts[i];
    let stop = null;
    if (reset && i > 0 && typeof driver.reload === 'function') { try { await driver.reload(); } catch (e) { stop = refused(script, 'reload-failed', e instanceof Error ? e.message : String(e)); } }
    const out = stop ? null : notEntered(driver);
    const result = stop || (out ? refused(script, 'not-entered', out) : await runScript(driver, script));
    if (!result.pass) failed++;
    suites.push({ name: scripts[i].name || scripts[i].script.name || `script-${i}`, result });
  }
  return { pass: failed === 0, total: scripts.length, failed, suites };
}
