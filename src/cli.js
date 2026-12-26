#!/usr/bin/env node
// @ts-check
// copse2 CLI — the official entry (registered as `copse2`, runs this file directly; no build).
//   copse2 eval <url> <expr>                   # one-shot: connect → enter → eval (eval context in scope) → JSON
//   copse2 help <url>                          # the interface card: which profile applies, its helpers (live-checked), builtins
//   copse2 profiles                            # offline: which profiles load from where, and do their sources compile
//   copse2 scan <url>                          # one-shot: print snapshot/interactive/labels
//   copse2 mcp  [url]                          # JSON-RPC/stdio MCP server (see docs/MCP.md) — a thin layer over the same driver
//   copse2 run  <url> <script.json|dir>        # replay a frozen flow script → exit 0/1 (CI)
// (The AI-driver loop is NOT here — that's arbor's layer, built on copse2's `execute` primitive.)
//
// Heavy/optional bits (puppeteer-core driver, the MCP server) are LAZY-imported per command, so
// `copse2 --help` / `copse2 mcp` don't require puppeteer-core and the common path stays light.
// Needs a built dist/copse.inject.cocos.js (npm run build).
import { mkdirSync, createWriteStream, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';

const [, , cmd, ...rest] = process.argv;
const flag = (f, d) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : d; };
const has = (...fs) => fs.some((f) => rest.includes(f));

// `copse2 --version` / `-V` — straight from package.json.
if (cmd === '--version' || cmd === '-V' || rest.includes('--version')) {
  try { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); }
  catch { console.log('?'); }
  process.exit(0);
}
// value-taking flags — so the positional <url> finder below never grabs a flag's value
// (e.g. `--browser-url http://…` must NOT be read as the game url, or `copse2 mcp` pre-opens it).
const VAL_FLAGS = new Set(['--chrome', '--browser-url', '--fps', '--match', '--profile', '--engine', '-o', '--output', '--junit', '--frame', '--timeout', '--preboot', '--at', '--css', '--node', '--hold-ms', '--button', '--viewport']);
const url = rest.find((a, i) => /^https?:\/\//.test(a) && !VAL_FLAGS.has(rest[i - 1])); // declared AFTER VAL_FLAGS (no TDZ)
const J = (x) => JSON.stringify(x, null, 2);
// --viewport WxH: emulated for as long as THIS command runs (Emulation lives on the CDP session it was set on)
const parseWxH = (v) => { const m = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(String(v || '')); return m ? { width: +m[1], height: +m[2] } : null; };
const VIEWPORT = flag('--viewport') ? parseWxH(flag('--viewport')) : null;
if (flag('--viewport') && !VIEWPORT) { console.error(`--viewport expects WxH, e.g. 1600x900 (got ${JSON.stringify(flag('--viewport'))})`); process.exit(1); }

const connectOpts = {
  executablePath: flag('--chrome'),
  browserURL: flag('--browser-url'),
  headless: has('--headed', '--show') ? false : undefined, // --headed → a visible window (real GPU, cooler)
  fpsCap: flag('--fps') ? Number(flag('--fps')) : undefined, // raise from the default 10 to watch smoothly
  attach: has('--attach') || undefined,                     // drive an already-open tab (no navigation)
  match: flag('--match'),                                   // pick that tab by URL substring
  profiles: flag('--profile') ? flag('--profile').split(',') : undefined, // extra profile file(s), tried before copse.profiles.mjs
  enter: has('--no-enter') ? false : undefined,             // skip the profile's enter recipe
  preboot: flag('--preboot'),                               // a before-boot script for this run only (.js path or inline source)
  engine: flag('--engine'),                                 // 'cocos' (default) | 'pixi' | 'none' (a plain web page) — see docs/ENGINES.md
};

// A signal must not leave a Chrome, or a tab in the user's own Chrome, also while still connecting. (`mcp` and `hold` do it their way.)
let undo = async () => {};
if (cmd !== 'mcp' && cmd !== 'hold') for (const [sig, n] of /** @type {const} */ ([['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]])) process.once(sig, async () => {
  setTimeout(() => process.exit(128 + n), 3000);   // a Chrome that does not answer must not hold the exit
  try { await undo(); } catch { /* going away */ }
  process.exit(128 + n);
});
/** connect, then --reload and --viewport. Whatever fails on the way, the browser is given back. */
async function openGame(target, opts) {
  const { connect } = await import('./drivers/puppeteer.js');   // lazy: puppeteer-core only when actually driving
  const cp = await connect(target, { ...opts, onOpen: (giveBack) => { undo = giveBack; } });
  try {
    if (has('--reload')) await cp.reload();   // attach mode: lets --preboot (registered at connect) take effect
    if (VIEWPORT) await cp.viewport(VIEWPORT);
  } catch (e) { await cp.close().catch(() => {}); throw e; }
  return cp;
}

const USAGE = `copse2 — drive & assert a running Cocos/Pixi game

  copse2 eval <url> <expr> [--frame top] [--timeout 90s]   connect → enter → evaluate <expr> in the game frame (or the outer
                              page with --frame top) → JSON {ok, value|error}
                              (the eval context is in scope: find/walk/synthTap/sleep/until/hook/unhookAll/help
                              + the active profile's helpers; top-level await works)
  copse2 help <url>            the interface card for this game: active profile, its helpers (each
                              live-checked ✓/✗), builtins, and how the enter recipe went
  copse2 profiles              offline: list the profiles that would load (and from where) and check
                              that every source string compiles
  copse2 input click <url> (--at X,Y | --css SEL [--frame top] | --node PATH) [--hold-ms N] [--button right]
  copse2 input touch <url> (--at X,Y | --css SEL [--frame top] | --node PATH) [--hold-ms N]
  copse2 input key   <url> <Key> [--hold-ms N]
                              REAL browser input (isTrusted, hit-tested — lands on whatever is on top).
                              press() calls handlers, synthTap() (in eval) is a synthetic in-engine touch,
                              input goes through the browser like a player
  copse2 screenshot <url> -o <file.png> [--node PATH]   the page as a PNG (clipped to a node with --node)
  copse2 hold <url> --viewport WxH   keep the session (and its viewport) until Ctrl-C, then restore
  copse2 scan <url>            snapshot/interactive/labels of the current scene
  copse2 doctor <url>          health check: WebGL/scene/console + engine coupling (exit 0 booted / 1 not)
  copse2 run  <url> <script.json>             replay a script (docs/SCRIPTS.md) → result JSON; exit 0/1 (CI)
  copse2 run  <url> <dir> [--junit <file>]    every *.json in <dir> as a suite (reset between, unless
                              --no-reset) → JUnit + exit 0/1
  copse2 mcp  [url]            JSON-RPC/stdio MCP server — the same driver behind connect/eval/… tools
                              (omit url to let the client's 'connect' tool choose — see docs/MCP.md)

  common:  --version|-V   print the copse2 version
           -o|--output <folder>   (scan) append its output to <folder>/scan.log
           --headed|--show   a visible browser window (default headless); --fps N raise the fps cap to watch
           --chrome <path>   the Chrome binary to launch
           --browser-url <url>   attach to your own Chrome (run it with --remote-debugging-port) and drive that
           --attach [--match <substr>]   drive an ALREADY-OPEN tab in that Chrome without navigating
                         (for your game behind a login/staging gate you opened yourself) — needs --browser-url;
                         omit --match (and <url>) to drive the ACTIVE tab (the one you're looking at)
           --engine <cocos|pixi|auto|none>    engine layer (default cocos). pixi = PixiJS 8; injected
                                         pre-boot, so it must be set at connect time. See docs/ENGINES.md
                                         none = a plain web page: no inject, eval runs in the top page
           --profile <file>[,<file>]     extra profile file(s), tried before the auto-loaded copse.profiles.mjs
                                         (docs/PROFILES.md)
           --viewport WxH emulate this viewport for as long as the command runs (e.g. 1600x900)
           --no-enter     don't run the profile's enter recipe after connecting
           --preboot <file.js|src>   run this before the game boots, for this run only (attach mode needs --reload)
           --reload       reload the tab right after connecting (attach mode: lets --preboot take effect)

Setup:  in the copse2 clone: npm install (dev deps incl. puppeteer-core) + npm run build (dist/copse.inject.{cocos,cocos.probe,pixi}.js)`;

if (!cmd || cmd === '-h' || cmd === '--help') { console.log(USAGE); process.exit(cmd ? 0 : 1); }

// MCP first: its stdout IS the JSON-RPC channel, so emit NOTHING else to stdout.
// It runs until stdin EOF, then exits from inside startMcpServer.
if (cmd === 'mcp') {
  const { startMcpServer } = await import('./mcp/server.js');
  await startMcpServer({ url, connectOpts });
} else if (cmd === 'scan') {
  const target = url || connectOpts.match;                  // attach mode can use --match instead of a <url>
  if (!target && !connectOpts.attach) { console.error(`${cmd}: a <url> (or --attach [--match <substr>]) is required\n\n${USAGE}`); process.exit(1); } // bare --attach → active tab
  const outDir = flag('-o') || flag('--output');
  let sink = null;
  if (outDir) { mkdirSync(outDir, { recursive: true }); sink = createWriteStream(join(outDir, `${cmd}.log`), { flags: 'a' }); }
  const out = (s = '') => { process.stdout.write(s + '\n'); if (sink) sink.write(s + '\n'); };
  out('\n' + '='.repeat(72));
  out(`# copse2 ${cmd} @ ${new Date().toISOString()}`);
  out(`# ${connectOpts.attach ? 'attach' : 'url'}: ${target || '(active tab)'}`);

  if (cmd === 'scan') {
    const cp = await openGame(target, { ...connectOpts, enter: connectOpts.enter ?? false });   // read-only: don't run the enter recipe unless asked
    try {
      const snap = await cp.snapshot();
      const inter = await cp.interactive();
      const labels = snap.filter((d) => d.label != null).map((d) => ({ ref: d.ref, label: d.label }));
      out('='.repeat(72));
      out(`nodes: ${snap.length} | buttons: ${inter.length} | labels: ${labels.length}`);
      out('\ninteractive:\n' + J(inter));
      out('\nlabels:\n' + J(labels));
    } finally { await cp.close(); }
  }
  if (sink) sink.end();
} else if (cmd === 'eval' || cmd === 'help') {
  // one-shot: connect (→ wake → enter) → run ONE eval / print the card → close. The CLI face of the eval
  // tool, for a quick shell-level read or poke without opening MCP. Prints raw JSON (pipe to jq).
  const target = url || connectOpts.match;
  if (!target && !connectOpts.attach) { console.error(`${cmd}: a <url> (or --attach [--match <substr>]) is required\n\n${USAGE}`); process.exit(1); } // bare --attach → active tab
  const positionals = rest.filter((a, i) => !/^-/.test(a) && !VAL_FLAGS.has(rest[i - 1]) && a !== url);
  const expr = positionals.join(' ');
  if (cmd === 'eval' && !expr) { console.error(`eval: an expression is required, e.g. copse2 eval ${target || '<url>'} "help()"\n\n${USAGE}`); process.exit(1); }
  const cp = await openGame(target, connectOpts);
  try {
    if (cmd === 'help') {
      console.log(J({ interface: await cp.help(), enter: cp.lastEnter, wake: cp.lastWake }));
    } else {
      const r = await cp.eval(expr, { ...(flag('--timeout') ? { timeout: flag('--timeout') } : {}), ...(flag('--frame') ? { frame: flag('--frame') } : {}) });
      console.log(J(r));
      process.exitCode = (r && r.ok === false) ? 1 : 0; // ok:false → non-zero so scripts can branch
    }
  } finally { await cp.close(); }
} else if (cmd === 'profiles') {
  // Offline: which profiles would load, and does every source string compile? No browser — this catches a
  // syntax slip before you go and connect to a game that may take a minute to boot.
  const { resolveProfiles } = await import('./drivers/puppeteer.js');
  const { checkProfileSources } = await import('./core/profile.js');
  let list;
  try { list = await resolveProfiles(connectOpts); }
  catch (e) { console.error(`✗ ${(e && e.message) || e}`); process.exit(1); }
  if (!list.length) { console.log('no profiles found (looked for --profile, ./copse.profiles.mjs, <copse2>/copse.profiles.mjs) — see copse.profiles.example.mjs'); process.exit(0); }
  const rows = list.map((p) => ({ kind: p.kind || '(unnamed)', helpers: Object.keys(p.helpers || {}), enterSteps: ((p.enter && p.enter.steps) || []).map((st) => st.name), errors: checkProfileSources(p) }));
  console.log(J(rows));
  process.exitCode = rows.some((r) => r.errors.length) ? 1 : 0;
} else if (cmd === 'input' || cmd === 'screenshot' || cmd === 'hold') {
  const target = url || connectOpts.match;
  if (!target && !connectOpts.attach) { console.error(`${cmd}: a <url> (or --attach [--match <substr>]) is required\n\n${USAGE}`); process.exit(1); }
  const positionals = rest.filter((a, i) => !/^-/.test(a) && !VAL_FLAGS.has(rest[i - 1]) && a !== url);
  const sub = cmd === 'input' ? positionals[0] : null;
  if (cmd === 'input' && !['click', 'touch', 'key'].includes(sub)) { console.error(`input: expected click | touch | key\n\n${USAGE}`); process.exit(1); }
  if (cmd === 'input' && sub === 'key' && !positionals[1]) { console.error('input key: which key? e.g. copse2 input key <url> Space'); process.exit(1); }
  const tgt = {};
  if (flag('--at')) { const m = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(flag('--at')); if (!m) { console.error('--at expects X,Y (top-page CSS px), e.g. 740,50'); process.exit(1); } tgt.at = [+m[1], +m[2]]; }
  if (flag('--css')) { tgt.css = flag('--css'); if (flag('--frame')) tgt.frame = flag('--frame'); }
  if (flag('--node')) tgt.node = flag('--node');
  if (cmd === 'input' && sub !== 'key' && !tgt.at && !tgt.css && !tgt.node) { console.error(`input ${sub}: needs a target: --at X,Y | --css SEL [--frame top] | --node PATH`); process.exit(1); }
  if (cmd === 'screenshot' && !(flag('-o') || flag('--output'))) { console.error('screenshot: -o <file.png> is required'); process.exit(1); }
  if (cmd === 'hold' && !VIEWPORT) { console.error('hold: nothing to hold — give --viewport WxH (it lasts until Ctrl-C)'); process.exit(1); }
  const cp = await openGame(target, connectOpts);
  try {
    if (cmd === 'hold') {
      console.log(J({ holding: VIEWPORT, note: 'viewport is emulated until Ctrl-C' }));
      await new Promise((res) => { for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, res); });
      try { await cp.viewport({ reset: true }); } catch { /* */ }
      console.log('released');
    } else {
      const holdMs = flag('--hold-ms') ? Number(flag('--hold-ms')) : undefined;
      const r = cmd === 'screenshot' ? await cp.screenshot({ path: flag('-o') || flag('--output'), ...(tgt.node ? { node: tgt.node } : {}) })
        : sub === 'click' ? await cp.inputClick(tgt, { ...(holdMs ? { holdMs } : {}), ...(flag('--button') ? { button: flag('--button') } : {}) })
          : sub === 'touch' ? await cp.inputTouch(tgt, holdMs ? { holdMs } : {})
            : await cp.inputKey(positionals[1], holdMs ? { holdMs } : {});
      console.log(J(r));
      process.exitCode = r && r.ok === false ? 1 : 0;
    }
  } finally { await cp.close(); }
} else if (cmd === 'doctor') {
  // Health check — the "why won't it even run" verb (folds in the old `probe` + the boot diagnostic).
  // connect → environment/boot (WebGL renderer, scene populated, game console errors) + copse2's
  // engine-coupling → ONE report; exit 0 if the game booted, 1 if not. Run it first when a build
  // won't drive in headless CI (e.g. no software Vulkan device → NULL WebGL → empty scene).
  const target = url || connectOpts.match;
  if (!target && !connectOpts.attach) { console.error(`doctor: a <url> (or --attach [--match <substr>]) is required\n\n${USAGE}`); process.exit(1); } // bare --attach → active tab
  // doctor auto-detects the engine unless told: you run it precisely when you DON'T know what's
  // wrong, so demanding --engine first would defeat the point. Pays a pre-injected Pixi bundle for
  // the privilege — irrelevant for a one-shot diagnostic (see connect's `auto`).
  // enter:false — a diagnostic must not act on the game (no ClickToPlay tap) or wait out an enter recipe first
  const doctorOpts = { ...connectOpts, enter: false, engine: connectOpts.engine || 'auto' };
  const cp = await openGame(target, doctorOpts);
  const val = (r) => (r && typeof r === 'object' && 'value' in r) ? r.value : r;
  try {
    const webgl = val(await cp.eval("(()=>{try{const c=document.createElement('canvas');const g=c.getContext('webgl2')||c.getContext('webgl');const e=g&&g.getExtension('WEBGL_debug_renderer_info');return g?((g instanceof WebGL2RenderingContext?'webgl2 ':'webgl1 ')+(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):'ctx-ok')):'NULL-CONTEXT'}catch(e){return 'ERR:'+e.message}})()").catch(() => 'eval-failed'));
    // Probe the PAGE (not just the session) so the report names what is actually running there.
    const onPage = val(await cp.eval("(()=>{try{const cocos=!!(window.cc&&window.cc.director&&window.cc.director.getScene&&window.cc.director.getScene());const app=(window.__copse&&window.__copse.app)||(window.__copsePixi&&window.__copsePixi.app)||(window.__PIXI_DEVTOOLS__&&window.__PIXI_DEVTOOLS__.app)||window.__PIXI_APP__;return{cocos,pixi:!!(app&&app.stage)}}catch(e){return{cocos:false,pixi:false}}})()").catch(() => ({ cocos: false, pixi: false })));
    const pageEngine = onPage && onPage.pixi ? 'pixi' : onPage && onPage.cocos ? 'cocos' : null;
    if (typeof cp.engineReady === 'function') await cp.engineReady();   // never branch on an engine auto hasn't resolved yet
    const scene = val(await cp.eval((cp.engine === 'pixi'
        ? "(()=>{try{const s=window.__copse&&window.__copse.app&&window.__copse.app.stage;return s?{name:(s.label||s.name||'stage'),children:(s.children||[]).length}:'NO-SCENE'}catch(e){return 'ERR:'+e.message}})()"
        : "(()=>{try{const s=window.cc&&window.cc.director&&window.cc.director.getScene&&window.cc.director.getScene();return s?{name:s.name,children:(s.children||[]).length}:'NO-SCENE'}catch(e){return 'ERR:'+e.message}})()")).catch(() => 'eval-failed'));
    const cc = val(await cp.eval((cp.engine === 'pixi'
        ? "(()=>{try{const a=window.__copse&&window.__copse.app;return{hasPixi:!!a,hasStage:!!(a&&a.stage),hasTicker:!!(a&&a.ticker),canvases:document.querySelectorAll('canvas').length}}catch(e){return 'ERR:'+e.message}})()"
        : "(()=>{try{return{hasCc:!!window.cc,hasDirector:!!(window.cc&&window.cc.director),game:!!(window.cc&&window.cc.game),canvases:document.querySelectorAll('canvas').length}}catch(e){return 'ERR:'+e.message}})()")).catch(() => 'eval-failed'));
    const errors = (cp.logs({ level: ['error', 'pageerror'], tail: 20 }) || []).map((l) => l.text);
    const coupling = await cp.probe().catch(() => null);
    const booted = scene && typeof scene === 'object' && scene.children > 0;
    console.log(J({
      ok: booted, webgl,
      engine: pageEngine,
      injected: cp.installed,
      ...(pageEngine ? {} : { engineNote: 'no engine identified itself on this page — copse2 looked for a live cc.director scene and a Pixi Application (init hook / __PIXI_APP__ / devtools globals). A Pixi game is INVISIBLE here unless copse2 was injected pre-boot, because its init hook fires once during Application.init: re-run with --engine pixi to rule that in or out. Otherwise the page may be a release Cocos build whose `cc` was tree-shaken away (docs/INJECT.md), or simply not a canvas game.' }),
      scene, [cp.engine === 'pixi' ? 'pixi' : 'cc']: cc, errors, coupling,
    }));
    process.exitCode = booted ? 0 : 1;
  } finally { await cp.close(); }
} else if (cmd === 'run') {
  // Deterministic replay: connect → runScript(script.json) → result JSON → exit code for CI.
  // The zero-LLM half of the test loop (docs/SCRIPTS.md) — scripts come from a dumped MCP
  // session / an arbor-frozen tripwire / by hand.
  const target = url || connectOpts.match;
  if (!target && !connectOpts.attach) { console.error(`run: a <url> (or --attach [--match <substr>]) is required\n\n${USAGE}`); process.exit(1); } // bare --attach → active tab
  const positionals = rest.filter((a, i) => !/^-/.test(a) && !VAL_FLAGS.has(rest[i - 1]) && a !== url);
  const src = positionals[0];
  if (!src) { console.error(`run: a script JSON (file, inline, or a DIR of *.json) is required, e.g. copse2 run ${target || '<url>'} tests/shop.json\n\n${USAGE}`); process.exit(1); }
  const junitPath = flag('--junit');
  // A directory → run every *.json in it as a SUITE; else a single file / inline JSON.
  let isDir = false; try { isDir = statSync(src).isDirectory(); } catch { /* not a path → inline or missing */ }
  const parse1 = (raw, name) => { try { return JSON.parse(raw); } catch (e) { console.error(`run: couldn't parse ${name} — need JSON ({name?, steps:[…]}): ${e.message}`); process.exit(1); } };
  /** @type {Array<{name:string, script:any}>} */
  const scripts = [];
  if (isDir) {
    const files = readdirSync(src).filter((f) => f.endsWith('.json')).sort();
    if (!files.length) { console.error(`run: no *.json scripts in ${src}`); process.exit(1); }
    for (const f of files) scripts.push({ name: f.replace(/\.json$/, ''), script: parse1(readFileSync(join(src, f), 'utf8'), f) });
  } else {
    let raw = src, name = 'inline'; try { raw = readFileSync(src, 'utf8'); name = src.replace(/.*[/\\]/, '').replace(/\.json$/, ''); } catch { /* inline JSON */ }
    scripts.push({ name, script: parse1(raw, src) });
  }
  const { runScripts } = await import('./script.js');
  const cp = await openGame(target, connectOpts);
  try {
    if (!isDir && !junitPath) {
      // single script, no report → unchanged: print the one result object, exit 0/1.
      const r = (await runScripts(cp, scripts)).suites[0].result;
      console.log(J(r));
      process.exitCode = r.pass ? 0 : 1;
    } else {
      // suite (a dir, or a single file asked to emit JUnit): reset between scripts, aggregate.
      const agg = await runScripts(cp, scripts, { reset: !has('--no-reset') });
      if (junitPath) {
        const { toJUnit } = await import('./junit.js');
        mkdirSync(dirname(junitPath) || '.', { recursive: true });
        writeFileSync(junitPath, toJUnit(agg.suites));
      }
      for (const s of agg.suites) console.log(`${s.result.pass ? 'pass' : 'FAIL'}  ${s.name}  (${(s.result.steps || []).length} steps${s.result.pass ? '' : `${s.result.error ? `, ${s.result.error}` : `, failed at ${s.result.failedAt}`}`})`);
      console.log(`\n${agg.total - agg.failed}/${agg.total} scripts passed${junitPath ? `  ·  ${junitPath}` : ''}`);
      process.exitCode = agg.pass ? 0 : 1;
    }
  } finally { await cp.close(); }
} else {
  console.error(`unknown command: ${cmd}\n\n` + USAGE); process.exit(1);
}
