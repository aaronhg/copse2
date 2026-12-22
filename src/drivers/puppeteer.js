// NOTE: intentionally NOT `// @ts-check` — this file is browser-driver glue; its
// `page.evaluate` callbacks run in the GAME's window (where `window.__copse`/`cc` live),
// so type-checking them against Node's lib produces only false positives.
// OPTIONAL driver (subpath `copse2/driver-puppeteer`). Drives a running Cocos/Pixi game in a
// real browser (system Chrome via puppeteer-core), injects copse2, and returns a Driver for
// `execute` (or a consumer's own loop, e.g. arbor). NOT loaded by `import 'copse2'` — keeps the
// core zero-dep. Needs the peer dep `puppeteer-core` and a built `dist/copse.inject.cocos.js` (+ `.pixi.js` for Pixi).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve as resolvePath, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { diff as coreDiff } from '../core/index.js';
import { engineCapabilities } from '../capabilities.js';
import { signature, visualVerdict } from '../sensors/pixel.js';
import { parseDur } from '../core/eval-cond.js';   // pure duration grammar ('2m'/'500ms'/n) — the same one samplers and eval timeouts use
import { installTop } from '../core/profile.js';   // the top-frame installer — self-contained, passed to frame.evaluate by source

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// `p`, or `dflt` if it takes longer than `ms`. The timer is CLEARED once `p` answers: a pending timer keeps the
// Node process alive, so racing against a bare sleep() made every one-shot command that attaches sit there for
// the rest of the longest budget (5s) AFTER printing its answer. Bound every wait through this, never sleep().
const within = async (p, ms, dflt) => {
  let timer;
  try { return await Promise.race([p, new Promise((res) => { timer = setTimeout(() => res(dflt), ms); })]); }
  finally { clearTimeout(timer); }
};
// How long to sleep between two looks at something that has been coming up for `elapsed` ms: short at first (a
// healthy reload is ready in milliseconds), then a tenth of the time already spent, up to `cap`. So noticing
// costs at most ~10% on top of the wait itself, and a slow boot is polled no harder than it ever was.
const nextLook = (elapsed, cap) => Math.min(cap, Math.max(25, elapsed / 10));

// Failures carry a machine-readable class next to the prose. `recoverable` = "the same call, made again,
// may just work — nothing needs a human first". Prose alone is readable but un-actionable: run_script has
// no retry and stops at the first failed step, and neither it nor an agent can tell "retry me" from "your
// selector is wrong" by string-matching a sentence. (the field report asked for this
// flag; the first pass shipped only the sentences.)
// Deliberately NOT recoverable: anything a retry would merely repeat — a match that matches nothing, an
// ambiguous match, a wedged renderer (retrying just re-hangs for another opTimeout).
// `copse: true` brands it as OURS. `code` is Node's own errno convention on Error, so harvesting any `.code`
// meant puppeteer's ECONNREFUSED surfaced to an agent as `✗ [ECONNREFUSED] …` — indistinguishable from the
// vocabulary this flag exists to define. A class you don't control the namespace of isn't a class.
const err = (message, { recoverable = false, code } = {}) => Object.assign(new Error(message), { copse: true, recoverable, ...(code ? { code } : {}) });

// ---- profiles (src/core/profile.js) ----------------------------------------------------------
// copse2 core ships NO framework / game knowledge. The driver loads PROFILES — eval-context helpers
// (proxy()/state()/…) plus an enter recipe — and installs them in-page, where the first profile whose
// `detect` holds on THIS page goes into the eval context. Sources, in priority order (earlier wins when
// several detect): connect({profiles}) → <cwd>/copse.profiles.mjs → <copse2>/copse.profiles.mjs (this
// machine's, git-ignored). Re-installed on every boot, since a navigation wipes the page.
// Load a profiles module. Callers only pass files that EXIST, so any failure here is a broken file (a syntax
// or import error) — surfaced with its path, never swallowed: a profile that silently didn't load is exactly
// what `copse2 profiles` exists to catch before you connect.
async function loadModuleProfiles(href) {
  let mod;
  try { mod = await import(href); }
  catch (e) { throw new Error(`profile file failed to load: ${fileURLToPath(href)} — ${(e && e.message) || e}`); }
  const def = mod.default ?? mod.profiles;
  return Array.isArray(def) ? def : (def ? [def] : []);
}
// A profiles[] item is a profile OBJECT or a FILE PATH (.mjs/.js/.json) to load — a path must exist.
async function coerceProfileItem(it) {
  if (it && typeof it === 'object') return [it];
  if (typeof it === 'string') {
    if (!existsSync(it)) throw new Error(`profile file not found: ${it} (a --profile / connect({profiles}) path must exist)`);
    if (it.endsWith('.json')) { const j = JSON.parse(readFileSync(it, 'utf8')); return Array.isArray(j) ? j : [j]; }
    return await loadModuleProfiles(pathToFileURL(resolvePath(it)).href);
  }
  return [];
}
// A profile crosses into the page as JSON, which DROPS functions. Accept a function wherever a source
// string is expected (a helper's impl, a check, detect, enter's done/when/do) and turn it into source here.
// Only CLOSURE-FREE functions round-trip (they run in-page, where your module's variables don't exist).
// fn.toString() of an object-method SHORTHAND (`helpers: { model(name) {…} }`) is `model(name) {…}` — not an
// expression, so it can't be compiled in-page. Turn it into a function expression; arrows and `function`s pass.
export function fnSrc(fn) {
  const src = fn.toString();
  if (/^(async\s+)?function\b/.test(src) || /^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(src)) return src;
  const m = /^(async\s+)?(\*\s*)?([A-Za-z_$][\w$]*)\s*\(/.exec(src);
  if (m) return `${m[1] ? 'async ' : ''}function${m[2] ? '*' : ''} ${src.slice(m[0].length - 1 - m[3].length)}`;
  return src;
}
const toSrc = (v, call) => (typeof v === 'function' ? (call ? `(${fnSrc(v)})()` : fnSrc(v)) : v);
export function profileToInjectable(p) {
  if (!p || typeof p !== 'object') return p;
  const out = { ...p };
  if (p.detect != null) out.detect = toSrc(p.detect, true);
  if (p.helpers) {
    out.helpers = {};
    for (const [k, h] of Object.entries(p.helpers)) {
      out.helpers[k] = typeof h === 'function' ? { impl: fnSrc(h) }
        : typeof h === 'string' ? { impl: h }
          : { ...h, impl: toSrc(h.impl), ...(h.check != null ? { check: toSrc(h.check, true) } : {}) };
    }
  }
  if (p.preboot) {
    out.preboot = {};
    for (const [k, v] of Object.entries(p.preboot)) {
      const asSrc = (x) => (typeof x === 'function' ? `(${fnSrc(x)})();` : x);
      out.preboot[k] = (v && typeof v === 'object') ? { ...v, src: asSrc(v.src) } : asSrc(v);
    }
  }
  if (p.top && p.top.helpers) {
    out.top = { ...p.top, helpers: {} };
    for (const [k, h] of Object.entries(p.top.helpers)) {
      out.top.helpers[k] = typeof h === 'function' ? { impl: fnSrc(h) }
        : typeof h === 'string' ? { impl: h }
          : { ...h, impl: toSrc(h.impl), ...(h.check != null ? { check: toSrc(h.check, true) } : {}) };
    }
  }
  if (p.enter) out.enter = { ...p.enter, done: toSrc(p.enter.done, true), steps: (p.enter.steps || []).map((st) => ({ ...st, when: toSrc(st.when, true), do: toSrc(st.do, true) })) };
  return out;
}
// Wrap each profile's preboot entries into self-guarded scripts: run only when `match` (a regex on
// location.href) holds, record {ran} / {error} in window.__copsePreboot[name], never throw into the page.
export function prebootSources(list) {
  const out = [];
  for (const p of list || []) {
    for (const [name, spec] of Object.entries((p && p.preboot) || {})) {
      const raw = typeof spec === 'string' || typeof spec === 'function' ? spec : spec && spec.src;
      const src = typeof raw === 'function' ? `(${fnSrc(raw)})();` : raw;
      if (!src) continue;
      const match = spec && typeof spec === 'object' && spec.match ? String(spec.match) : '';
      const id = `${(p && p.kind) || 'session'}.${name}`; const key = JSON.stringify(id);
      out.push({ name: id, code: `(function(){var R=(window.__copsePreboot=window.__copsePreboot||{});try{${match ? `if(!new RegExp(${JSON.stringify(match)}).test(location.href))return;` : ''}R[${key}]={ran:Date.now(),url:String(location.href)};\n${src}\n}catch(e){R[${key}]={error:String(e&&e.message||e)};}})();` });
    }
  }
  return out;
}
// connect({preboot}) / reload({preboot}) / --preboot accept: an object {name: src | {match, src} | fn}, a
// file path (.js/.mjs — its text is the script, named after the file), or a bare source string ('inline').
// Anything that LOOKS like a file path must exist (a typo'd path used to run as "inline source" — a syntax
// error that never even recorded itself), and every session preboot is compiled here first, so a broken one
// fails at connect with its name instead of silently not running in the page.
export function coercePreboot(v) {
  if (!v) return {};
  let out;
  if (typeof v === 'object') out = v;
  else {
    const s = String(v);
    const looksLikePath = /\.m?js$/.test(s) && !/[\s;(){}=]/.test(s);
    if (looksLikePath && !existsSync(s)) throw new Error(`preboot file not found: ${s}`);
    out = looksLikePath ? { [s.replace(/.*[/\\]/, '').replace(/\.m?js$/, '')]: readFileSync(s, 'utf8') } : { inline: s };
  }
  for (const [name, spec] of Object.entries(out)) {
    const raw = typeof spec === 'string' || typeof spec === 'function' ? spec : spec && spec.src;
    const src = typeof raw === 'function' ? `(${fnSrc(raw)})();` : raw;
    if (typeof src !== 'string' || !src) throw new Error(`preboot ${name}: needs JS statements (a string), a closure-free function, or {match, src}`);
    // eslint-disable-next-line no-new-func
    try { new Function(src); } catch (e) { throw new Error(`preboot ${name} does not compile: ${(e && e.message) || e}`); }
    if (spec && typeof spec === 'object' && spec.match != null) { try { new RegExp(String(spec.match)); } catch (e) { throw new Error(`preboot ${name}.match is not a valid regex: ${(e && e.message) || e}`); } }
  }
  return out;
}
export async function resolveProfiles(opts = {}) {
  const items = [];
  for (const it of (opts.profiles || [])) items.push(...await coerceProfileItem(it));
  const cwdFile = join(process.cwd(), 'copse.profiles.mjs');
  if (existsSync(cwdFile)) items.push(...await loadModuleProfiles(pathToFileURL(cwdFile).href));
  const own = new URL('../../copse.profiles.mjs', import.meta.url);
  if (existsSync(fileURLToPath(own)) && fileURLToPath(own) !== cwdFile) items.push(...await loadModuleProfiles(own.href));
  return items.map(profileToInjectable);
}

// Server-side filter for the captured console rows — applied in THIS Node process so a chatty game's 65KB
// never crosses back to an MCP client's token budget (SUGGESTIONS #2). since → level → grep on the text →
// tail; `arg` is an options object or a bare number (back-compat: a `since` index).
function filterLogs(buf, arg) {
  const o = typeof arg === 'number' ? { since: arg } : (arg || {});
  let out = buf.slice(o.since || 0);
  if (o.level) { const levels = [].concat(o.level); out = out.filter((l) => levels.includes(l.level)); }
  if (o.grep) { let re = null; try { re = new RegExp(o.grep, 'i'); } catch { /* literal */ } out = out.filter((l) => (re ? re.test(l.text || '') : (l.text || '').includes(o.grep))); }
  if (o.tail) out = out.slice(-o.tail);
  return out;
}
const DEFAULT_CHROME = process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/usr/bin/google-chrome';

async function loadPuppeteer() {
  try { return (await import('puppeteer-core')).default; }
  catch { throw new Error("copse2/driver-puppeteer needs `puppeteer-core` — run: npm i -D puppeteer-core"); }
}

// ---- attach tab selection (SUGGESTIONS B4) --------------------------------------------------------
// `match` may be a URL substring, a LIST of substrings (ALL must be present), or {url?,title?} — every
// condition is ANDed, and title is matchable too, so two builds sharing a url fragment (both carry
// `e=rd`) are still told apart. Empty (no match/url) → active-tab mode.
function normMatch(m) {
  if (!m) return [];
  if (Array.isArray(m)) return m.filter(Boolean).map((s) => ({ field: 'url', needle: String(s) }));
  if (typeof m === 'object') { const c = []; if (m.url) c.push({ field: 'url', needle: String(m.url) }); if (m.title) c.push({ field: 'title', needle: String(m.title) }); return c; }
  return [{ field: 'url', needle: String(m) }];
}
const condMatch = (conds, url, title) => conds.every((c) => (c.field === 'title' ? (title || '') : (url || '')).includes(c.needle));

// EVERY CDP read against a not-yet-chosen tab is race-bounded: a tab halted at a breakpoint answers
// nothing, and one unbounded await hangs the whole scan. `title()` used to be exactly that hole — it sat
// un-raced right next to a carefully raced evaluate, so a paused tab hung the scan the race was there to
// prevent. Bound both, and default rather than throw: a tab we can't read is a tab we don't pick.
const PROBE_MS = 800;
const probeTab = (pg, fn, dflt) => within(Promise.resolve().then(() => pg.evaluate(fn)).then((v) => v, () => dflt), PROBE_MS, dflt);
// null when the tab wouldn't answer in time — NOT ''. title() is an evaluate under the hood, so a tab whose
// main thread is busy (a Cocos loading screen doing heavy synchronous work — precisely when you attach) loses
// the race. Defaulting that to '' made a title-based `match` silently miss the tab AND then list it back to
// the user as "(no title)": a guess laundered into a fact, telling them to fix a match that was correct.
// The bound itself has to stay — an unbounded title() let one paused tab hang the whole scan.
// Its own budget, wider than PROBE_MS: title() is instant on a free main thread, so the bound only ever
// bites when the thread is busy with synchronous work (a loading screen's parse/compile bursts) — and at
// 800ms a burst-heavy tab could fail all 8 attach tries. 2.5s per probe still can't hang the scan (probes
// run in parallel) but rides out a burst; a tab busy CONTINUOUSLY beyond that gets the unreadable-title
// note in the failure rather than a silent miss.
const TITLE_MS = 2500;
const titleOf = (pg) => within(Promise.resolve().then(() => pg.title()).then((v) => v, () => null), TITLE_MS, null);
const showTitle = (t) => (t === null ? '(title unreadable — tab busy or paused)' : (t || '(no title)'));

// Enumerate a browser's open tabs → [{index,url,title,active}] (active = visible + focused). No injection,
// no navigation — safe reconnaissance. Probes run in PARALLEL and are each race-bounded, so N tabs cost
// ~one probe window, not N of them, and no single tab can hang the scan.
export async function listTabs(browser) {
  const pages = await browser.pages();
  return Promise.all(pages.map(async (pg, index) => ({
    index, url: pg.url(), title: await titleOf(pg),
    active: await probeTab(pg, () => document.visibilityState === 'visible' && document.hasFocus(), false),
  })));
}
// Connect to an existing Chrome JUST to list its tabs, then disconnect — for choosing a `match`/`pick`
// BEFORE connect (the chrome-devtools-mcp composition: it opens tabs, you pick which to attach).
export async function browseTabs({ browserURL, browserWSEndpoint } = {}) {
  if (!browserURL && !browserWSEndpoint) throw new Error('list tabs needs browserURL/browserWSEndpoint — start Chrome with --remote-debugging-port=9222');
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.connect({ browserURL, browserWSEndpoint, defaultViewport: null });
  try { return await listTabs(browser); } finally { try { browser.disconnect(); } catch { /* */ } }
}

/**
 * Launch (or connect to) a browser, load the game, inject copse2, install the profile, wake the tab and run
 * the profile's enter recipe → a Driver. The returned object is the Driver — eval/help/enter/wake/reload/
 * logs/screenshot (the AI surface), snapshot/interactive/anchors/press/get/call/reachable/probe/patch/
 * patchClear (harness + mast), visualCheck/captureBaseline (mast) — plus `page`, `frame` (the frame cc was
 * found in — may be a nested/cross-origin iframe), `browser`, `lastEnter`, `lastWake` and `close()`.
 * @param {string} url
 * @param {{engine?:'cocos'|'pixi'|'auto'|'none', bundlePath?:string|URL, executablePath?:string, browserURL?:string, browserWSEndpoint?:string, attach?:boolean, match?:string, pick?:number, attachTries?:number, headless?:any, viewport?:any, fpsCap?:number, timeout?:number, bootTries?:number, rebootTries?:number, readyTries?:number, readyTimeout?:number, installTimeout?:number, opTimeout?:number, rebootCooldown?:number, pauseProbeMs?:number, injectStallMs?:number, profiles?:any[], preboot?:any, enter?:boolean, maxLogs?:number, settle?:boolean|{maxMs?:number,interval?:number}}} [opts]
 *        `engine` picks the lane: 'cocos' (default), 'pixi', or 'auto' to detect from the page. See
 *        docs/ENGINES.md — the resolved value and what it implies are readable as cp.engine/cp.capabilities.
 *        The waits, and why each is the size it is. The rule they all follow: fail LOUD rather than long —
 *        a clear failure you can retry beats a silent wait you can't read.
 *        attachTries (8): seconds to wait for a tab matching `match` to appear. Short because the usual
 *        cause is a match that matches nothing, and the failure lists every open tab so you can fix it.
 *        bootTries (40): seconds to find a frame with a live cc scene on a COLD connect — a game may be
 *        booting from nothing, and this is the one wait worth being patient for.
 *        rebootTries (15): the budget for EACH wait phase of a reboot after a navigation detached us. The
 *        game was alive moments ago, so this is deliberately much shorter; a failed reboot is recoverable
 *        (see rebootCooldown), so undershooting costs one visible retry, not a wedged session.
 *        installTimeout (10000): ms for the injected bundle to expose window.__copse.
 *        readyTries (25): seconds for the engine to build a scene on a cold boot — NOT a hard gate, it
 *        falls through (a scene that never appears is the caller's to judge via eval/snapshot).
 *        readyTimeout (5000): ms an in-page call waits on unfinished init before saying which phase it's
 *        in and handing back control. Short by design — init keeps running, so retrying is the fix; the
 *        old unbounded wait turned a halted renderer into a silent 32-minute hang. Raise it to block instead.
 *        opTimeout (60000): ms ANY in-page call may take before failing loud. Most ops are milliseconds, so
 *        it never fires for them and only caps a hang: without it a renderer that wedges AFTER connect (a
 *        breakpoint mid-session) hung every call forever. `eval` can pass its own `{timeout}` — the
 *        one op whose duration is the caller's to choose.
 *        injectStallMs (= readyTimeout): ms connect waits on init before returning stalled:true. One
 *        number for "how long before copse2 says it isn't ready", whichever way you ask.
 *        rebootCooldown (2000): ms after a failed (re)connect during which calls fail fast with that
 *        reason instead of re-paying the boot budget each time. A navigation cancels it — the world
 *        just changed, so the retry is worth making now.
 *        attach: drive an ALREADY-OPEN tab in `browserURL`'s Chrome (find it by `match` URL
 *        substring; omit match+url to attach the ACTIVE tab; no navigation — for your own game
 *        behind a login/staging gate you opened yourself, so a fresh goto won't bounce you back to
 *        it). `close()` then just disconnects, leaving your browser open. Without attach,
 *        `browserURL` opens a new tab in that Chrome and `close()` closes that tab only.
 *        settle: after a mutating press/call, wait until the tree stabilises (tweens) then
 *        attach a `changed` auto-diff to the result. Default on; `settle:false` to disable.
 *        engine: 'cocos' (default) or 'pixi' (PixiJS 8 — docs/ENGINES.md). Picks the bundle and the
 *        boot probes. For 'pixi' the bundle is injected PRE-BOOT (evaluateOnNewDocument) because
 *        Pixi's `__PIXI_APP_INIT__` hook fires once during Application.init and is otherwise missed;
 *        `press` is async there, and refs are positional (§5) while `anchors()` is available.
 *        'none' = a plain web page (no engine): no inject, no profiles, no enter — eval runs in the
 *        top page by default (the DOM builtins $ / $$ / rect / sleep / until / help), and
 *        screenshot / logs / input_* / viewport / reload work as usual.
 *        profiles: extra profiles (objects or file paths), tried before the auto-loaded copse.profiles.mjs
 *        (docs/PROFILES.md). enter:false skips the wake + enter recipe at connect and reload.
 */
export async function connect(url, opts = {}) {
  const puppeteer = await loadPuppeteer();
  // WHICH ENGINE. copse2 drives Cocos (default) or PixiJS 8 (docs/ENGINES.md). The engine decides the
  // bundle, how the page is probed for a live engine, how fps is capped, and — for Pixi — WHEN the
  // bundle is injected (see the pre-boot injection below, which is a structural difference, not a flag).
  const engineOpt = opts.engine || 'cocos';
  if (!['cocos', 'pixi', 'auto', 'none'].includes(engineOpt)) throw new Error(`unknown engine ${JSON.stringify(engineOpt)} — expected 'cocos', 'pixi', 'auto' or 'none'`);
  // Refuse a call that can't mean what was written, BEFORE anything is launched: connect({attach:true, …}) put the
  // options where the url goes, so none were read — and a real Chrome was started instead of attaching to one.
  if (url != null && typeof url !== 'string') throw err('connect(url, opts): the first argument is the url and the options are the second — to attach without a url write connect(null, {attach:true, browserURL, match})', { code: 'bad-arg' });
  if (!opts.attach && !/^(https?:\/\/|file:|data:|about:|blob:|chrome)/i.test(url || '')) throw err(`connect: ${url ? `${JSON.stringify(url)} is not an absolute url (http://…)` : 'no url to open'} — to drive a tab that is already open pass attach:true with browserURL${opts.match ? ' (match is only read when attaching)' : ''}`, { code: 'bad-arg' });
  // 'none' = WEB MODE: a plain page with no engine. Nothing is looked for or injected; `frame` is the top
  // page, and eval defaults to frame:'top' (the DOM builtins). The engine lanes below never see it.
  const web = engineOpt === 'none';
  // 'auto' resolves DURING boot by probing the live page, so `engine` starts null and the rest of the
  // driver reads it through isPixi(). Everything that branches on the engine runs after bootInPage.
  const auto = engineOpt === 'auto';
  let engine = auto || web ? null : engineOpt;
  let engineDetected = !auto && !web;
  let engineResolved = !auto;   // has bootInPage actually decided yet? (auto + attach can return first)
  const isPixi = () => engine === 'pixi';
  let installed = false;   // did `__copse` actually come up? false = no engine on the page (doctor's finding)
  const BUNDLE_FILE = { cocos: 'copse.inject.cocos.js', pixi: 'copse.inject.pixi.js' };
  const bundleCache = {};
  // `bundlePath` names ONE bundle; `auto` may need EITHER. Rather than silently guessing which engine
  // the caller's bundle is for (and then failing deep inside boot), refuse the combination up front.
  // `doctor` correspondingly only forces auto when no bundlePath was given — the earlier version
  // forced it unconditionally, so `doctor --bundlePath …` always died with "run `npm run build` first
  // (or pass bundlePath)", contradicting the invocation the user had just typed.
  if (opts.bundlePath && auto) {
    throw new Error("bundlePath pins a single inject bundle, so it can't be combined with engine:'auto' — pass engine:'cocos' or engine:'pixi' alongside it.");
  }
  const bundleFor = (e) => {
    if (bundleCache[e]) return bundleCache[e];
    const file = BUNDLE_FILE[e];
    const path = opts.bundlePath || new URL(`../../dist/${file}`, import.meta.url);
    try { return (bundleCache[e] = readFileSync(path, 'utf8')); }
    catch (err) {
      if (err && err.code === 'ENOENT') throw new Error(`copse2 inject bundle not found at ${opts.bundlePath ? String(path) : `dist/${file}`} — run \`npm run build\` first (or pass bundlePath)`);
      throw err;
    }
  };
  // READ EVERY BUNDLE THIS RUN MIGHT NEED, NOW — before a browser exists. The read used to be the
  // first statement of connect() precisely so a missing dist/ fails before a process is spawned;
  // moving it into bundleFor put it after puppeteer.launch(), where the throw unwinds past the only
  // reference to `browser` and leaves an orphaned headless Chrome behind on every failed run. Under
  // auto that means BOTH bundles: the pixi one is pre-injected, and either may be chosen at boot.
  if (auto) { bundleFor('pixi'); bundleFor('cocos'); } else if (!web) bundleFor(engine);
  const remote = opts.browserURL || opts.browserWSEndpoint;
  // guard BEFORE creating a browser, so a misconfigured attach never leaks a launched one.
  if (opts.attach && !remote) throw new Error('attach mode needs browserURL/browserWSEndpoint — start Chrome with --remote-debugging-port=9222');
  const browser = remote
    ? await puppeteer.connect({ browserURL: opts.browserURL, browserWSEndpoint: opts.browserWSEndpoint, defaultViewport: null })
    : await puppeteer.launch({ executablePath: opts.executablePath || DEFAULT_CHROME, headless: opts.headless ?? 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'] });

  let page;
  // Undo exactly what was opened: a launched Chrome is closed; in a Chrome that was already running, only the tab
  // opened here is; an attached tab is left alone. browser.close() on a CONNECTED browser quits the user's Chrome.
  const giveBack = async () => {
    if (!remote) return browser.close();
    try { if (!opts.attach && page) await page.close(); } catch { /* the tab is gone already */ }
    return browser.disconnect();
  };

  // Give the browser back before rethrowing. A connect that throws AFTER the browser exists used to just
  // leak it: in attach mode that's a live CDP websocket that keeps the CALLER's process alive forever (a
  // failed connect made plain `node` hang at exit — an infinite wait hiding behind a clean error message),
  // and in launch mode it's an orphaned Chrome. Every post-browser throw in this function goes through
  // here; keep it that way if you add another.
  const bail = async (e) => {
    try { await giveBack(); } catch { /* the original failure is the one worth reporting */ }
    throw e;
  };
  // Wrap anything that can throw between here and the `cp` return. The comment above used to claim every
  // post-browser throw went through bail while three of them didn't — including page.goto, which fails on
  // the single most common mistake there is (dev server not running). A claimed invariant that the code
  // doesn't keep is worse than no invariant: it stops anyone from checking.
  const guard = async (fn) => { try { return await fn(); } catch (e) { return await bail(e); } };

  // attach mode: drive an ALREADY-OPEN tab (your own game behind a login/staging gate you opened
  // yourself) — find it by URL substring and DON'T navigate (a fresh goto would bounce you back out
  // of it; CDP attach opens no DevTools panel either). No match/url → the ACTIVE tab (the one being
  // viewed, or one another CDP tool such as chrome-devtools-mcp brought to front): visibilityState is
  // 'visible' only for each window's front tab; prefer the focused window when several qualify. Each
  // probe is race-bounded so a tab halted at a breakpoint can't hang the scan — which also means a
  // PAUSED tab reads 'hidden' and won't be picked: attach to a paused game via `match`.
  let attachedTab = null;
  if (opts.attach) {
    const conds = normMatch(opts.match || url);   // [] → active-tab mode
    const shown = JSON.stringify(opts.match || url);
    // Probe every tab CONCURRENTLY (each still race-bounded): the scan cost is one probe window, not one
    // per tab. Sequentially this was ~1.6s × tabs before attach could even start.
    const activeTab = async (pages) => {
      const vis = (await Promise.all(pages.map((pg) => probeTab(pg, () => document.visibilityState, 'hidden'))))
        .map((v, i) => (v === 'visible' ? pages[i] : null)).filter(Boolean);
      const focused = await Promise.all(vis.map((pg) => probeTab(pg, () => document.hasFocus(), false)));
      const i = focused.indexOf(true);
      return (i >= 0 ? vis[i] : vis[0]) || pages[0] || null;
    };
    // Short budget on purpose. This loop exists for a real race (copse2 starts, you open the game a moment
    // later), but the overwhelmingly common failure is a `match` that doesn't match anything — and 30s of
    // silence is a terrible way to be told about a typo when the tab list is right there, known, the whole
    // time. Wait briefly, then FAIL with what's actually open (below) so the fix is one edit, not one
    // `list_tabs` round trip.
    for (let i = 0, n = opts.attachTries ?? 8; i < n && !page; i++) {
      const pages = await browser.pages();
      if (conds.length) {
        // Collect ALL matches (url + title) — a lone `.find()` silently grabbed the FIRST, so two builds
        // sharing a url fragment connected to the wrong one, discovered late. >1 match is an ambiguity.
        const rows = await Promise.all(pages.map(async (pg) => ({ pg, url: pg.url(), title: await titleOf(pg) })));
        const cand = rows.filter((r) => condMatch(conds, r.url, r.title));
        if (cand.length > 1 && opts.pick == null) {
          await bail(err(`attach: ${cand.length} open tabs match ${shown} — narrow the match (a list ANDs, title matches too) or pass pick:<index>:\n`
            + cand.map((c, k) => `  [${k}] ${showTitle(c.title)} — ${c.url}`).join('\n'), { code: 'ambiguous-tab' }));
        }
        const chosen = cand[opts.pick || 0];
        if (chosen) { page = chosen.pg; attachedTab = { url: chosen.url, title: chosen.title ?? '', index: opts.pick || 0, of: cand.length }; }
      } else {
        page = await activeTab(pages);
        if (page) attachedTab = { url: page.url(), title: (await titleOf(page)) ?? '', index: 0, of: 1, active: true };
      }
      if (!page) await sleep(1000);
    }
    if (!page) {
      // Name what IS open. We just spent the whole budget looking at these tabs, so making the caller run
      // `list_tabs` to find out why the match missed is withholding an answer we already have.
      const open = await listTabs(browser).catch(() => []);
      const list = open.length
        ? '\n  open tabs:\n' + open.map((t) => `    [${t.index}]${t.active ? ' (active)' : ''} ${showTitle(t.title)} — ${t.url}`).join('\n')
        : ' (that Chrome has no tabs open)';
      // Don't tell someone their title match is wrong when we simply couldn't read the titles.
      const blind = conds.some((c) => c.field === 'title') && open.some((t) => t.title === null)
        ? '\n  NOTE: at least one tab did not report a title in time, so a title match cannot rule it out — match on url instead, or retry once the tab settles.' : '';
      await bail(err(conds.length
        ? `attach: no open tab matching ${shown} after ${opts.attachTries ?? 8}s — fix the match (a list ANDs; title matches too), or open the game in that Chrome.${list}${blind}`
        : `attach: no usable tab in that Chrome — open the game first.${list}`, { code: 'no-tab' }));
    }
  } else {
    page = await guard(() => browser.newPage());
    await guard(() => page.setViewport(opts.viewport || { width: 414, height: 896, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }));
  }

  // Capture console + uncaught errors from ALL frames (no injection needed; survives reloads).
  // Exposed as cp.logs() — closes the "doesn't-crash" gap: a handler that logs/throws
  // without a visible UI change is otherwise invisible.
  const logs = [];
  // `level` matches the in-page __copse.logs() field name (console method / 'pageerror'),
  // so the Driver/MCP log shape and the console-paste log shape agree.
  // logWindows: per-action collectors — a window keeps its OWN rows even after the ring buffer shift()s
  // its front off (an absolute index into `logs` slides once >maxLogs rows arrive mid-window).
  const logWindows = new Set();
  const cap = (level, text, extra) => { const row = { level, text, t: Date.now(), ...extra }; logs.push(row); if (logs.length > (opts.maxLogs ?? 2000)) logs.shift(); for (const w of logWindows) w.push(row); };
  page.on('console', (m) => { try { cap(m.type(), m.text()); } catch {} });
  page.on('pageerror', (e) => cap('pageerror', e.message, { stack: e.stack }));

  // PIXI: inject BEFORE the page's own scripts run. The reliable attach is Pixi core's
  // `__PIXI_APP_INIT__` hook, which fires once during Application.init and is simply MISSED if the
  // bundle lands afterwards — so unlike Cocos (where we poll for `cc` post-load) the Pixi bundle must
  // go in via evaluateOnNewDocument. Bonus: that registration survives navigations, so `reload()` and
  // the auto-reconnect path re-arm the hook for free. In ATTACH mode the page is already loaded and
  // this can't have run, so bootInPage falls back to injecting directly + findPixi's ladder.
  // In AUTO we arm it unconditionally: detection can only happen after load, but the hook must be in
  // place before it — so the cheap insurance is to pre-inject the Pixi bundle either way. On a Cocos
  // page it finds no Application, its bounded poll expires, and the Cocos bundle installs `__copse`
  // over it. That ~57kb of dead weight is why 'auto' is opt-in rather than the default for connect().
  if (isPixi() || auto) { try { await page.evaluateOnNewDocument(bundleFor('pixi')); } catch { /* attach-mode targets may refuse */ } }

  // Profiles to install once __copse is up (resolved once; re-installed on every boot/reload since a
  // navigation wipes the page). Empty unless a copse.profiles.mjs / opts.profiles exists. Resolved HERE,
  // before the first navigation, because a profile's PREBOOT scripts must be registered before the game's
  // own scripts run.
  // Profiles are per-game, so a web page has none. A typo'd --profile path throws here, post-browser.
  const profileList = web ? [] : await guard(() => resolveProfiles(opts));
  // PREBOOT: scripts that must run before the game boots (a hook on a global setter, a forced language, a
  // frame recorder). Two sources, one mechanism:
  //   • every profile's `preboot` — which profile applies is only known AFTER boot (detect needs the
  //     framework), so all are registered, each self-guarded by its `match` (a regex on location.href);
  //   • connect({preboot}) / reload({preboot}) — THIS session only; nothing is written anywhere.
  // Registered with evaluateOnNewDocument: puppeteer replays it into every frame incl. cross-origin
  // iframes, and it is scoped to this CDP session, so disconnecting removes it. Each records {ran,url} or
  // {error} in window.__copsePreboot for the card. ATTACH mode: the page is already loaded, so preboot takes
  // effect from the next reload() — reload({preboot}) registers and reloads in one call.
  const prebootNames = []; const prebootAt = {};   // name → when it was registered (vs the last navigation)
  const prebootIds = {};   // name → evaluateOnNewDocument identifier, so re-registering a name REPLACES it
  const registerPreboot = async (list) => {
    for (const src of list) {
      try {
        if (prebootIds[src.name]) { try { await page.removeScriptToEvaluateOnNewDocument(prebootIds[src.name]); } catch { /* already gone */ } }
        const { identifier } = await page.evaluateOnNewDocument(src.code);
        prebootIds[src.name] = identifier;
        if (!prebootNames.includes(src.name)) prebootNames.push(src.name);
        prebootAt[src.name] = Date.now();
      } catch { /* attach-mode targets may refuse */ }
    }
  };
  await registerPreboot(prebootSources(profileList));
  if (opts.preboot) await registerPreboot(prebootSources([{ kind: 'session', preboot: coercePreboot(opts.preboot) }]));

  // guard(): the most common connect failure of all (dev server down / a url that times out) — it must
  // not orphan the Chrome we just launched.
  if (!opts.attach) await guard(() => page.goto(url, { waitUntil: 'load', timeout: opts.timeout ?? 60000 }));

  // Find the frame that has cc — the game is often inside a (possibly nested, possibly
  // cross-origin) iframe. page.frames() gives EACH frame its own evaluate context, so
  // cross-origin works here (unlike in-page JS, which SOP blocks). Drive that frame.
  // 'ready' (an engine + a built scene/stage) | 'booting' (the engine is live but has nothing up yet) |
  // 'none' (no engine at all). The booting/none split is what lets the find-loop below tell "wait, it's
  // coming" from "nothing here", which are worth very different amounts of patience.
  // try/catch, NOT .catch(): a detached frame's evaluate throws SYNCHRONOUSLY (puppeteer guards the call
  // before it ever returns a promise), so the throw sails straight past a .catch() and out of the loop
  // that calls this. A frame can detach between page.frames() and this call on any reloading page — i.e.
  // routinely, in the build→reload loop copse2 is driven in.
  // RACE-BOUNDED, like every other probe against a frame we don't control yet. A halted renderer answers
  // an evaluate with neither a value NOR a throw — so an un-raced `await` here hung the find-loop forever,
  // and findMs (checked only between iterations) could never fire. That put the 32-minute silent hang
  // straight back into the recovery path this file exists to make safe: boot fails → bootFailed → next
  // call reboots → find-loop → hang, with opTimeout powerless because it wraps the evaluate, not this.
  // Verified before fixing: an op with opTimeout:4000 was still hanging at 12s.
  const PROBE_MS = 2000;   // generous for a property read (+ a possible look into SystemJS), still finite
  // "The renderer is halted" is a claim about the WHOLE tab, so it needs evidence from the whole tab: only
  // if nothing answered and something timed out. A latch on "any frame was ever slow" is not that — one
  // sluggish foreign iframe (ads/analytics/payments, and an editor preview is itself a cross-origin iframe)
  // would convict the renderer, turning a recoverable mid-rebuild `no-engine` into `renderer-silent`, which
  // is NOT recoverable and tells the caller to go resume a debugger that was never paused.
  // The bias is deliberate: calling a halted renderer `no-engine` costs one pointless retry, while calling a
  // mid-rebuild `renderer-silent` stops run_script dead and sends a human hunting a breakpoint. A throw
  // counts as an answer — it means something is alive enough to refuse us.
  let probeAnswered = false, probeTimedOut = false;
  // One race, both engines: the bound is a property of the FRAME (is this renderer answering at all?), not
  // of which engine we're asking about, so cocos and pixi must not each grow their own copy of it.
  const probe = async (f, fn) => {
    let timer;
    try {
      return await Promise.race([
        f.evaluate(fn).then((v) => { probeAnswered = true; return v; }),
        new Promise((res) => { timer = setTimeout(() => { probeTimedOut = true; res('none'); }, PROBE_MS); }),
      ]);
    } catch { probeAnswered = true; return 'none'; }
    finally { clearTimeout(timer); }   // the evaluate won → the timer must not fire and claim silence
  };
  const ccState = (f) => probe(f, async () => {
    let cc = window.cc;
    // LOOK, never load. import('cc') while the page is still fetching its scripts fails, SystemJS keeps that failure,
    // and the game's own import then gets it too: our probe stopped the game from ever booting. get() only answers
    // for what is already loaded. A SystemJS built without it is asked to import, but not before the page is complete.
    //
    // The module wins over a window.cc that is there already: the engine puts its legacy object on window, and that one
    // has no `input`, for one. Whichever happened to be there first used to decide what `cc` was in an eval.
    if (window.System) {
      try {
        const m = System.get ? System.get(System.resolve('cc')) : !(cc && cc.director) && document.readyState === 'complete' ? await System.import('cc') : null;
        const whole = m && m.default && m.default.director ? m.default : m;
        if (whole && whole.director) cc = whole;
      } catch {}
    }
    if (!(cc && cc.director && cc.director.getScene)) return 'none';
    window.cc = cc; const s = cc.director.getScene();
    return (s && (s.children || []).length) ? 'ready' : 'booting';
  });
  // Pixi's equivalent: an Application with a populated stage, from the init-hook capture or any of the
  // devtools globals (the bundle's own findPixi ladder covers the same ground once it's installed).
  // An app with an EMPTY stage is 'booting' for the same reason a sceneless cc.director is — Application
  // .init has run but the game hasn't put anything on screen yet, and that is worth waiting through.
  const pixiState = (f) => probe(f, () => {
    const app = (window.__copse && window.__copse.app)
      || (window.__copsePixi && window.__copsePixi.app)
      || (window.__PIXI_DEVTOOLS__ && window.__PIXI_DEVTOOLS__.app)
      || window.__PIXI_APP__;
    if (!(app && app.stage)) return 'none';
    return (app.stage.children || []).length ? 'ready' : 'booting';
  });
  // In AUTO, probe both and let the page decide; the engine that answers is the answer. Cocos is tried
  // first only because it's the primary lane, and the two are mutually exclusive in practice (a Pixi page
  // has no `window.cc`). A 'booting' cocos answer still short-circuits: it means cc IS there.
  const engineState = async (f) => {
    if (!auto) return { state: await (isPixi() ? pixiState(f) : ccState(f)), engine };
    const cc = await ccState(f);
    if (cc !== 'none') return { state: cc, engine: 'cocos' };
    const px = await pixiState(f);
    return { state: px, engine: px === 'none' ? null : 'pixi' };
  };

  let frame = page.mainFrame();
  // heat control: cap fps low for our headless launch (NOT pause — pausing can freeze a game still
  // loading). In attach mode it's the user's real browser/GPU, so leave its fps alone unless asked.
  const fps = opts.fpsCap ?? (opts.attach ? null : 10);

  // In-page init: find the cc frame → inject the bundle → install __copse → settle to a UI scene.
  // EVERY step is a frame.evaluate, which BLOCKS while the renderer is paused at a breakpoint. So we
  // run it as a promise and (in attach mode) don't force-await it: if you're sitting in the debugger it
  // stalls, connect returns anyway, and this finishes later when you resume (the queued evaluates run →
  // __copse installs → `ready` resolves). See the pause auto-detect below.
  // Find the cc frame → inject the bundle → install __copse → settle to a UI scene. Factored out so
  // `cp.reload()` can re-run it after a navigation (a reload replaces the frames + wipes __copse).
  // Init progress, published so a caller kept waiting is TOLD which phase is slow rather than just made
  // to wait. The reported session's core complaint wasn't the waiting, it was that 32 minutes of silence
  // gave it no way to tell "game stuck" from "script wrong" from "connection dead".
  let bootPhase = 'starting', bootAt = Date.now();
  // The coarsest poll for the find/scene waits (see nextLook). The BUDGETS below stay in seconds
  // (bootTries/readyTries are ~1s counts, and are public options).
  const POLL = 250;
  // The diagnosis for "this page has no engine on it", kept as one string because it is thrown from the
  // find phase AND quoted by doctor. It used to be a bare `Cannot read properties of undefined (reading
  // 'snapshot')` from the first read, which is both useless and hides the finding the caller needs.
  // The "what to do about it" half is IDENTICAL for both ways a page can turn out to have no engine
  // (nothing answered the find probe; __copse never installed), so it is written once — two copies of a
  // user-facing paragraph drift silently, and only one of them ever gets the fix.
  const NO_ENGINE_HELP = 'Looked for a live cc.director scene and a Pixi Application (init hook / __PIXI_APP__ / devtools globals). '
    + 'If this is a Pixi game you ATTACHED to after load, reconnect with engine:"pixi" so the pre-boot hook can arm; '
    + 'if it is a release Cocos build, `cc` may be tree-shaken away (docs/INJECT.md). Run `doctor` for the full report.';
  const noEngineMsg = (findMs) => `copse2: no frame in this tab has a live ${auto ? 'engine' : engine} after ${Math.round(findMs / 1000)}s (phase=finding-engine). `
    + 'The tab is probably still loading, on the wrong page, or the build is mid-rebuild — retry once the game is up. '
    + NO_ENGINE_HELP;
  // findMs/sceneMs are passed per-boot so a REBOOT can be impatient where a cold boot must not be — same
  // code, different patience. See reboot() below for why.
  const bootInPage = async ({ findMs = (opts.bootTries ?? 40) * 1000, sceneMs = (opts.readyTries ?? 25) * 1000 } = {}) => {
    if (web) { frame = page.mainFrame(); bootPhase = 'ready'; return; }   // nothing to find or inject
    bootPhase = 'finding-engine'; bootAt = Date.now(); probeAnswered = false; probeTimedOut = false;
    let found = null, booting = null, foundEngine = null, bootingEngine = null;
    for (let t0 = Date.now(); Date.now() - t0 < findMs && !found;) {
      booting = null; bootingEngine = null;
      for (const f of page.frames()) {
        // The budget has to be checked HERE too, not just between rounds: each probe can cost the full
        // PROBE_MS, so a page with several unresponsive frames overshoots findMs by a whole round.
        if (Date.now() - t0 >= findMs) break;
        const st = await engineState(f);
        if (st.state === 'ready') { found = f; foundEngine = st.engine; break; }
        if (st.state === 'booting' && !booting) { booting = f; bootingEngine = st.engine; }
      }
      if (!found && Date.now() - t0 < findMs) await sleep(nextLook(Date.now() - t0, POLL));   // don't sleep out a budget that's already spent
    }
    // No scene yet but the engine IS live → drive that frame anyway and let the install wait below cover the
    // last stretch of the engine's boot (the bundle self-installs once the engine is reachable). Note this
    // now picks the frame that actually HAS the engine; the old fall-through injected into page.mainFrame()
    // regardless, which is simply the wrong frame when the game is in an iframe.
    if (found || booting) {
      frame = found || booting;
      // In `auto`, whichever probe answered IS the answer — record it before anything branches on isPixi().
      const e = foundEngine || bootingEngine;
      if (auto && e) { engine = e; engineDetected = true; }
    }
    // But if NOTHING answered, injecting anywhere is hopeless — we just spent the entire find budget
    // proving no engine is in this tab, and waiting another installTimeout for a __copse that cannot appear
    // adds silence to a question already answered. Say so instead. (Measured: this alone was 10s of the
    // 25s a single op paid after a reload landed mid-rebuild.)
    //
    // This MUST throw rather than return a degraded session: a boot that returns leaves `frame` anchored to
    // page.mainFrame() — a perfectly LIVE frame with no game on it. Nothing about it is "detached", so
    // isDetached() never fires, reboot is never retried, and the session stays broken even after the game
    // comes back healthy. Throwing is what lets trackBoot record it and the next call retry. See the
    // bootFailed note below; pinned by test/driver-reconnect.l2.test.js.
    //
    // "no engine here" and "nobody answered" are different answers and must not share one message: a silent
    // frame is a renderer that isn't running JS at all, which retrying cannot fix (hence not recoverable).
    else if (!probeAnswered && probeTimedOut) { engine = engine ?? 'cocos'; engineResolved = true; throw err(`copse2: no frame in this tab answered an engine probe within ${Math.round(findMs / 1000)}s (phase=finding-engine) — the renderer isn't running JS at all, which almost always means it's halted at a breakpoint. Resume the tab, then retry.`, { code: 'renderer-silent' }); }
    // recoverable: the overwhelmingly common cause is a tab that's mid-rebuild or still loading, which
    // fixes itself. It can also be a tab on the wrong page, which won't — but retrying that is cheap and
    // harmless, whereas refusing to retry the common case is what wedged sessions in the first place.
    else { engine = engine ?? 'cocos'; engineResolved = true; throw err(noEngineMsg(findMs), { recoverable: true, code: 'no-engine' }); }
    // Nothing below may still be guessing: fall back to cocos so the rest of the boot (and `doctor`'s
    // report) runs over a defined engine — `engineDetected:false` is what tells a caller the page never
    // identified itself, which for doctor is the single most useful finding it can report.
    if (engine == null) engine = 'cocos';
    engineResolved = true;
    bootPhase = 'injecting';
    // Every remaining boot step is race-bounded like the find phase was — a renderer can halt BETWEEN
    // phases (the probe answers 'booting', then a breakpoint in some component's onLoad fires) and an
    // unbounded evaluate here hung the boot promise forever: sceneMs is only checked between awaits, so it
    // never fired; trackBoot never settled, so bootFailed/cooldown never engaged; and runBoot's queue means
    // every LATER boot waited behind the hung one — every call then died at its own deadline classified as
    // "[recoverable] reconnecting… retry", an agent retried forever, and the one true diagnosis (resume the
    // debugger) never surfaced. A mid-boot hang must FAIL the boot, loudly, with the renderer named.
    const BOOT_STEP_MS = 10000;
    const bootEv = async (fn, ...a) => {
      let timer;
      try {
        return await Promise.race([
          frame.evaluate(fn, ...a),
          new Promise((_, rej) => { timer = setTimeout(() => rej(err(`copse2: the renderer stopped answering mid-boot (phase=${bootPhase}) — almost certainly halted at a breakpoint. Resume the tab, then retry.`, { code: 'renderer-silent' })), BOOT_STEP_MS); }),
        ]);
      } finally { clearTimeout(timer); }
    };
    // Cocos: the bundle goes in now (the engine is already up, so there's nothing to pre-arm).
    // Pixi: evaluateOnNewDocument already ran it pre-boot in launch mode — but re-evaluating is
    // idempotent (installInitHook/install both no-op when already present) and is the ONLY path in
    // attach mode, where the page loaded before we ever saw it.
    await bootEv(bundleFor(engine));
    let up = await bootEv((pixi) => {
      if (window.__copse) return true;
      if (!window.copse) return false;
      if (pixi) window.copse.autoInstall();               // findPixi ladder → install (null-safe)
      // Guard `cc`: on a page with no engine (or a release build that tree-shook it away)
      // install(undefined) dies destructuring `{Button} = cc`, turning "no engine here" into an
      // opaque crash. The bundle's own auto-install already gates on findCC(); this call must too.
      else if (window.cc && window.cc.director) window.copse.install(window.cc);
      return !!window.__copse;
    }, isPixi());
    // installTimeout:0 must mean "don't wait", NOT "wait forever" — but puppeteer reads timeout:0 as
    // DISABLE THE TIMEOUT, so passing it through inverts the option into an unbounded hang. Skip instead.
    const installMs = opts.installTimeout ?? 10000;
    // The install step above already said whether __copse is up; only a not-yet needs waiting for (the bundle's
    // own poll is still looking). waitForFunction THROWS on timeout, so passing it proves the install.
    if (!up && installMs > 0) { await frame.waitForFunction(() => !!window.__copse, { timeout: installMs }); up = true; }
    installed = up;   // only now: on a RE-boot a concurrent call must not read "not installed" (final) while this is still "not yet"
    // install the profiles (eval-context helpers + enter recipe) into the fresh __copse before anything
    // reads state. ALWAYS called (an empty list still records "no profile" for the card). A broken profile is
    // survivable — its errors show on the card; a renderer that stopped answering is not — rethrow that one,
    // or the very next step just times out again with less context.
    try { await bootEv((x) => { try { window.__copse.installProfiles && window.__copse.installProfiles(x); } catch { /* */ } }, profileList); } catch (e) { if (e && e.code === 'renderer-silent') throw e; }
    if (fps != null) await bootEv(([f, pixi]) => {
      if (pixi) { try { const t = window.__copse.app.ticker; t.maxFPS = f; } catch {} return; }
      const G = window.cc.game; try { G.frameRate = f; } catch {} try { G.setFrameRate && G.setFrameRate(f); } catch {}
    }, [fps, isPixi()]);
    // Gate on the RUNTIME being usable (a scene/stage exists), NOT on "are there buttons yet". interactive()
    // only counts cc.Button, so a screen whose only entry point is a bare node with a touch handler (a
    // cocos intro's ClickToPlay) can NEVER satisfy it: every attach there burned the whole injectStallMs
    // spinning and then reported a bogus "still settling", when __copse had been up for seconds. Whether
    // there is anything to press is the CALLER's judgement (orient/snapshot already report it) — it was
    // never a readiness condition. A scene is O(1) to check and is already up on a loading/intro screen,
    // so this settles immediately there, while still keeping a fresh launch from handing back a session
    // whose getScene() is null (goto resolves on `load`, before the engine has built a scene).
    // NOT a hard gate — this loop just falls through when it runs out, and a scene that never appears
    // stays the CALLER's call (per the paragraph above).
    // Polled from NODE, deliberately, not via frame.waitForFunction({polling:'raf'}): rAF is FROZEN in a
    // hidden tab, so an in-page poll never runs there at all. Measured — a condition that became true at
    // 1s: visible tab 960ms, hidden tab NEVER (timed out at 8s). attach means driving your own browser,
    // where the game tab routinely isn't the frontmost one, so every reboot would have paid the full
    // budget instead of the ~ms this work exists to deliver: the optimization silently destroying the
    // thing it optimized, and every reconnect number here measured on a visible tab. CDP evaluate is not
    // throttled (measured: 1ms on a hidden tab), so polling from out here keeps the 250ms granularity AND
    // is immune to visibility. A detach mid-wait propagates, which is correct: the page moved, so this
    // boot is void and must be retried, not quietly completed.
    bootPhase = 'waiting-scene';
    for (let t0 = Date.now(); Date.now() - t0 < sceneMs;) {
      // a silent renderer throws out of the boot (bootEv), it doesn't stall it
      if (await bootEv((pixi) => {
        try { return !!(pixi ? (window.__copse && window.__copse.app && window.__copse.app.stage) : window.cc.director.getScene()); } catch { return false; }
      }, isPixi())) break;
      await sleep(nextLook(Date.now() - t0, POLL));
    }
    bootPhase = 'ready';
  };
  // A boot that FAILS (no cc found, or __copse never installed) leaves `frame` anchored to whatever
  // bootInPage last set — and when the find-loop comes up empty that's page.mainFrame(): a perfectly
  // LIVE frame with no game on it. Nothing about it is "detached", so isDetached() below never fires
  // again, reboot is never retried, and the session is wedged FOREVER: every later call throws
  // `__copse is undefined` and it stays broken even after the game comes back healthy. That is what
  // turned "the preview happened to reload mid-rebuild" into "reconnect by hand, every time". Track the
  // failure instead, so the next call retries it. Pinned by test/driver-reconnect.l2.test.js.
  let bootFailed = null;   // null | { at, error }
  const trackBoot = (p) => p.then((v) => { bootFailed = null; return v; },
    // A boot killed by a detach failed because the page moved under it, not because the page is broken —
    // the world already changed, so there is nothing to cool down from. at:0 → the next call retries at once.
    (e) => { bootFailed = { at: isDetached(e) ? 0 : Date.now(), error: (e && e.message) || String(e) }; throw e; });
  // A navigation means the world just changed, so a failed boot is worth retrying NOW rather than after the
  // cooldown — the build-finished→preview-reloads case, where the retry succeeds in ~4ms.
  // ANY frame, not just mainFrame: the game this tool exists for lives in an IFRAME (verified on the real
  // editor preview — cc sits in a cross-origin iframe), and when that preview reloads it is the IFRAME that
  // navigates. Filtering on mainFrame meant the self-heal never fired for the one shape that matters; the
  // measurement that "proved" it healed had navigated the whole tab, which is not what a preview does.
  // A timestamp, not a mutation of bootFailed.at: the ordering runs both ways (a navigation usually fires
  // BEFORE the boot it kills rejects), so the two facts have to be comparable rather than one overwriting
  // the other and losing the cancel.
  let lastNavAt = 0;
  page.on('framenavigated', () => { lastNavAt = Date.now(); });

  // Auto-reconnect (SUGGESTIONS #6): the page reloads a lot during testing (game refresh, mock-token
  // swap), which detaches the frame + wipes __copse → every in-page call throws "detached Frame". Detect
  // that class of error and TRANSPARENTLY re-find the cc frame + re-inject once, then retry — so a caller
  // never has to manually reconnect after a navigation. reboot() is de-duped so concurrent calls share one.
  const isDetached = (e) => { const m = (e && e.message) || String(e); return /detached|context was destroyed|Cannot find context|Target closed|Session closed|page has been closed/i.test(m); };
  // A page can wipe __copse WITHOUT detaching anything. An iframe that navigates IN PLACE (`f.src = f.src`,
  // a soft preview reload, the game redirecting itself) keeps its Frame object — verified: still in
  // page.frames(), detached:false, evaluate still succeeds — and simply gets a fresh document. The call
  // then fails with a plain TypeError from reaching into `window.__copse`, which isDetached() cannot see,
  // so no reboot fires and the session wedges exactly as it did before any of this work. Every reconnect
  // measurement here (including on a real editor preview) used page.reload(), the shape that DOES detach —
  // so the whole mechanism rested on a premise the iframe case never satisfies.
  // Ask the page rather than pattern-match the error: __copse missing is the fact that matters, and a
  // TypeError from the game's own code must not be mistaken for it.
  // async + try/catch, NOT .then(v,()=>false): a frame that detaches between the failed op and this probe
  // makes evaluate throw SYNCHRONOUSLY (the same hole ccState's comment documents — and the same mistake,
  // repeated), and a `.then` rejection handler never sees a sync throw, so the raw unbranded detach error
  // escaped the recovery entirely. And if we can't even ask, the frame IS gone — that's a yes, not a no.
  const copseGone = async () => {
    if (web) return false;   // there is no __copse to lose — an in-page error is just the page's
    try { return !!(await frame.evaluate(() => !window.__copse)); }
    catch { return true; }
  };

  let reinjects = 0;
  // ONE boot at a time, for EVERY entry point — the initial `ready`, a detach-driven reboot, and reload().
  // bootInPage mutates connect-scoped state (`frame`, `engine`, bootPhase/bootAt, probeAnswered/probeTimedOut,
  // and through
  // trackBoot bootFailed), so two of them interleaving means the last to settle wins: a healthy boot marked
  // failed by the other's rejection, or `frame` left on whatever the loser found. The old guard only deduped
  // reboot against reboot, which the reachable case walks straight past — attach returns stalled with `ready`
  // still booting, the caller does what the connect note tells them and reloads, and reload's boot races the
  // initial one.
  let inFlight = null;   // { at, p } — `at` is when the boot actually STARTED (Infinity until it does)
  const runBoot = (budget, { notBefore = 0, reinject = false } = {}) => {
    // Joining an in-flight boot is only sound if that boot can have SEEN the document the caller cares
    // about. One that hasn't started yet (at = Infinity) will observe whatever exists when it does, so it
    // is fresh for everybody; one that started before the caller's navigation cannot be, so that caller
    // queues behind it rather than being handed a boot of the page that is already gone.
    if (inFlight && inFlight.at >= notBefore) return inFlight.p;
    const prev = inFlight ? inFlight.p.catch(() => {}) : Promise.resolve();   // a prior boot's failure must not poison the chain
    const rec = { at: Infinity, p: null };
    rec.p = trackBoot(prev.then(async () => {
      rec.at = Date.now();
      frame = page.mainFrame();   // a navigation replaced every frame; bootInPage re-finds the cc one
      await bootInPage(budget);
      if (reinject && !web) {
        reinjects++;
        // Re-injection installs a FRESH __copse, so any patch/hold hooks the caller put in the page are gone
        // (bootInPage re-registers framework adapters; caller hooks it can't know about). Say so — a silent
        // re-inject turns "my patch stopped firing" into a false green that's very hard to trace back here.
        cap('warn', 'copse2: re-injected after a navigation — window.__copse is fresh, so any patch()/hook() wrappers and samplers you installed are GONE (profiles were re-installed automatically). Re-apply them if this flow depends on them.');
      }
    }));
    inFlight = rec;
    rec.p.catch(() => {}).then(() => { if (inFlight === rec) inFlight = null; });
    return rec.p;
  };

  const ready = runBoot({});   // the initial boot — cold budget, nothing to queue behind, not a re-inject
  let readySettled = false;
  ready.then(() => { readySettled = true; }, () => { readySettled = true; });  // also keeps an init failure from tripping unhandled-rejection

  // A reboot gets its OWN, much smaller budget than a cold connect — for EVERY wait phase, not just the
  // find. A cold boot may be waiting on a game booting from nothing; a reboot is waiting on a game that
  // was alive moments ago (measured: a healthy reload is back in ~2s on the real preview, and re-found in
  // ~2ms when it's already up). Overshooting is what made ONE op block for the whole cold budget.
  // Undershooting is cheap now that a failed boot is recoverable: the cost is one visible retry (the
  // cooldown below, which the next navigation cancels), not a wedged session.
  // Callers pass `lastNavAt` as the freshness mark rather than Date.now(): every op knocked over by the
  // SAME navigation then shares one boot instead of each queueing its own, while a boot older than that
  // navigation is still correctly refused.
  const reboot = (notBefore = 0) => { const ms = (opts.rebootTries ?? 15) * 1000; return runBoot({ findMs: ms, sceneMs: ms }, { notBefore, reinject: true }); };

  // `ready` is deliberately NOT awaited in attach mode (a tab paused in the debugger, or one that simply
  // hasn't booted yet, must not hang connect) — so it can still be pending here, and if the renderer is
  // halted it stays pending forever. ev() used to open with a bare `await ready`, so every call then
  // blocked on init unbounded and silently: one real session sat there 1953s (32 min) and only stopped
  // because the MCP host's idle timeout cut it.
  //
  // The wait is SHORT on purpose, and answering "not yet" is not the same as giving up: the boot keeps
  // running in the background, so the next call may just succeed. This gate only ever fires when someone
  // attaches to a not-yet-ready tab and drives it immediately — a state connect ALREADY reported as
  // stalled/paused. Waiting out a long budget there adds silence, not information; naming the phase and
  // handing control back adds information. Anyone who genuinely wants to block can raise readyTimeout.
  const readyBudget = opts.readyTimeout ?? 5000;
  const readyGate = async () => {
    if (readySettled) return;   // fast path: once init has settled, no race and no timer per call
    if (await within(ready.then(() => false, () => false), readyBudget, true)) throw err(`copse2: in-page init hasn't finished yet (phase=${bootPhase}, ${((Date.now() - bootAt) / 1000).toFixed(1)}s elapsed) — it's still running, so retry in a moment. If it never clears: phase=finding-cc means no frame has a live cc scene (tab still loading / on the wrong page / game never booted), and any phase stuck for minutes usually means the renderer is halted at a breakpoint.`,
      { recoverable: true, code: 'init-pending' });   // init is still running — the retry is the whole point
  };

  // Public evaluator: in-page calls wait for init, so a paused/deferred attach auto-unblocks them once
  // you resume. For launch + a live attach, `ready` is already settled → no extra delay. On a detached
  // frame (a navigation happened under us), re-inject and retry the call ONCE.
  // The ONE place every in-page read goes through, so the "no engine here" contract is enforced once
  // rather than hoped for. bootInPage's `installed:false` path leaves `window.__copse` undefined; a
  // read then died on `Cannot read properties of undefined (reading 'snapshot')`, which is both
  // useless and hides the diagnosis the caller needs. Fail with the finding instead.
  // Goes through err(), like every other SESSION failure: this was the one runtime path still throwing a
  // bare Error, so it carried no `copse2` brand and no code — errClass() read nothing off it and a caller
  // branching on the class silently fell through to prose-matching on exactly the diagnosis it most needs
  // to act on. (The bare `new Error`s above are pre-connect CONFIG errors — "you called this wrong" — and
  // deliberately stay unclassed; they are not something a retry or a reconnect can address.)
  // Not recoverable: reaching here means the boot SUCCEEDED and there is still no engine, so retrying
  // re-finds the same engine-less page. The fix is a different page or a different `engine` option.
  const notInstalled = () => err(
    `copse2 is not installed on this page — no ${engineDetected ? engine : 'engine'} was found. ${NO_ENGINE_HELP}`,
    { code: 'not-installed' },
  );
  const REBOOT_COOLDOWN = opts.rebootCooldown ?? 2000;
  // The LAST unbounded wait. readyGate above only covers init; once init has settled it's a no-op, and
  // this evaluate then had no bound at all — so a renderer that wedges AFTER connect (a breakpoint hit
  // mid-session, a game whose JS thread spins) hung every call forever, silently. Same 32-minute hole the
  // readyGate closed, entered at a later moment (verified: a post-connect wedge was still hanging with no
  // signal). Most ops are milliseconds, so a generous bound never fires for them and only caps the hang.
  // NOT recoverable: the renderer is halted, so an automatic retry just re-hangs for another full budget.
  // A non-positive cap falls back to the default rather than meaning "unbounded": this deadline exists
  // precisely so nothing hangs silently, and `opTimeout:0` / `eval({timeout:'0'})` reintroduced the very
  // 32-minute hang it was added to kill — through the knob its own error message points you at. There is
  // deliberately no way to switch it off; if an op is legitimately long, give it a large number.
  const positive = (ms, dflt) => (ms > 0 ? ms : dflt);
  const OP_TIMEOUT = positive(opts.opTimeout, 60000);
  // The deadline wraps the WHOLE call — readyGate and the reboot recovery included, not just the evaluate.
  // Bounding only the evaluate made the number a lie: `eval({timeout:'5s'})` could still burn readyGate
  // (5s) + a full reboot (~40s) before the 5s cap was even armed. A caller who says "5s" means the call,
  // not one interior step of it.
  const evWith = async (deadlineMs, fn, ...a) => {
    deadlineMs = positive(deadlineMs, OP_TIMEOUT);
    // `sent` — the op has actually been handed to the page. Every claim the deadline/retry logic makes
    // hinges on this bit: before it, the op provably never ran, so failing or retrying is FREE; after it,
    // "failed" can no longer mean "didn't happen". The old unbounded ev() never reported failure before the
    // op ran, so callers could safely read failure as not-run — the deadline broke that invariant, and an
    // agent told "[recoverable] … retry" re-fired presses that a zombie run then ALSO fired (double purchase).
    // `sent` is only assigned after frame.evaluate returns its promise — a detached frame throws
    // synchronously, and that path must read as "never sent".
    // `abandoned` — the deadline already REPORTED this call as failed. A zombie run that later finishes its
    // reboot must not fire the original op after the fact.
    let sent = false, abandoned = false;
    const lateAbort = () => err('copse2: this call was already reported as timed out — refusing to fire it late (the caller may have retried it already).', { code: 'op-timeout' });
    const run = (async () => {
      await readyGate();   // an init FAILURE isn't rethrown here — bootFailed carries it, so there's one recovery path, not two
      if (bootFailed) {
        // Re-paying the whole boot budget on every call is the opposite failure (a 3-step script paying it
        // per step, linearly); inside the cooldown, fail fast with the real reason instead — UNLESS a
        // navigation has landed since the failure, which is the whole point of the cooldown being cancellable.
        if (Date.now() - bootFailed.at < REBOOT_COOLDOWN && lastNavAt <= bootFailed.at) throw err(`copse2: not attached to a live game — the last (re)connect failed: ${bootFailed.error}. It retries on the next call; reconnect if the tab is on the wrong page.`,
          { recoverable: true, code: 'boot-failed' });
        await reboot(lastNavAt);
      }
      // A boot can SUCCEED and still leave nothing to talk to: no engine was found on the page, so
      // __copse never installed (see notInstalled). That is NOT a connection fault, so it must not take
      // the reboot/retry path above — re-finding the same engine-less page 15 times just launders a
      // diagnosis into a timeout. Report the finding, once, and let the caller act on it.
      if (!installed && !web) throw notInstalled();
      try {
        if (abandoned) throw lateAbort();
        const p = frame.evaluate(fn, ...a);   // sync throw (detached frame) → `sent` stays false
        sent = true;
        return await p;
      } catch (e) {
        const det = isDetached(e);
        if (!det && !(await copseGone())) throw e;   // a real in-page error — the game's, not the session's
        // IN FLIGHT when the world moved: the op reached the page and may have taken effect before the
        // context died — unknowable from here. Silently re-firing it was the old behavior, and for a
        // press/pm_set that's a double actuation; for a watch it silently restarted the whole window and
        // returned a timeline that starts AFTER the navigation. Hand the ambiguity to the caller instead.
        if (det && sent) throw err('copse2: the page navigated while this call was IN FLIGHT — it may or may not have taken effect. If it mutates state (press/pm_set/pm_notify), verify before retrying: a blind retry can fire it twice. Reads are safe to just retry.',
          { recoverable: true, code: 'interrupted' });
        // Never sent (sync detached throw), or the fn provably died on a missing __copse (copseGone) —
        // nothing ran, so a transparent reboot+retry is safe.
        await reboot(lastNavAt);
        if (!installed) throw notInstalled();   // same finding as above: this page has no engine to talk to
        if (abandoned) throw lateAbort();
        try {
          const p = frame.evaluate(fn, ...a);
          sent = true;
          return await p;
        } catch (e2) {
          if (!isDetached(e2) && !(await copseGone())) throw e2;
          throw err('copse2: the page navigated AGAIN while this call was being retried — wait for it to settle, then retry.', { recoverable: true, code: 'reconnecting' });
        }
      }
    })();
    run.catch(() => {});   // if the deadline wins, this may still settle later — don't trip unhandled-rejection
    let timer;
    // WHAT the call was doing when the clock ran out decides what to say and whether a retry helps.
    // `sent` is the honest divider — NOT bootPhase, which is also non-'ready' during the INITIAL attach
    // boot (where "the page navigated" would assert an event that never happened):
    //   never sent → nothing ran; retrying is safe by construction (and the zombie is barred above).
    //   sent       → the op is still running in the page and may complete AFTER this error — say so, so a
    //                mutating caller verifies instead of blindly re-firing.
    const capped = new Promise((_, rej) => {
      timer = setTimeout(() => {
        abandoned = true;
        rej(!sent
          ? err(`copse2: call gave up after ${Math.round(deadlineMs / 1000)}s — the session is still ${bootPhase !== 'ready' ? `getting to the game (phase=${bootPhase})` : 'recovering the connection'}, and the op was never sent to the page: nothing ran, retrying is safe. If this never clears, the renderer is probably halted at a breakpoint.`,
            { recoverable: true, code: 'reconnecting' })
          : err(`copse2: in-page call didn't return within ${Math.round(deadlineMs / 1000)}s — the renderer is almost certainly halted (a breakpoint, or the game's JS thread stuck in a loop). The call is STILL RUNNING in the page and may complete after this error: if it mutates state, verify before retrying. Resume the tab, or reconnect. Raise opTimeout (or pass a timeout) if this op legitimately takes longer.`,
            { code: 'op-timeout' }));
      }, deadlineMs);
    });
    try { return await Promise.race([run, capped]); } finally { clearTimeout(timer); }
  };
  const ev = (fn, ...a) => evWith(OP_TIMEOUT, fn, ...a);

  // Two DISTINCT attach conditions, kept apart so connect never hangs AND never mislabels one as the
  // other (they were conflated into one `paused` before, so a still-loading game read as "paused in the
  // debugger"). `paused` = a trivial evaluate won't even return → the renderer is genuinely HALTED
  // (debugger/OOPIF). `stalled` = evaluate returns fine, but init didn't finish within injectStallMs —
  // the bundle/__copse install is still queued, or the engine has no scene up yet. This used to fire on
  // any intro screen (init waited for interactive()>0, which a Button-less intro never reaches); it now
  // means init genuinely didn't complete. Launch can't be pre-paused → await fully (init errors still throw).
  let paused = false, stalled = false;
  let lastEnter = null, lastWake = null;   // see cp.enter() / cp.wake()
  // A tab just brought to front (or a page just loaded) shows its first frame well before it takes input: a tap in
  // that gap is lost. wake() answers as soon as it can, and leaves here when the gap is over, for whoever is about
  // to ACT: the first enter step, and a real input when the tab really came from the background (`cameFront`).
  const WAKE_WINDOW = 500;
  let settledAt = 0, cameFront = false;
  const sleepUntil = async (t) => { const left = t - Date.now(); if (left > 0) await sleep(left); };
  if (!opts.attach) {
    try { await ready; } catch (e) { await bail(e); }   // a launch whose init failed must not leave its Chrome running
  } else {
    const probe = await within(page.evaluate(() => 1).then(() => 'live', () => 'live'), opts.pauseProbeMs ?? 1200, 'frozen');
    if (probe === 'frozen') paused = true;
    // Same budget as readyGate, deliberately: "how long copse2 waits for init before saying it isn't ready"
    // should be ONE number, whether you ask via connect (stalled) or via a call (phase=...). This used to
    // block 20s — back when connect returning was the only chance to learn anything. Now a call answers the
    // same question in 5s AND names the phase, so blocking connect any longer only adds silence.
    else if ((await within(ready.then(() => 'ok', () => 'ok'), opts.injectStallMs ?? readyBudget, 'stall')) === 'stall') stalled = true;
    if (paused || stalled) ready.catch(() => {}); // settles on resume / once init finishes; don't trip unhandled-rejection
  }

  // A relevant (small) snapshot is the basis for settle + auto-delta around mutating ops.
  const snapRel = () => ev(() => window.__copse.snapshot({ relevant: true }));
  // The `changed` diff includes inactive nodes so a panel toggling active reports as activated/deactivated
  // (not just appeared/disappeared) — a node must be in BOTH before+after for coreDiff to see the flip.
  const snapDiff = () => ev(() => window.__copse.snapshot({ relevant: true, includeInactive: true }));
  // structural signature — refs + active + interactable; ignores label TEXT so a ticking
  // clock/timer doesn't prevent the tree from being judged "stable".
  const sig = (s) => s.map((d) => `${d.ref}|${d.active === false ? 0 : 1}|${d.interactable === false ? 0 : 1}`).join('\n');
  const settleCfg = opts.settle === false ? null : { maxMs: 3000, interval: 150, ...(typeof opts.settle === 'object' ? opts.settle : {}) };

  // Q3: after a mutating action, poll until the tree stops changing (handles tweens /
  // scene transitions of unknown duration) — fast for instant changes, bounded by maxMs.
  async function settle() {
    if (!settleCfg) return;
    let prev = sig(await snapRel()); const t0 = Date.now();
    while (Date.now() - t0 < settleCfg.maxMs) {
      await sleep(settleCfg.interval);
      const cur = sig(await snapRel());
      if (cur === prev) return;   // two consecutive equal reads → settled
      prev = cur;
    }
  }
  // Q2: run a state-mutating action, settle, then attach `changed` (auto-diff) to the
  // result — so callers/agents get "what this did" without manual snapshot/diff steps.
  async function mutate(action) {
    const before = settleCfg ? await snapDiff() : null;
    const logWin = []; logWindows.add(logWin);                 // collect THIS action's logs directly (not by index)
    let r;
    try {
      r = await action();
      // The actuation has HAPPENED. Everything below is OBSERVATION (settle / diff), and an observation
      // failure must not be reported as the action failing: the commonest trigger is the action ITSELF
      // navigating the page (a restart/confirm button), whose settle-snapshot then trips the detach — the
      // caller was handed "[recoverable] … retry" for a press that already fired, an agent obeyed, and the
      // press fired twice (a second purchase), with the evidence of the first success silently discarded.
      // Annotate the result instead: the action's ok/fired stand; what was lost is only the after-state.
      try {
        await settle();
        if (before && r && typeof r === 'object') {
          const c = coreDiff(before, await snapDiff());
          if (c.appeared.length || c.disappeared.length || c.activated.length || c.deactivated.length || c.labelChanged.length) r.changed = c;
        }
      } catch (e) {
        if (r && typeof r === 'object') r.observation = { lost: true, error: (e && e.message) || String(e), note: 'the action itself COMPLETED; only its after-state could not be read (the page likely navigated under the settle). Do not re-fire the action to see the state — read it with eval/snapshot once the page is back.' };
      }
    } finally { logWindows.delete(logWin); }
    // doesn't-crash signal: any error console / uncaught pageerror during the action+settle window. Catches a
    // handler that THREW even when the engine swallowed it to console.error — the action still returns ok:true, but
    // `errors` surfaces it (and the harness hard-fails on it). Captured out-of-band over CDP, so it's reliable.
    if (r && typeof r === 'object') {
      const errs = logWin.filter((l) => l.level === 'error' || l.level === 'pageerror');
      if (errs.length) r.errors = errs.map((l) => ({ level: l.level, text: l.text, ...(l.stack ? { stack: l.stack } : {}) }));
    }
    return r;
  }

  // ---- node-anchored visual layer (P1b) --------------------------------------------------------------
  // Reduce a node's on-screen pixels to a signature: read the in-page manifest (rect + dynamic mask rects,
  // viewport CSS px) → CDP-screenshot JUST that rect → downsample to grid×grid IN-PAGE (a 2D canvas decodes
  // the opaque screenshot for free; the game's own WebGL canvas can't be read from JS) → signature() the
  // tiny RGBA in Node. Masks are painted before downscaling so animation/particle/text jitter never signs.
  const VGRID = 16;
  // The visual pipeline's raw page.* calls (screenshot, the in-page decode) bypass evWith on purpose —
  // they aren't cc-frame ops — but unbounded they hung forever on a halted renderer, and because the MCP
  // server serializes tool calls, ONE hung visual_check wedged every tool after it: the exact silent-hang
  // class evWith exists to kill, alive in a side door. The pipeline already degrades loud via `reason`
  // fields, so a timeout degrades the same way instead of hanging.
  const TIMED_OUT = Symbol('timed-out');
  const boundedPage = (p, ms = OP_TIMEOUT) => within(p, ms, TIMED_OUT);
  // The cc frame may be a nested/OOPIF iframe offset from the top page. page.screenshot clips in TOP-page
  // coords while the manifest rect is IFRAME-local, so resolve the cc frame's offset in the top page (0,0
  // for the main frame). Returns null when it can't be determined (an OOPIF with no reachable frameElement)
  // → visualSig then degrades LOUD instead of screenshotting the wrong region.
  async function ccFrameOffset() {
    if (frame === page.mainFrame()) return { x: 0, y: 0 };
    let el; try { el = await boundedPage(frame.frameElement()); } catch { el = null; }
    if (!el || el === TIMED_OUT) return null;
    let box; try { box = await boundedPage(el.boundingBox()); } catch { box = null; } finally { try { await el.dispose(); } catch { /* */ } }
    return box && box !== TIMED_OUT ? { x: box.x, y: box.y } : null;
  }
  async function visualSig(ref, o = {}) {
    const grid = o.grid || VGRID;
    const manifest = await ev((r) => window.__copse.visualManifest(r), ref);
    if (!manifest || !manifest.rect) return { manifest, sig: null, reason: (manifest && manifest.reason) || 'no-manifest' };
    const vp = await ev(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => null);
    const r = manifest.rect;
    const x = Math.max(0, r.x), y = Math.max(0, r.y);
    let w = r.w - (x - r.x), h = r.h - (y - r.y);              // trim the part clamped off the top/left
    if (vp) { w = Math.min(w, vp.w - x); h = Math.min(h, vp.h - y); } // and off the right/bottom
    if (!(w >= 1 && h >= 1)) {
      // fully outside the viewport (negative/over-far coords) reads as a real "not on screen" answer, not
      // a sampling failure — distinguish so a caller sees `offscreen` vs a genuinely degenerate rect.
      const off = r.x + r.w <= 0 || r.y + r.h <= 0 || (vp && (r.x >= vp.w || r.y >= vp.h));
      return { manifest, sig: null, reason: off ? 'offscreen' : 'degenerate-rect' };
    }
    // rect/masks are iframe-LOCAL; the CDP screenshot clips in TOP-page coords → add the cc frame's offset.
    const foff = await ccFrameOffset();
    if (!foff) return { manifest, sig: null, reason: 'iframe-offset-unknown' }; // OOPIF we can't place → degrade loud
    const local = { x, y, width: w, height: h };                        // iframe-local region (mask math)
    const clip = { x: x + foff.x, y: y + foff.y, width: w, height: h };  // top-page region (the screenshot)
    // version-safe: recent puppeteer returns a Uint8Array (the `encoding:'base64'` option is gone) → base64 in Node.
    const shot = await boundedPage(page.screenshot({ clip, type: 'png' }).catch(() => null));
    if (shot === TIMED_OUT) return { manifest, sig: null, reason: 'renderer-silent' };
    if (!shot) return { manifest, sig: null, reason: 'screenshot-failed' };
    const png = Buffer.from(shot).toString('base64');
    // Decode+downsample in-page. Guard it like its siblings above: a CSP that blocks data: imgs (or any
    // decode failure) must degrade LOUD, not throw out of visualSig and reject the whole visualCheck.
    const rgba = await boundedPage(page.evaluate(async ({ b64, grid, masks, clip }) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('decode')); img.src = 'data:image/png;base64,' + b64; });
      const fw = img.width || 1, fh = img.height || 1;
      const scratch = document.createElement('canvas'); scratch.width = fw; scratch.height = fh;
      const ctx = scratch.getContext('2d'); ctx.drawImage(img, 0, 0);
      const sx = fw / clip.width, sy = fh / clip.height;       // screenshot px per CSS px (≈ devicePixelRatio)
      ctx.fillStyle = '#000';
      for (const m of masks || []) ctx.fillRect((m.x - clip.x) * sx, (m.y - clip.y) * sy, m.w * sx, m.h * sy);
      const small = document.createElement('canvas'); small.width = grid; small.height = grid;
      const s2 = small.getContext('2d'); s2.drawImage(scratch, 0, 0, grid, grid);
      return Array.from(s2.getImageData(0, 0, grid, grid).data);
    }, { b64: png, grid, masks: manifest.maskRects, clip: local }).catch(() => null)); // masks are iframe-local → pass the local region
    if (rgba === TIMED_OUT) return { manifest, sig: null, reason: 'renderer-silent' };
    if (!rgba) return { manifest, sig: null, reason: 'decode-failed' };
    return { manifest, sig: signature(rgba, grid, grid, { grid }), grid };
  }

  // The eval itself: runs `expr` in the cc frame with the eval context in scope (see cp.eval for errors).
  // The in-page half, shared by the game frame (holder '__copse') and any other frame (holder '__copseTop',
  // the outer page's context). Self-contained: it's serialized into whichever frame runs it.
  // `topKey` (top frame only) = the helper set the caller expects there; anything else installed → nothing runs.
  // An eval answers a failure instead of throwing it, so the "is __copse still there" question evWith asks after a
  // throw would never come up — a page that reloaded itself just kept saying `find is not defined`. So it is settled
  // here, BEFORE anything runs: throw, and evWith re-injects and sends the same expression for its first real run.
  const EVAL_IN_PAGE = ([code, holderKey, topKey]) => {
    if (holderKey === '__copse' && !window.__copse) throw new Error('copse2: window.__copse is gone from this page');
    if (topKey != null && !(window.__copseTop && window.__copseTop.key === topKey)) return { staleTop: true };
    const wrap = (v) => { let value = v; try { JSON.stringify(v); } catch { try { value = String(v); } catch { value = '[unserializable]'; } } return { ok: true, value }; };
    // Auto-wrap top-level `await` in an async IIFE (SUGGESTIONS #5) so `await fetch(...)` etc. just work
    // instead of "await is only valid in async functions". Try the expression form first (returns the
    // value of a single `await x`); on a SyntaxError (multi-statement body) fall back to a block IIFE.
    // Every eval runs with the eval context in scope (builtins + the active profile's helpers — see
    // src/core/profile.js), so find()/tap()/until()/state()… are bare names. Indirect eval is sloppy
    // global code, so `with` is legal here; the completion value of the block is the expression's value.
    // The scope object is a fresh CHILD of the context, so `var state = …` / `find = …` in one eval lands on
    // the child and dies with it instead of clobbering a helper for every later eval (persist on purpose via
    // window.x). Names still resolve through the prototype, including helpers installed after this line.
    // ensureProfile first: if no profile had detected yet (the framework came up after inject), this eval
    // re-checks, so its helpers are in scope from the first eval after the game finishes booting.
    const run = (src) => {
      try { if (holderKey === '__copse' && window.__copse && window.__copse.ensureProfile) window.__copse.ensureProfile(); } catch { /* the card reports it */ }
      return (0, eval)('with (Object.create((window[' + JSON.stringify(holderKey) + '] && window[' + JSON.stringify(holderKey) + '].ctx) || null)) {\n' + src + '\n}');
    };
    const evalCode = () => {
      if (!/\bawait\b/.test(code)) return run(code);
      try { return run('(async()=>{ return (' + code + '\n); })()'); }
      catch (e) { if (e instanceof SyntaxError) return run('(async()=>{ ' + code + '\n})()'); throw e; }
    };
    try {
      const r = evalCode();
      return (r && typeof r.then === 'function') ? r.then(wrap, (e) => ({ ok: false, error: (e && e.message) || String(e) })) : wrap(r);
    } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  };
  // `frame` picks where the eval runs: omitted → the game frame (eval context + profile helpers); 'top' →
  // the top page (the profile's `top.helpers` + DOM builtins — reaches a cross-origin parent the game frame
  // can't); any other string → the first frame whose URL contains it (plain eval, no context).
  const frameFor = (spec) => {
    if (spec === 'top') return page.mainFrame();
    const f = page.frames().find((x) => { try { return x.url().includes(spec); } catch { return false; } });
    if (!f) throw err(`copse2: no frame whose URL contains ${JSON.stringify(spec)} — frames: ${page.frames().map((x) => x.url()).join(' | ')}`, { code: 'no-frame' });
    return f;
  };
  // The ACTIVE profile's top helpers, as the set the top frame should have. Which profile applies is only known
  // after detect (possibly late), so ask the game frame until it names one; after that only a new document can
  // change the answer, and a framenavigated says so. `key` names the set, so a frame holding another (or none —
  // its page reloaded) is recognised and reinstalled.
  // A game frame that lost its __copse can't name a profile: with top helpers at stake that is worth the re-inject
  // (a throw is what evWith recovers on), without any it is not — the outer page of a dead game must stay quick to read.
  let topKind = null, topKindNav = -1;
  const anyTop = profileList.some((p) => p && p.top && p.top.helpers);
  const topSet = async (deadline = OP_TIMEOUT) => {
    if (!web && (topKind == null || topKindNav !== lastNavAt)) {
      topKindNav = lastNavAt; topKind = null;   // null while asking: a concurrent call must ask too, not take the old page's answer
      try {
        topKind = await evWith(deadline, (need) => {
          if (need && !window.__copse) throw new Error('copse2: window.__copse is gone from this page');
          return window.__copseProfile && window.__copseProfile.active ? window.__copseProfile.active.kind : null;
        }, anyTop);
      } catch { topKind = null; }
    }
    const prof = topKind && profileList.find((p) => p && p.kind === topKind);
    const helpers = (prof && prof.top && prof.top.helpers) || {};
    return { kind: topKind, helpers, key: `${topKind || ''}|${Object.keys(helpers).join(',')}` };
  };
  // ALWAYS install — the DOM builtins ($ / $$ / rect / sleep / until / help) are promised for frame:'top'
  // whether or not the profile brings top helpers.
  const installTopSet = (set) => boundedPage(page.mainFrame().evaluate(installTop, set).catch(() => null));
  const ensureTop = async () => {
    const set = await topSet();
    const have = await boundedPage(page.mainFrame().evaluate(() => (window.__copseTop ? window.__copseTop.key : null)).catch(() => null));
    if (have !== set.key) await installTopSet(set);
    return Object.keys(set.helpers).length ? set.kind : null;   // the card gets a `top` section only when there are helpers
  };
  const evalRaw = async (expr, o = {}) => {
    const deadline = positive(parseDur(o.timeout, OP_TIMEOUT), OP_TIMEOUT);
    if (!o.frame && web) o = { ...o, frame: 'top' };   // web mode: the page IS the top frame
    if (!o.frame) return evWith(deadline, EVAL_IN_PAGE, [expr, '__copse']);
    const f = frameFor(o.frame);
    const set = f === page.mainFrame() ? await topSet(deadline) : null;
    let r = await boundedPage(f.evaluate(EVAL_IN_PAGE, [expr, '__copseTop', set && set.key]), deadline);
    if (r && r.staleTop) {   // the page refused to run it: its helpers aren't there (yet) → install, then run it for real
      await installTopSet(set);
      r = await boundedPage(f.evaluate(EVAL_IN_PAGE, [expr, '__copseTop']), deadline);
    }
    if (r === TIMED_OUT) throw err(`copse2: eval in frame ${JSON.stringify(o.frame)} didn't return within ${Math.round(deadline / 1000)}s`, { code: 'op-timeout' });
    return r;
  };

  // ---- helpers for the real-input methods ------------------------------------------------------------
  // where a target lands, in top-page CSS px
  const pointFor = async (t = {}) => {
    if (Array.isArray(t.at) && t.at.length === 2) return { x: Number(t.at[0]), y: Number(t.at[1]), via: 'at' };
    if (t.css) {
      const f = frameFor(t.frame || 'top');
      const h = await f.$(t.css);
      if (!h) throw err(`copse2: no element matches ${JSON.stringify(t.css)} in frame ${JSON.stringify(t.frame || 'top')}`, { code: 'not-found' });
      let box = null; try { box = await h.boundingBox(); } finally { try { await h.dispose(); } catch { /* */ } }
      if (!box || !(box.width > 0 && box.height > 0)) throw err(`copse2: ${JSON.stringify(t.css)} is not visible (no box) — a real click needs it on screen`, { code: 'not-visible' });
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, via: 'css' };
    }
    if (t.node) {
      const m = await ev((s) => (window.__copse.visualManifest ? window.__copse.visualManifest(s) : null), t.node);
      if (!m || !m.rect) throw err(`copse2: can't place node ${JSON.stringify(t.node)} on screen (${(m && m.reason) || 'no manifest'})`, { code: 'not-visible' });
      const off = await ccFrameOffset();
      if (!off) throw err('copse2: the game frame\'s offset in the page is unknown (a cross-origin iframe puppeteer cannot place) — use at:[x,y] or css instead', { code: 'iframe-offset-unknown' });
      return { x: m.rect.x + m.rect.w / 2 + off.x, y: m.rect.y + m.rect.h / 2 + off.y, via: 'node' };
    }
    throw err('copse2: input_click needs a target: at:[x,y], css (+frame), or node', { code: 'bad-arg' });
  };
  // console errors / throws CAUSED by an input land on its result. The handler runs after the CDP input
  // resolves — often a frame later, sometimes in a cross-origin iframe whose console arrives on another
  // session — so the window stays open a moment AFTER the input (it used to close first and catch nothing).
  const INPUT_SETTLE_MS = 400;
  const withErrors = async (fn) => {
    const logWin = []; logWindows.add(logWin);
    let r;
    try { r = await fn(); await sleep(INPUT_SETTLE_MS); } finally { logWindows.delete(logWin); }
    const errs = logWin.filter((l) => l.level === 'error' || l.level === 'pageerror');
    if (errs.length && r && typeof r === 'object') r.errors = errs.map((l) => ({ level: l.level, text: l.text, ...(l.stack ? { stack: l.stack } : {}) }));
    return r;
  };
  // one CDP session of our own for Emulation (its overrides live and die with it)
  let emu = null;
  const emuSession = async () => { if (!emu) emu = await page.createCDPSession(); return emu; };
  let touchOn = false;
  const touchReady = async () => { if (touchOn) return; try { await (await emuSession()).send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }); } catch { /* */ } touchOn = true; };

  // A real input only means something on a tab that's in front: a hidden tab's game loop is frozen, so the
  // events arrive and nothing happens (measured: frames stuck, the click queued until the tab came back).
  // A player can only click a visible tab anyway — so wake it first and say so.
  const ensureAwake = async () => {
    let hidden = false; try { hidden = await ev(() => document.hidden); } catch { hidden = false; }
    if (hidden) { try { await cp.wake(); } catch { /* reported by the result below */ } }
    if (cameFront) await sleepUntil(settledAt);   // also after a connect that woke the tab a moment ago; long past → no wait
    return hidden;
  };
  // Keep the point inside the top page's viewport: scroll the page to bring an off-screen css/node target
  // into view (a real click outside the viewport hits nothing); an explicit `at` off-screen is an error.
  const inView = async (target, pt) => {
    const vp = await boundedPage(page.mainFrame().evaluate(() => ({ w: innerWidth, h: innerHeight }))).catch(() => null);
    if (!vp || vp === TIMED_OUT) return pt;
    const inside = (p) => p.x >= 0 && p.y >= 0 && p.x < vp.w && p.y < vp.h;
    if (inside(pt)) return pt;
    if (pt.via !== 'at') {
      await boundedPage(page.mainFrame().evaluate(([dx, dy]) => window.scrollBy(dx, dy), [pt.x - vp.w / 2, pt.y - vp.h / 2])).catch(() => null);
      await sleep(100);
      const again = await pointFor(target);
      if (inside(again)) return { ...again, scrolled: true };
    }
    throw err(`copse2: the target is outside the page viewport (${Math.round(pt.x)},${Math.round(pt.y)} vs ${vp.w}x${vp.h}) — a real input there hits nothing`, { code: 'offscreen' });
  };
  const realInput = async (pointer, target = {}, o = {}) => {
    const woke = await ensureAwake();
    const pt = await inView(target, await pointFor(target));
    const hit = await boundedPage(page.mainFrame().evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const id = el.id ? '#' + el.id : ''; const cls = el.classList && el.classList.length ? '.' + Array.from(el.classList).slice(0, 2).join('.') : '';
      return el.tagName.toLowerCase() + id + cls + (el.tagName === 'IFRAME' ? `[src=${String(el.src).slice(0, 60)}]` : '');
    }, [pt.x, pt.y]).catch(() => null));
    const hold = Math.max(0, Number(o.holdMs) || 0);
    return withErrors(async () => {
      if (pointer === 'touch') {
        await touchReady();
        await page.touchscreen.touchStart(pt.x, pt.y);
        if (hold) await sleep(hold);
        await page.touchscreen.touchEnd();
      } else {
        const btn = o.button || 'left';
        await page.mouse.move(pt.x, pt.y);
        await page.mouse.down({ button: btn, clickCount: o.clickCount || 1 });
        if (hold) await sleep(hold);
        await page.mouse.up({ button: btn, clickCount: o.clickCount || 1 });
      }
      return { ok: true, x: Math.round(pt.x), y: Math.round(pt.y), via: pt.via, pointer: pointer === 'touch' ? 'touch' : 'mouse', hit: hit && hit !== TIMED_OUT ? hit : null, ...(woke ? { woke: true } : {}), ...(pt.scrolled ? { scrolled: true } : {}) };
    });
  };

  /** @type {any} */
  const cp = {
    // CDP reload: reload the attached tab (re-fetches the preview → picks up the editor's CURRENT
    // scene) and re-inject copse2. Use after opening a different scene in Cocos Creator, or to recover a
    // wedged / empty / half-loaded preview (the case where attach found getScene()===null). Re-finds the
    // cc frame post-navigation and re-installs __copse. Returns a readiness summary.
    reload: async (o = {}) => {
      if (o.preboot) await registerPreboot(prebootSources([{ kind: 'session', preboot: coercePreboot(o.preboot) }]));
      await page.reload({ waitUntil: o.waitUntil || 'load' });
      // Go through reboot(), not a boot of our own. This navigation DETACHES the cc frame, so any op in
      // flight (a watch, a concurrent tool call) trips isDetached and calls reboot() at the same moment —
      // and a second, un-deduped bootInPage would race it for the shared frame/bootPhase/bootFailed, with
      // the last writer winning (a failed boot silently cleared by the other's success, or vice versa).
      // It also earns reload the reinjects++ and the hook-loss warning: reload wipes __copse just as surely
      // as an accidental navigation does, and warning on only the accidental path is the worse half to pick.
      // reboot()'s budget (rebootTries) applies once its boot STARTS — but runBoot's freshness rule can
      // QUEUE this reboot behind a still-running initial cold boot (attach → stalled → the caller reloads,
      // exactly what the stalled note suggests), so the wait here is potentially cold-budget + reboot, not
      // 15s. Cap the CALL like any other op: on timeout the boot keeps running in the background and the
      // next call joins it — reload just stops pretending to be synchronous with it.
      let timer;
      const capped = new Promise((_, rej) => { timer = setTimeout(() => rej(err(`copse2: reload's re-boot didn't finish within ${Math.round(OP_TIMEOUT / 1000)}s — it is still running in the background; call eval("help()") in a moment, or reconnect if this repeats.`, { recoverable: true, code: 'reconnecting' })), OP_TIMEOUT); });
      try { await Promise.race([reboot(lastNavAt), capped]); } finally { clearTimeout(timer); }   // we navigated on purpose — a boot that predates it saw the document we just replaced
      if (web) return { ok: true, reloaded: true, url: page.url(), mode: 'web' };   // no scene to wait for, no enter, no tree to count
      // reboot() already waited for a live engine root, but a slow (headless CI) renderer can still be
      // MID scene-swap when we read — poll so the summary snapshot below (and the caller's very next
      // step, e.g. runScripts) don't hit a null getScene() / an empty Pixi stage.
      for (let t0 = Date.now(); Date.now() - t0 < 8000;) {
        // A raw evaluate, deliberately: ev() would re-enter readyGate/reboot recovery, and this is a
        // best-effort settle check on a frame reboot() just handed us. A transient mid-swap throw means
        // "not settled yet", not "reload failed" — so it degrades to false rather than out of reload().
        if (await frame.evaluate((pixi) => { try { const r = pixi ? window.__copse.app.stage : window.cc.director.getScene(); return !!(r && (r.children || []).length); } catch { return false; } }, isPixi()).catch(() => false)) break;
        await sleep(nextLook(Date.now() - t0, 200));
      }
      if (opts.enter !== false && o.enter !== false) {
        try { await cp.wake(); } catch { /* best-effort */ }
        try { await cp.enter(); } catch (e) { lastEnter = { status: 'error', error: (e && e.message) || String(e) }; }
      } else lastEnter = { status: 'skipped' };   // never hand back the PREVIOUS page's enter as if it were this one's
      // counted in the page: the summary is two numbers, so neither the lists nor each button's reachability is needed
      const counts = await ev(() => ({ relevantNodes: window.__copse.snapshot({ relevant: true }).length, buttons: window.__copse.interactive({ reachability: false }).length }));
      return { ok: true, reloaded: true, url: page.url(), ...counts, ...(lastEnter ? { enter: lastEnter } : {}) };
    },
    snapshot: (o) => ev((o) => window.__copse.snapshot(o), o ?? {}),
    interactive: () => ev(() => window.__copse.interactive()),
    // Which objects here were written by the GAME, and what is callable on them — minify-proof,
    // because method names survive what mangles class names (docs/ENGINES.md §3). Both engines, but
    // it answers a different question on each: on Pixi it's the ADDRESSING entry point (refs are
    // positional gibberish); on Cocos refs are already readable, so its value is the RELEASE build,
    // where component class names are mangled to `e`/`t` while their methods are not.
    anchors: (o) => ev((o) => window.__copse.anchors(o), o ?? {}),
    press: (ref, o = {}) => mutate(() => ev(([r, oo]) => window.__copse.press(r, oo), [ref, o || {}])),
    call: (sel, ...a) => mutate(() => ev(([s, a]) => window.__copse.call(s, ...a), [sel, a])),
    // Arbitrary expression eval in the cc frame's MAIN WORLD (global scope) — NO pause, unlike the
    // CDP eval_frame (which needs a breakpoint and freezes the renderer). Runs via indirect eval so
    // cc / window / window.__copse / cc.find are all in reach; a returned thenable is awaited; the
    // value is coerced to a JSON-safe form so a non-serialisable return doesn't blow up the bridge.
    // `timeout` ('90s'/ms) raises the op deadline for THIS call — eval is the one op whose duration is
    // user-authored, and the reported 1953s hang was an eval polling loop: it needs the cap most, and is
    // also the only op that can legitimately want more than the default.
    // Any console error / uncaught throw DURING the eval lands on the result as `errors` (same shape press/call
    // carry), so a run_script step that drives the game through eval still trips the errors gate on a crash.
    eval: async (expr, o = {}) => {
      const logWin = []; logWindows.add(logWin);
      let r;
      try { r = await evalRaw(expr, o); } finally { logWindows.delete(logWin); }
      const errs = logWin.filter((l) => l.level === 'error' || l.level === 'pageerror');
      if (errs.length && r && typeof r === 'object') r.errors = errs.map((l) => ({ level: l.level, text: l.text, ...(l.stack ? { stack: l.stack } : {}) }));
      return r;
    },
    get: (sel) => ev((s) => window.__copse.get(s), sel),
    // Best-effort reachability. Default: cheap touch z-order → { reachable, blockedBy, visible, occludedBy }.
    // {visual:true} ALSO runs the pixel pass and returns the full "usable" verdict (reach ∧ what's on screen)
    // — the old reachable_visual, folded in. `usable` is three-state; pass a `baseline` (from visual_baseline)
    // to confirm the node's OWN art rather than just "something is drawn".
    reachable: async (sel, o = {}) => {
      const r = await ev((s) => window.__copse.reachable(s), sel);
      if (!o || !o.visual) return r;
      const v = await cp.visualCheck(sel, o);
      const usable = r.reachable === false ? false          // a confident block → not usable
        : r.reachable !== true ? 'unknown'                  // 'unsure' → copse2 couldn't tell; never a hard false
          : v.visible === false ? false
            : v.clear === true ? true
              : v.clear === false ? false
                : v.drawn === false ? false
                  : 'unknown';                              // reachable+visible but no baseline to confirm the art
      return { ...r, usable, visual: v };
    },
    probe: () => ev(() => window.__copse.probe()),                     // engine-coupling self-diagnostic (version + per-capability resolution)
    // console + page errors (all frames), server-side filtered (grep/level/tail/since) so a chatty
    // game doesn't blow the caller's token budget; a bare number stays `since`-index for back-compat.
    logs: (arg = 0) => filterLogs(logs, arg),
    // wrap/restore a live component method to verify a fix before rebuilding (SUGGESTIONS #3). hooks =
    // { before?, after?, replace?, trace? } — before/after/replace are JS fn-expr SOURCE strings (compiled
    // in-page). Kept for the harness's `patch` step; not an MCP tool.
    patch: (sel, hooks) => ev(([s, h]) => window.__copse.patch(s, h), [sel, hooks ?? {}]),
    patchClear: (sel) => ev((s) => window.__copse.patch_clear(s || undefined), sel ?? null),
    // The interface card: which profile applies, its helpers (live-checked on this page) and the builtins.
    help: async () => {
      if (web) {   // the top page's card: the DOM builtins (no profile, no game helpers)
        await ensureTop();
        const t = await boundedPage(page.mainFrame().evaluate(() => (window.__copseTop ? window.__copseTop.card() : null)).catch(() => null));
        return { mode: 'web', ...(t && t !== TIMED_OUT ? t : {}) };
      }
      const c = await ev(() => window.__copse.help());
      if (prebootNames.length) {
        // where each preboot ran: read the game frame and the top frame (a preboot may target either)
        const seen = {}; const read = () => window.__copsePreboot || {};
        try { Object.assign(seen, await ev(read)); } catch { /* */ }
        try { const t = await boundedPage(page.mainFrame().evaluate(read)); if (t && t !== TIMED_OUT) for (const k of Object.keys(t)) if (!seen[k]) seen[k] = t[k]; } catch { /* */ }
        c.preboot = prebootNames.map((name) => (seen[name] ? { name, ...seen[name] }
          : { name, ran: false, note: lastNavAt > prebootAt[name] ? 'did not run — its match fit no frame that has loaded since it was registered' : 'registered — runs on the next load (reload() in attach mode: this page was already loaded)' }));
      }
      if (await ensureTop()) {
        const t = await boundedPage(page.mainFrame().evaluate(() => (window.__copseTop ? window.__copseTop.card() : null)).catch(() => null));
        if (t && t !== TIMED_OUT) c.top = t;
      }
      return c;
    },
    // Run the active profile's ENTER recipe until `done` (or timeout): each tick, done → finished; else the
    // first step whose `when` holds runs its `do`. Polled from Node so a reload / lost context mid-enter just
    // means the next tick lands in the new context (ev reboots + re-installs the profiles). If no profile has
    // detected yet, the first phase waits for one (profile.js DEFAULT_DETECT_WAIT / detectWait), then the
    // recipe's own budget starts. Returns {status:'done'|'timeout'|'no-enter'|'no-profile', fired:[step names
    // in order], took} — fired:[] on a game with no intro gate, ['clickToPlay'] on one tapped through. Right after
    // a wake the recipe is only LOOKED at until the tab has settled (settledAt): already done → no wait at all;
    // something left to do → its first step waits for that moment. `took` leaves that wait out.
    enter: async (o = {}) => {
      const getBudget = () => ev(() => (window.__copse.enterBudget ? window.__copse.enterBudget() : null)).catch(() => null);
      let budget = await getBudget();
      if (!budget) { lastEnter = { status: 'no-enter' }; return lastEnter; }
      let t0 = Date.now(); const fired = []; let lastErr = null;
      let phaseStart = t0;
      const limit = () => (budget.pending ? budget.timeout : (o.timeout ?? budget.timeout));
      for (;;) {
        let r = null, next = null; const look = Date.now() < settledAt;
        // the budget rides along with the tick: read separately it could fail after the step had already fired
        try { [r, next] = await ev((look) => { const c = window.__copse, r = c.enterTick({ look }); let b = null; try { b = c.enterBudget ? c.enterBudget() : null; } catch { /* keep the one we have */ } return [r, b]; }, look); } catch (e) { lastErr = (e && e.message) || String(e); }
        if (r && r.noEnter) { lastEnter = { status: 'no-enter' }; break; }
        if (r && r.noProfile) { lastEnter = { status: 'no-profile', kinds: r.kinds, took: Date.now() - t0 }; break; }
        if (r && r.done) { lastEnter = { status: 'done', fired, took: Date.now() - t0 }; break; }
        if (!r && budget.pending) next = await getBudget();   // no answer: was that still detect, or a step of the recipe?
        if (budget.pending && (r ? !r.pending : next && !next.pending)) { budget = next || budget; phaseStart = Date.now(); } // a profile applied → its own budget from now
        if (look && !(r && r.pending)) { const held = Date.now(); await sleepUntil(settledAt); t0 += Date.now() - held; phaseStart = Date.now(); continue; }
        if (r && r.fired && fired[fired.length - 1] !== r.fired) fired.push(r.fired);
        if (r && r.error) lastErr = r.error;
        if (Date.now() - phaseStart >= limit() && !(budget.pending && r && r.pending)) { lastEnter = { status: 'timeout', fired, took: Date.now() - t0, ...(lastErr ? { lastError: lastErr } : {}) }; break; }
        // Waiting for a profile to detect only LOOKS, so it can look often — but only when the page SAID that is all
        // it did. The recipe's own interval is not ours to shorten: it is how long a fired step gets to take effect
        // before `when` is asked again — quicker ticks would tap the same gate twice. A tick that never answered may
        // have fired too, so it waits the interval as well.
        await sleep(r && r.pending ? nextLook(Date.now() - phaseStart, budget.interval) : (o.interval ?? budget.interval));
      }
      await ev((x) => { if (window.__copseProfile) window.__copseProfile.lastEnter = x; }, lastEnter).catch(() => {});
      return lastEnter;
    },
    // Make sure the game loop is actually RUNNING before enter/drive: a background tab's loop is frozen, so
    // nothing advances no matter how long you wait. bringToFront first; if frames still don't advance and we
    // know the browser's CDP URL, /json/activate the target (bringToFront alone sometimes doesn't wake a
    // background tab). Returns {hidden, advancing, activated?} — advancing:false means "drive me and nothing
    // will happen", which the caller should hear now rather than discover as a timeout.
    wake: async () => {
      // [the engine's frame counter, or null when it has none; is the tab hidden]
      const look = () => ev(() => {
        let n = null;
        try { if (window.cc && window.cc.director && window.cc.director.getTotalFrames) n = window.cc.director.getTotalFrames(); else { const t = window.__copse && window.__copse.app && window.__copse.app.ticker; n = t ? (t.lastTime || 0) : null; } } catch { n = null; }
        return [n, document.hidden];
      }).catch(() => [null, null]);
      let hidden = null;
      // Did a frame land inside the window? The window is the whole wait only for a loop that is NOT running; one
      // that is answers at its next frame. No counter → null: waiting can't produce one. `hidden` gets the same
      // window to clear — it can trail bringToFront by several frames, and a stale `true` reads as "still in the
      // background" for a tab that is not.
      const advancing = async () => {
        let a, b, moved = false; [a, hidden] = await look(); b = a;
        settledAt = Date.now() + WAKE_WINDOW;
        for (let left; (hidden || (a != null && !moved)) && (left = settledAt - Date.now()) > 0;) {
          await sleep(Math.min(15, left)); [b, hidden] = await look();
          if (a != null && b != null && b > a) moved = true;
        }
        return moved ? true : a == null || b == null ? null : false;
      };
      cameFront = (await look())[1] === true;
      try { await page.bringToFront(); } catch { /* */ }
      let adv = await advancing(); let activated = false;
      if (adv === false && opts.browserURL) {
        try {
          const ses = await page.target().createCDPSession();
          const { targetInfo } = await ses.send('Target.getTargetInfo');
          await ses.detach().catch(() => {});
          await fetch(`${String(opts.browserURL).replace(/\/$/, '')}/json/activate/${targetInfo.targetId}`);
          activated = true; await sleep(600); adv = await advancing();
        } catch { /* best-effort */ }
      }
      lastWake = { hidden, advancing: adv, ...(activated ? { activated: true } : {}) };
      return lastWake;
    },
    // on-demand screenshot (SUGGESTIONS #8): pair a logic state with what's on screen. `selector` clips to a
    // node's screen rect via the SAME `visualManifest` projection visual_check signs through (one projection,
    // viewport CSS px, resolution-policy correct) — best-effort, falls back to full frame; `path` writes a PNG.
    screenshot: async (o = {}) => {
      let clip = null;
      if (o.node && !o.selector) o = { ...o, selector: o.node };   // `node` is the name now (a copse2 path); `selector` kept as the old alias
      if (o.selector) {
        try {
          const m = await ev((s) => (window.__copse.visualManifest ? window.__copse.visualManifest(s) : null), o.selector);
          const r = m && m.rect;
          if (r) {
            // the manifest rect is iframe-LOCAL; page.screenshot clips in TOP-page coords — add the cc frame's
            // offset (visualSig does the same). If the offset is unknown (OOPIF), fall back to full frame rather
            // than clip the wrong region.
            const foff = await ccFrameOffset();
            if (foff) clip = { x: r.x + foff.x, y: r.y + foff.y, width: r.w, height: r.h };
          }
        } catch { clip = null; }
      }
      if (clip && !(clip.width > 0 && clip.height > 0 && clip.x >= 0 && clip.y >= 0)) clip = null;
      const b64 = await boundedPage(page.screenshot({ encoding: 'base64', ...(clip ? { clip } : {}) }));
      if (b64 === TIMED_OUT) throw err(`copse2: screenshot didn't return within ${Math.round(OP_TIMEOUT / 1000)}s — the renderer is almost certainly halted (a breakpoint). Resume the tab, then retry.`, { code: 'op-timeout' });
      if (o.path) { writeFileSync(o.path, Buffer.from(b64, 'base64')); return { ok: true, path: o.path, clipped: !!clip }; }
      return { base64: b64, mimeType: 'image/png', clipped: !!clip };
    },
    // Node-anchored VISUAL check — the pixel complement to the logic tree. `drawn` catches "tree says
    // active, screen is empty"; with a golden `baseline` signature (from captureBaseline), `matches`/`clear`
    // confirm the node's OWN art is what's visible (closing reachable's opaque-sprite occlusion blind spot).
    // Three-state {drawn,matches,clear,score?,visible,via,reason?}, same grammar as reachable.
    visualCheck: async (ref, o = {}) => {
      const { manifest, sig, reason } = await visualSig(ref, o);
      const v = visualVerdict({ ref: (manifest && manifest.ref) || ref, sig, baseline: o.baseline, rect: manifest && manifest.rect, masked: (manifest && manifest.maskRects) || [], via: manifest && manifest.via, matchThreshold: o.matchThreshold, detailThreshold: o.detailThreshold });
      if (manifest) v.visible = manifest.visible;
      if (reason) v.reason = reason; // the driver's reason (offscreen/degenerate-rect/screenshot-failed) is more specific than verdict's generic 'no-signature'
      return v;
    },
    // Golden per-node baseline on the CURRENT (known-good) screen → { ref: signature[] }. Feed an entry back
    // as visualCheck({baseline}) later to detect a node that stopped rendering / got occluded / changed.
    // Per-node (not full-frame), so it survives animation/RNG — dynamic descendants are masked out.
    captureBaseline: async (o = {}) => {
      const refs = o.refs || (await ev(() => window.__copse.interactive().map((d) => d.ref)));
      const out = {};
      for (const ref of refs) { const { sig } = await visualSig(ref, o); if (sig) out[ref] = Array.from(sig); }
      return out;
    },
    // attach mode drives the user's own browser → disconnect, don't close it.
    // `paused`: attached while the renderer is HALTED (debugger) → inject deferred until resume.
    // `stalled`: init didn't finish in time (install still queued, or no scene up yet) → reads may not work.
    // NOTE (contract change): `paused` USED to mean "inject deferred for ANY reason"; it now means the
    // debugger case ONLY. A consumer that gated on `paused` to wait for the game to be live must now gate on
    // `!paused && !stalled` (a stalled/loading tab reads paused:false), or it will act on a not-yet-ready tree.
    // list all open tabs in the attached/launched browser → {index,url,title,active} (SUGGESTIONS B4).
    // Pre-attach reconnaissance (which of several look-alike tabs to match) and post-attach sanity.
    tabs: () => listTabs(browser),
    // which tab attach chose ({url,title,index,of}; null when launched) — surfaced so a wrong pick shows now.
    attachedTab,
    // 'cocos'|'pixi', or NULL while `auto` is still resolving — attach mode's paused/stalled paths
    // deliberately return from connect() without awaiting `ready`, so a caller can observe this
    // before bootInPage has decided. Reporting null is the honest answer; `await cp.ready` first if
    // you need the resolved value (`engineReady()` does exactly that).
    get engine() { return engineResolved ? engine : null; },
    // Declared capability profile for the resolved engine — so a consumer (arbor) BRANCHES on facts
    // instead of assuming Cocos: a frozen tripwire's refs are only
    // stable on Cocos (docs/ENGINES.md §3, §5). null engine (unresolved / no engine) zeroes everything.
    get capabilities() { return engineCapabilities(engineResolved ? engine : null); },
    get engineResolved() { return engineResolved; },
    /** Await boot, then hand back the settled engine — what to use instead of racing the getter. */
    engineReady: async () => { try { await ready; } catch { /* boot failure is reported elsewhere */ } return engine; },
    get engineDetected() { return engineDetected; }, // false = nothing identified itself (auto fell back to cocos); doctor's key finding
    get installed() { return installed; },   // false = __copse never came up; every read then throws notInstalled()
    get mode() { return web ? 'web' : 'engine'; },   // 'web' = connect({engine:'none'}): a plain page, eval runs in the top frame
    // how many times the session re-injected after a navigation — each one wiped the caller's in-page
    // patch/hold hooks (a warning also lands in cp.logs()), so a hook-dependent flow can check it.
    get reinjects() { return reinjects; },
    get lastEnter() { return lastEnter; },    // the last enter() result ({status, fired, took}) — connect/reload run one
    get preboot() { return prebootNames.slice(); },   // preboot scripts registered on this session (<kind>.<name>, session.<name>)
    get lastWake() { return lastWake; },
    page, get frame() { return frame; }, browser, ready, paused, stalled,
    // ---- REAL browser input (CDP Input — isTrusted, hit-tested by the browser, then by the engine) -------
    // The rule: press() calls a node's handlers, synthTap() (inside eval) is a synthetic touch in the engine,
    // input* goes through the browser like a player's input. Use input when the real path matters: an
    // overlay should block it, a DOM .click() is ignored, a game ignores synthetic events, or the target is
    // the outer page. Coordinates are top-page CSS px (what a screenshot of the page shows).
    //   target: {at:[x,y]} | {css, frame='top'} | {node:'copse2 path'}
    //   inputClick o: {button:'left'|'right'|'middle', clickCount:1, holdMs} — a real mouse click
    //   inputTouch o: {holdMs} — a real touch (touch emulation is switched on for this session first)
    inputClick: (target = {}, o = {}) => realInput('mouse', target, o),
    inputTouch: (target = {}, o = {}) => realInput('touch', target, o),
    // Real keyboard input. Keys go to the focused element, so the game canvas is focused first (best-effort).
    inputKey: async (key, o = {}) => {
      if (!key) throw err('copse2: input_key needs a key (e.g. "Space", "Enter", "ArrowLeft", "a")', { code: 'bad-arg' });
      const woke = await ensureAwake();
      await ev(() => { const c = document.querySelector('canvas'); if (c) { if (!c.hasAttribute('tabindex')) c.setAttribute('tabindex', '0'); c.focus(); } return true; }).catch(() => {});
      const hold = Math.max(0, Number(o.holdMs) || 0);
      return withErrors(async () => {
        await page.keyboard.down(key);
        if (hold) await sleep(hold);
        await page.keyboard.up(key);
        return { ok: true, key, ...(woke ? { woke: true } : {}) };
      });
    },
    // Emulated viewport (Emulation.setDeviceMetricsOverride) on copse2's own CDP session — so it lasts exactly
    // as long as this session: until reset, close(), or the process exits. {reset:true} clears it.
    viewport: async (o = {}) => {
      const ses = await emuSession();
      if (o.reset) await ses.send('Emulation.clearDeviceMetricsOverride');
      else {
        const width = Math.round(Number(o.width)), height = Math.round(Number(o.height));
        if (!(width > 0 && height > 0)) throw err('copse2: viewport needs width and height (or reset:true)', { code: 'bad-arg' });
        await ses.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: Number(o.scale) || 0, mobile: !!o.mobile });
      }
      await sleep(150);
      const now = await boundedPage(page.mainFrame().evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }))).catch(() => null);
      return { ok: true, ...(o.reset ? { reset: true } : {}), ...(now && now !== TIMED_OUT ? now : {}) };
    },
    close: async () => {
      if (emu) { try { await emu.detach(); } catch { /* */ } emu = null; }
      return giveBack();
    },
  };
  // Bring the game to a playable state: wake the loop, then run the profile's enter recipe (ClickToPlay or
  // not — a step that never applies simply never fires). Only when init actually finished; enter:false skips.
  if (opts.enter !== false && installed && !paused && !stalled) {
    try { await cp.wake(); } catch { /* best-effort */ }
    try { await cp.enter(); } catch (e) { lastEnter = { status: 'error', error: (e && e.message) || String(e) }; }
  }
  return cp;
}
