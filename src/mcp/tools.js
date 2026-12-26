// @ts-check
// copse2 MCP tool registry — one entry per tool: { name, description, inputSchema, run(state,args) }.
// `run` drives the live session in `state.cp` (a copse2 Driver from connect()) and RETURNS
// { data } / { error } — it never prints (stdout is the MCP protocol channel); server.js turns
// the result into an MCP tool result. The `connect` tool establishes state.cp (lazy-importing the
// puppeteer driver — the only peer-dep edge); `close` tears it down.
//
// The surface is deliberately small: copse2's interface is `eval`. The AI composes what it needs in JS
// that runs in the game frame, with an EVAL CONTEXT in scope — builtins (find/walk/synthTap/sleep/until/hook/
// unhookAll/sample/sampled/unsample/help) plus the helpers of the game's PROFILE (copse.profiles.mjs; src/core/profile.js). What
// is in scope for THIS game is on the interface card `connect` returns, and on help() in-page.

import { runScript, truncate } from '../script.js';

const needCp = (state) => {
  if (!state.cp) throw new Error(`no open game — call the \`connect\` tool with a url first${state.openError ? ` (the one given at the start did not open: ${state.openError})` : ''}`);
  return state.cp;
};

// ---- family taxonomy (signposting only; server.js prefixes descriptions and orders tools/list) ----------
export const FAMILY_ORDER = ['session', 'drive', 'observe', 'script'];
export const FAMILY = {
  connect: 'session', list_tabs: 'session', reload: 'session', close: 'session', viewport: 'session',
  eval: 'drive', input_click: 'drive', input_touch: 'drive', input_key: 'drive',
  screenshot: 'observe', logs: 'observe',
  run_script: 'script', dump_script: 'script',
};
export const HEADLINE = new Set(['connect', 'eval', 'run_script']);
export const familyTag = (name) => { const f = FAMILY[name]; return f ? `[${f}${HEADLINE.has(name) ? ' ★' : ''}] ` : ''; };

// ---- session recording (docs/SCRIPTS.md) ----------------------------------------------
// Tools tagged `record: true` push a script step + `observed` onto state.history after each successful call
// (wrapped at the bottom of this file), so `dump_script` can export the session as a replayable skeleton.
// Recorded: eval, the real-input tools (input_click / input_touch / input_key) and viewport — every action a
// replay needs. connect/reload/close are transport; logs/screenshot are observation — never recorded.
const pick = (a, keys) => Object.fromEntries(keys.filter((k) => a[k] != null).map((k) => [k, a[k]]));
const TARGET = ['at', 'css', 'frame', 'node'];
const toStep = (name, a = {}) => (
  name === 'eval' ? { op: 'eval', expr: a.expr, ...pick(a, ['timeout', 'frame']) }
    : name === 'input_click' ? { op: 'input.click', ...pick(a, [...TARGET, 'button', 'clickCount', 'holdMs']) }
      : name === 'input_touch' ? { op: 'input.touch', ...pick(a, [...TARGET, 'holdMs']) }
        : name === 'input_key' ? { op: 'input.key', ...pick(a, ['key', 'holdMs']) }
          : name === 'viewport' ? { op: 'viewport', ...pick(a, ['width', 'height', 'scale', 'mobile', 'reset']) }
            : null);
const TARGET_SCHEMA = {
  at: { type: 'array', items: { type: 'number' }, description: '[x, y] in top-page CSS px (what a screenshot of the page shows)' },
  css: { type: 'string', description: 'a CSS selector — clicks its centre; looked up in `frame` (default top: the outer page)' },
  frame: { type: 'string', description: "with css: 'top' (default) or a URL substring of the frame to look in" },
  node: { type: 'string', description: 'a copse2 node path in the game (e.g. Canvas/Home/lower/btn_shop) — its on-screen centre' },
};
const INPUT_RULE = 'press() calls a node\'s handlers; synthTap() (inside eval) is a synthetic touch in the engine that an overlay does NOT block; input_* goes through the BROWSER like a player\'s input (isTrusted, hit-tested: it lands on whatever is on top at that point — a container DOM button, or the canvas and then the engine\'s own hit test).';

// The connect/reload summary: where we are, the interface card (what's in scope for eval on THIS game),
// and how the enter recipe went. The card is read live from the page, so a stale profile shows as ✗ there.
const sessionSummary = async (cp) => {
  let card = null; try { card = await cp.help(); } catch (e) { card = { error: (e && e.message) || String(e) }; }
  return { interface: card, ...(cp.lastEnter ? { enter: cp.lastEnter } : {}), ...(cp.lastWake ? { wake: cp.lastWake } : {}) };
};

/** @type {{name:string,description:string,inputSchema:any,record?:boolean,run:(state:any,args:any)=>Promise<{data?:any,error?:string,image?:any,recoverable?:boolean,code?:string}>}[]} */
export const TOOLS = [
  {
    name: 'connect',
    description: 'Launch a browser at <url> (or ATTACH to an already-open tab), find the game frame, inject copse2, install the game\'s PROFILE, wake the tab and run the profile\'s ENTER recipe (e.g. tap ClickToPlay if there is one, then wait until idle). Call this FIRST. browserURL points at your own Chrome (started with --remote-debugging-port); attach:true + match drives an ALREADY-OPEN tab without navigating (omit match AND url → the ACTIVE tab). Returns {ok, url, engine, interface, enter, wake}: `interface` is the card of what is in scope for `eval` on THIS game — the profile\'s helpers (each live-checked) and the builtins. Read it before writing evals. enter:false skips the enter recipe. For a plain WEB page (no game engine) pass engine:"none": nothing is injected, and eval runs in the page itself with $ / $$ / rect / sleep / until — no frame needed.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'the running game URL (omit when attach:true — use match instead)' },
        headed: { type: 'boolean', description: 'show a visible browser window (default: headless)' },
        fps: { type: 'number', description: 'frame-rate cap (default 10; raise to watch smoothly)' },
        browserURL: { type: 'string', description: 'CDP URL of an existing Chrome (e.g. http://127.0.0.1:9222) — required for attach' },
        attach: { type: 'boolean', description: 'drive an already-open tab (no navigation) instead of opening a new one' },
        match: { description: 'when attach:true, pick the open tab to drive: a URL substring, a LIST of substrings (ALL must be present), or {url?,title?}. >1 tab matches → an error listing them (use `list_tabs` first, or `pick`). Omit match AND url → the ACTIVE tab.' },
        pick: { type: 'number', description: 'when several tabs match, attach to the one with this index in the list the error shows (the matching tabs only, so NOT the index from list_tabs)' },
        profiles: { type: 'array', items: {}, description: 'extra profiles (objects or file paths) tried BEFORE the auto-loaded copse.profiles.mjs' },
        enter: { type: 'boolean', description: 'run the profile\'s enter recipe after connecting (default true)' },
        preboot: { description: 'scripts to run BEFORE the game boots, for this session only: {name: "js statements" | {match: "url regex", src}}, a .js file path, or one source string. Launch mode: runs on the first load. Attach mode: the page is already loaded — use reload({preboot}) instead (or call reload after). Nothing is saved; disconnecting removes them.' },
        engine: { type: 'string', enum: ['cocos', 'pixi', 'auto', 'none'], description: 'which engine layer to drive (default cocos). "auto" looks which one the page has. "pixi" = PixiJS 8: the bundle is injected pre-boot, so it must be set at connect time. "none" = a plain web page: no inject / profile / enter, eval defaults to the top page.' },
      },
    },
    run: async (state, a) => {
      if (state.cp) { try { await state.cp.close(); } catch { /* ignore */ } state.cp = null; }
      state.history = []; // a new session starts a fresh recording (docs/SCRIPTS.md)
      const { connect } = await import('../drivers/puppeteer.js');
      const opts = { ...state.connectOpts };
      if (a.headed) opts.headless = false;
      if (typeof a.fps === 'number') opts.fpsCap = a.fps;
      if (a.browserURL) opts.browserURL = a.browserURL;
      if (a.attach) { opts.attach = true; opts.match = a.match || a.url; if (a.pick != null) opts.pick = a.pick; }
      if (a.profiles) opts.profiles = a.profiles;
      if (a.enter === false) opts.enter = false;
      if (a.preboot) opts.preboot = a.preboot;
      if (a.engine) opts.engine = a.engine;
      const target = a.url || opts.match || '';
      state.cp = await connect(target, opts);
      const at = () => { try { return state.cp.page.url() || target; } catch { return target; } };
      // paused = the renderer is HALTED in a debugger → inject deferred; calls fail fast until it resumes.
      if (state.cp.paused) return { data: { ok: true, url: at(), attached: true, paused: true, note: 'renderer HALTED (a debugger breakpoint) — inject deferred. Resume the tab, then call reload.' } };
      // stalled = init didn't finish in time (bundle/__copse install still queued, or no scene up yet).
      if (state.cp.stalled) return { data: { ok: true, url: at(), attached: true, injecting: true, note: 'inject did not finish in time — __copse may not be installed yet, or the engine has no scene up. Try eval("help()") in a moment, or reload.' } };
      if (state.cp.mode === 'web') return { data: { ok: true, url: at(), attached: !!opts.attach, engine: null, mode: 'web', ...(state.cp.attachedTab ? { attachedTab: state.cp.attachedTab } : {}), ...await sessionSummary(state.cp) } };
      if (!state.cp.installed) {
        return { data: {
          ok: false, url: at(), attached: !!opts.attach, installed: false,
          engine: state.cp.engineDetected ? state.cp.engine : null,
          note: 'copse2 could not install: no engine was found on this page (looked for a live cc.director scene and a Pixi Application). If this is a Pixi game you ATTACHED to after load, reconnect with engine:"pixi"; if it is a release Cocos build, `cc` may be tree-shaken away.',
        } };
      }
      const engine = typeof state.cp.engineReady === 'function' ? await state.cp.engineReady() : (state.cp.engine ?? null);
      return { data: { ok: true, url: at(), attached: !!opts.attach, engine, ...(state.cp.attachedTab ? { attachedTab: state.cp.attachedTab } : {}), ...await sessionSummary(state.cp) } };
    },
  },
  {
    name: 'list_tabs',
    description: "List the open tabs in a running Chrome (started with --remote-debugging-port) WITHOUT attaching — [{index,url,title,active}]. Use it BEFORE connect to see which tab to attach when several look alike: read the titles, then connect with attach:true + a fuller `match` (a list ANDs; title matches too). No session needed.",
    inputSchema: { type: 'object', properties: { browserURL: { type: 'string', description: 'CDP URL of the Chrome to inspect (e.g. http://127.0.0.1:9222)' } }, required: ['browserURL'] },
    run: async (state, a) => { const { browseTabs } = await import('../drivers/puppeteer.js'); return { data: { tabs: await browseTabs({ browserURL: a.browserURL }) } }; },
  },
  {
    name: 'reload',
    description: "Reload the attached tab over CDP, re-inject copse2, re-install the profile and re-run its enter recipe (so the game comes back to a playable state, ClickToPlay or not). Use it to pick up a new build / a different scene, or to recover a wedged or half-loaded page. enter:false skips the enter recipe; without `enter` it does what connect did — a session connected with enter:false reloads without it too. Returns {ok, reloaded, url, enter, …}.",
    inputSchema: { type: 'object', properties: { waitUntil: { type: 'string', description: "navigation wait condition: 'load' (default) | 'domcontentloaded' | 'networkidle0' | 'networkidle2'" }, enter: { type: 'boolean', description: 'false = skip the enter recipe after this reload. Default: as at connect. true cannot switch it back on for a session connected with enter:false — connect again for that' }, preboot: { description: 'register these before-boot scripts (same forms as connect.preboot) and THEN reload — the one-call way to run a one-off preboot on an attached tab' } } },
    run: async (state, a) => ({ data: await needCp(state).reload({ ...(a.waitUntil ? { waitUntil: a.waitUntil } : {}), ...(a.enter === false ? { enter: false } : {}), ...(a.preboot ? { preboot: a.preboot } : {}) }) }),
  },
  {
    name: 'eval',
    record: true,
    description: "Run JS in the game frame (main world) — copse2's primary tool: compose what you need. Every eval has an EVAL CONTEXT in scope: the builtins find(path) / walk(fn, from?) / synthTap(nodeOrPath) / sleep(ms) / until(cond, timeoutMs, intervalMs) / hook(obj, method, fn) / unhookAll() / help(), sample(name, what, opts) / sampled(name) / unsample(name) for a time series that outlives one eval (arm it, trigger the action in a later eval, read it back — a state that lives for a few hundred ms), plus the helpers of this game's PROFILE — which helpers exist depends on the game: read the `interface` card connect returned, or call help(). `cc` and `window` are in reach too. Pass an IIFE for multi-statement logic; top-level await works (a returned Promise is awaited). Returns {ok, value} (JSON-safe) or {ok:false, error}. frame:'top' runs in the OUTER page instead (the game usually sits in a cross-origin iframe it can't reach from inside): $ / $$ / rect / sleep / until are in scope there. On a session connected with engine:\"none\" (a web page) frame:'top' is the default.",
    inputSchema: { type: 'object', properties: { expr: { type: 'string', description: 'a JS expression (or IIFE) evaluated in the game frame with the eval context in scope' }, timeout: { type: 'string', description: "how long to allow before failing loud (default '60s'). Raise it for a deliberately long await/poll; it exists so a wedged renderer can't hang the call forever." }, frame: { type: 'string', description: "where to run: omit = the game frame (the top page under engine:'none'); 'top' = the outer page (with the DOM builtins); any other string = the first frame whose URL contains it (plain eval)" } }, required: ['expr'] },
    run: async (state, a) => ({ data: await needCp(state).eval(a.expr, { ...(a.timeout ? { timeout: a.timeout } : {}), ...(a.frame ? { frame: a.frame } : {}) }) }),
  },
  {
    name: 'input_click',
    record: true,
    description: `REAL mouse click (CDP Input). ${INPUT_RULE} Use it when the real path matters: an overlay should block it, a DOM .click() is ignored, a game ignores synthetic events, or the target is the outer page. Target: at:[x,y] | css (+frame) | node. Returns {ok, x, y, via, hit} — hit = the element actually at that point; plus errors if anything logged an error.`,
    inputSchema: { type: 'object', properties: { ...TARGET_SCHEMA, button: { type: 'string', enum: ['left', 'right', 'middle'] }, clickCount: { type: 'number' }, holdMs: { type: 'number', description: 'ms between press and release (a long-press)' } } },
    run: async (state, a) => ({ data: await needCp(state).inputClick(pick(a, TARGET), pick(a, ['button', 'clickCount', 'holdMs'])) }),
  },
  {
    name: 'input_touch',
    record: true,
    description: `REAL touch (CDP Input, touch emulation switched on for this session). Same targets and result as input_click — for games that only listen to touch. ${INPUT_RULE}`,
    inputSchema: { type: 'object', properties: { ...TARGET_SCHEMA, holdMs: { type: 'number', description: 'ms between touch start and end (a long-press)' } } },
    run: async (state, a) => ({ data: await needCp(state).inputTouch(pick(a, TARGET), pick(a, ['holdMs'])) }),
  },
  {
    name: 'input_key',
    record: true,
    description: 'REAL keyboard input (CDP Input) — the game canvas is focused first. key: "Space", "Enter", "ArrowLeft", "a", …; holdMs: ms between down and up.',
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, holdMs: { type: 'number' } }, required: ['key'] },
    run: async (state, a) => ({ data: await needCp(state).inputKey(a.key, pick(a, ['holdMs'])) }),
  },
  {
    name: 'viewport',
    record: true,
    description: 'Emulate a viewport size (CDP Emulation) — lasts until reset:true, close, or the next connect. {width, height, scale?, mobile?} or {reset:true}. Returns the size the page now sees.',
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' }, scale: { type: 'number', description: 'deviceScaleFactor (0 = the screen\'s)' }, mobile: { type: 'boolean' }, reset: { type: 'boolean' } } },
    run: async (state, a) => ({ data: await needCp(state).viewport(pick(a, ['width', 'height', 'scale', 'mobile', 'reset'])) }),
  },
  {
    name: 'screenshot',
    description: "Capture the page as a PNG — pairs a logic state with what's ACTUALLY on screen. `node` (a copse2 path) best-effort clips to that node's screen rect (falls back to the full frame). `path` writes the PNG to disk and returns {ok, path}; omit `path` to return the image INLINE.",
    inputSchema: { type: 'object', properties: { node: { type: 'string', description: 'copse2 node path to clip to (best-effort); `selector` is accepted as the old name' }, selector: { type: 'string', description: 'old name of `node`' }, path: { type: 'string', description: 'write the PNG here instead of returning it inline' } } },
    run: async (state, a) => { const r = await needCp(state).screenshot(a); return r && r.base64 ? { image: { data: r.base64, mimeType: r.mimeType } } : { data: r }; },
  },
  {
    name: 'logs',
    description: "Recent console output + uncaught errors captured from the game (all frames): [{level, text, t, stack?}]. SERVER-SIDE filtered so a chatty game's output never blows the token budget: `grep` (case-insensitive regex), `level` ('error'|'warn'|'log'|…|'pageerror'), `tail` (last N), `since` (the `i` of the last row you saw + 1). Combine them (since → level → grep → tail).",
    inputSchema: { type: 'object', properties: { grep: { type: 'string', description: 'case-insensitive regex over the log text' }, level: { type: 'string', description: "keep only this console level ('error'|'warn'|'log'|'info'|'debug'|'pageerror')" }, tail: { type: 'number', description: 'keep only the last N matching lines' }, since: { type: 'number', description: 'only rows logged from this `i` on: the `i` of the last row you saw + 1 (default 0 = all)' } } },
    run: async (state, a) => ({ data: await needCp(state).logs(a || {}) }),
  },
  {
    name: 'run_script',
    description: 'Run a sequence of steps in ONE call — a frozen playback script, or your ad-hoc batch (steps run back-to-back, no agent-turn latency between). A step is {op:"eval", expr, timeout?, frame?} (the eval context is in scope, same as the eval tool), {op:"input.click"|"input.touch", at|css(+frame)|node, holdMs?, button?}, {op:"input.key", key, holdMs?}, {op:"viewport", width, height | reset}, {op:"sleep", ms}, {op:"logs", since?} or {op:"screenshot", opts?} — dump_script emits exactly these. `script` = {name?, continueOnFail?, steps:[…]}; a step may carry `expect` (subset match: primitives ===, objects by key, arrays CONTAINS). No expect → passes on ok!==false; result.errors (a console error / throw during the step) fails it unless allowErrors, or narrow with `ignoreErrors` (regex|regex[]) / `errorGate` ("uncaught" | "off"). Stops at the first fail unless continueOnFail:true. A passing eval step auto-captures its (truncated) value; capture:false suppresses. Returns {pass, failedAt?, steps}.',
    inputSchema: { type: 'object', properties: { script: { type: 'object', description: 'the script: {name?, continueOnFail?, steps:[{op, expr?/ms?/since?/opts?, expect?, allowErrors?}, …]}' } }, required: ['script'] },
    run: async (state, a) => {
      const cp = needCp(state), r = await runScript(cp, a.script), e = cp.lastEnter;
      return { data: { ...r, ...(e && ['timeout', 'error'].includes(e.status) ? { enter: e } : !e && (cp.paused || cp.stalled) ? { enter: { status: 'not-run' } } : {}) } };   // said, not judged: the agent may have got the game going by hand since
    },
  },
  {
    name: 'dump_script',
    description: "Export this session's recording as a script skeleton: every eval made since connect, in order, each as a ready step plus `observed` (its actual result, truncated). To freeze a flow: drop the exploratory steps, trim each observed into a MINIMAL `expect` (usually 1-2 keys — full-result goldens are brittle), remove the observed fields, save as JSON, replay with run_script / `copse2 run`. reset:true clears the recording (a new connect also clears).",
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'script name to stamp on the export' }, reset: { type: 'boolean', description: 'clear the recording after exporting' } } },
    run: async (state, a) => {
      const steps = (state.history || []).slice();
      if (a.reset) state.history = [];
      return { data: { name: a.name || 'recorded-session', steps } };
    },
  },
  {
    name: 'close',
    description: 'Close the browser session opened by `connect` (attach mode just disconnects, leaving your browser open).',
    inputSchema: { type: 'object', properties: {} },
    run: async (state) => {
      if (state.cp) { await state.cp.close(); state.cp = null; }
      return { data: { ok: true } };
    },
  },
];

// Wrap the record-tagged tools so every successful call lands in state.history as a replayable step +
// observed — regardless of dispatch path (server or tests). A registry concern, transport-agnostic.
for (const t of TOOLS) {
  if (!t.record) continue;
  const orig = t.run;
  t.run = async (state, args) => {
    const res = await orig(state, args);
    if (res && !res.error) {
      const step = toStep(t.name, args);
      if (step) (state.history || (state.history = [])).push({ ...step, observed: truncate(res.data) });
    }
    return res;
  };
}

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
