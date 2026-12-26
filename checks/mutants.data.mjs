// The ways copse2 has been broken, or could be, without anything else noticing. checks/mutants.mjs applies each one to
// a copy and expects the check in `by` to go red. Adding a check? Add the mistake it is for here, first.
//   { name, file, find → replace | append, by: the command that must go red, says?: text the failure must contain,
//     survives?: why nothing catches it yet — a known gap, listed in every report }
// Without `by` the whole suite is asked: that is how a new entry starts, and it must say SURVIVED.
export const LINK = ['node_modules'];   // git-ignored, but the checks need it. No dist/: a test that needs a build builds it
export const ALL = 'npm test --silent';
const T = (...files) => `node --import ./checks/no-chrome.mjs --test --test-force-exit ${files.map((f) => `test/${f}.test.js`).join(' ')}`;
const REACH = { file: 'src/cocos/reachable.js', by: T('scene-index', 'reachable', 'cost') };
const DRIVER = { file: 'src/drivers/puppeteer.js', by: T('driver', 'settle', 'late', 'cost') };
const CORE = { file: 'src/core/index.js', by: T('scene-index', 'core', 'selectors') };
const REC = { file: 'src/cocos/tree-record.js', by: T('scene-index', 'tree-record') };
const RT = { file: 'src/cocos/runtime.js', by: T('scene-index', 'until', 'probe') };
const REF = { file: 'src/core/refpath.js', by: T('scene-index', 'core') };
const PRESS = { file: 'src/pixi/press.js', by: T('pixi-press') };
const PIXI = { by: T('pixi', 'pixi-press') };
const TRACE = { file: 'src/core/bridge.js', by: T('patch-trace') };
const LINT = 'node node_modules/eslint/bin/eslint.js src';
const DEID = 'node checks/deid.mjs';
const SAYS = T('consistency');
const CLI = { file: 'src/cli.js', by: T('cli') };
const SCRIPT = { file: 'src/script.js', by: T('script') };
const INPUT = { file: 'src/drivers/puppeteer.js', by: T('driver-input') };
const PROMISE = { file: 'src/drivers/puppeteer.js', by: T('driver-promises') };
const MCP = { file: 'src/mcp/server.js', by: T('mcp-stdio') };
const TOOL = { file: 'src/mcp/tools.js', by: T('driver-promises') };

export const MUTANTS = [
  // ---- src: answers, waits and cost
  { name: 'ignore priority', ...REACH, find: 'b.prio - a.prio || b.order - a.order', replace: 'b.order - a.order' },
  { name: 'occluder: no related filter', ...REACH, find: 'if (!related(e) && hits(e.ut, centrePoint)', replace: 'if (hits(e.ut, centrePoint)' },
  { name: 'occluder: no below cutoff', ...REACH, find: 'if (byKeyDesc(e, me) >= 0) break;', replace: '' },
  { name: 'occluder visibility ignored', ...REACH, find: 'centrePoint) && shown(e))', replace: 'centrePoint))' },
  { name: 'a getter that throws on an unrelated node', ...REACH, find: 'renderer = occlusion && x.getComponent(UIR);', replace: 'renderer = occlusion && visibleOf(cc, x) && x.getComponent(UIR);' },
  { name: 'inactive counted', ...REACH, find: 'if (x.activeInHierarchy !== false && x.getComponent', replace: 'if (x.getComponent' },
  { name: 'target not forced in order', ...REACH, find: 'if (!asked && byKeyDesc(me, e) <= 0) { asked = true; if (hits(ui, p)) return me; }', replace: '' },
  { name: 'descendant blocks', ...REACH, find: '|| (me.order <= e.order && e.order <= me.end)', replace: '' },
  { name: 'detached target', ...REACH, find: 'const seen = idx.at.get(n);', replace: 'const seen = idx.at.get(n) || {order:1e9,end:1e9};', survives: 'only a node outside the scene gets here' },
  { name: 'never corners (reachable partial)', ...REACH, find: '(centreOnly ? [CENTRE] : [...CORNERS, CENTRE])', replace: '([CENTRE])' },
  { name: 'occlusion at corner', ...REACH, find: 'if (centre) centrePoint = sp;', replace: 'centrePoint = centrePoint || sp;' },
  { name: 'single reachable cached forever', ...REACH, find: 'reachable: (n) => evaluate(n, {}),', replace: 'reachable: ((s) => (n) => evaluate(n, s))({}),' },
  { name: 'perf: cams per button', ...REACH, find: 'scene.cams || (scene.cams = collectCameras(cc, root))', replace: 'collectCameras(cc, root)' },
  { name: 'perf: index per button', ...REACH, find: 'scene.index || (scene.index = indexScene', replace: '(scene.index = indexScene' },
  { name: 'find ignores enabled', ...RT, find: 'if ((wantEnabled && !interactable) || !isReachable(n)) return false;', replace: 'if (!isReachable(n)) return false;' },
  { name: 'find case sensitive', ...RT, find: '(q && ref.toLowerCase().indexOf(q) < 0)', replace: '(q && ref.indexOf(q) < 0)' },
  { name: 'inactive ends sibling list', ...CORE, find: 'if (!active && !includeInactive) continue;', replace: 'if (!active && !includeInactive) return false;' },
  { name: 'alwaysIndex single', ...CORE, find: 'if (kids.length === 1 && !rt.alwaysIndex)', replace: 'if (kids.length === 1)' },
  { name: 'refOf idx', ...REF, find: 'idx < 0 ? same : idx', replace: 'idx', survives: "only a node missing from its parent's child list gets here" },
  { name: 'recorder active', ...REC, find: 'a.active === b.active && ', replace: '' },
  { name: 'recorder opacity', ...REC, find: 'a.opacity === b.opacity && ', replace: '' },
  { name: 'within leak timer', ...DRIVER, find: `finally { clearTimeout(timer); }
};
// How long`, replace: `finally { }
};
// How long` },
  { name: 'within no timeout', ...DRIVER, find: `let timer;
  try { return await Promise.race([p, new Promise((res) => { timer = setTimeout(() => res(dflt), ms); })]); }`, replace: `let timer;
  try { return await p; }` },
  { name: 'poll at cap', ...DRIVER, find: 'Math.min(cap, Math.max(25, elapsed / 10))', replace: 'cap' },
  { name: 'wake window 100', ...DRIVER, find: 'const WAKE_WINDOW = 500;', replace: 'const WAKE_WINDOW = 100;' },
  { name: 'wake null end', ...DRIVER, find: 'a == null || b == null ? null : false', replace: 'false' },
  { name: 'wake hidden stale', ...DRIVER, find: '(hidden || (a != null && !moved))', replace: '(a != null && !moved)' },
  { name: 'enter recipe polled fast', ...DRIVER, find: 'await sleep(r && r.pending ? nextLook', replace: 'await sleep(r ? nextLook' },
  { name: 'enter acts before the tab has settled', ...DRIVER, find: 'const look = Date.now() < settledAt;', replace: 'const look = false;' },
  { name: 'a real input acts before the tab has settled', ...DRIVER, find: 'if (cameFront) await sleepUntil(settledAt);', replace: '' },
  { name: 'eval on a page that reloaded itself', ...DRIVER, find: "if (holderKey === '__copse' && !window.__copse) throw", replace: 'if (false) throw' },
  { name: 'outer page: runs without its builtins after a navigation', ...DRIVER, find: 'if (needTop && !window.__copseTop) return { staleTop: true };', replace: '' },
  { name: 'reload reachability', ...DRIVER, find: 'interactive({ reachability: false })', replace: 'interactive()' },
  { name: 'install wait dropped', ...DRIVER, find: 'if (!up) { await frame.waitForFunction', replace: 'if (false) { await frame.waitForFunction' },
  { name: 'reload settle 8s→100ms', ...DRIVER, find: 'Date.now() - t0 < 8000;', replace: 'Date.now() - t0 < 100;' },
  { name: 'activate settle removed', ...DRIVER, find: 'await sleep(600); adv = await advancing();', replace: 'adv = await advancing();' },

  // ---- src: the Pixi lane (each of these answers ok in a real game, and nothing happens)
  { name: 'pixi press: no pointerType', ...PRESS, find: "pointerType: 'mouse', ", replace: '' },
  { name: 'pixi press: another pointer comes up', ...PRESS, find: "new PE('pointerup', { ...base,", replace: "new PE('pointerup', { ...base, pointerId: 7," },
  { name: 'pixi press: canvas scale ignored', ...PRESS, find: '(rect.width / canvas.width)', replace: '1' },
  { name: 'pixi press: a cover is no reason to refuse', ...PRESS, find: 'if (reachableGate && !force', replace: 'if (false && !force' },
  { name: 'pixi press: force passes for the real thing', ...PRESS, find: "fired ? 'emit-unsafe'", replace: "fired ? ['pointer']" },
  { name: 'pixi: hitTest asked cold', ...PIXI, file: 'src/pixi/reachable.js', find: 'if (!b.rootTarget) {', replace: 'if (false) {' },
  { name: 'pixi: a background without listeners is a button', ...PIXI, file: 'src/pixi/probe.js', find: 'if (n._events && Object.keys(n._events).length) withListeners++;', replace: 'withListeners++;' },
  { name: 'pixi: refs move when a sibling appears', ...PIXI, file: 'src/pixi/runtime.js', find: 'alwaysIndex: true,', replace: 'alwaysIndex: false,' },
  { name: 'pixi: the bundle is not there before the game boots', file: DRIVER.file, by: PRESS.by, find: "try { await page.evaluateOnNewDocument(bundleFor('pixi')); }", replace: 'try { }' },
  // ---- src: patch trace
  { name: 'trace: every patch has its own epoch', ...TRACE, find: 'const t0 = patchEpoch();', replace: 'const t0 = Date.now();' },
  { name: 'trace: stamped when the call returns', ...TRACE, find: 'calls.push({ i: seq,', replace: 'calls.push({ i: patchSeq(),' },
  { name: 'trace: depth never unwinds', ...TRACE, find: 'patchDepth(-1);', replace: '' },
  { name: 'trace: label replaced by raw args', ...TRACE, find: 'lbl !== undefined ? { label', replace: 'false ? { label' },
  { name: 'trace: not in time order', ...TRACE, find: 'calls.sort((a, b) => a.i - b.i);', replace: '' },
  { name: 'patch: clear leaves the wrapper on', ...TRACE, find: 'for (const k of all) restore(k);', replace: 'for (const k of all) PATCHES.delete(k);' },
  // ---- what the lint rules are for
  { name: 'lint: a catch that swallows in silence', file: 'src/harness.js', append: 'export const x = () => { try { x(); } catch { /* */ } };', by: LINT, says: 'own/silent-catch' },
  { name: 'lint: one more silent catch in a file that already has some', file: 'src/core/sampler.js', append: 'export const x = () => { try { x(); } catch {} };', by: LINT, says: 'own/silent-catch' },
  { name: 'lint: Promise.race with a timer nobody clears', file: 'src/harness.js', append: 'export const x = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 5000 /* the budget */))]);', by: LINT, says: 'own/race-clears-timer' },
  { name: 'lint: a wait nobody can explain', file: 'src/script.js', append: 'export const x = () => sleep(600);', by: LINT, says: 'own/wait-has-reason' },
  { name: 'lint: a comment pushed onto its neighbour\'s line', file: 'src/script.js', append: 'export const x = 1;   // about x   // about something else', by: LINT, says: 'own/one-trailing-comment' },
  { name: 'lint: core importing an engine', file: 'src/core/wrap.js', append: "export { camOf } from '../cocos/geom.js';", by: LINT, says: 'no-restricted-imports' },
  { name: 'lint: the public barrel pulling in puppeteer', file: 'src/index.js', append: "export { connect } from './drivers/puppeteer.js';", by: LINT, says: 'no-restricted-imports' },
  { name: 'lint: core reaching for cc directly', file: 'src/core/refpath.js', append: 'export const x = () => cc.director.getScene();', by: LINT, says: 'no-undef' },
  { name: 'lint: a name that does not exist in the driver (not type-checked)', file: 'src/drivers/puppeteer.js', append: 'export const x = () => notInstaled();', by: LINT, says: 'no-undef' },
  { name: 'lint: code left behind by a removal', file: 'src/drivers/puppeteer.js', append: 'const networkRing = [];', by: LINT, says: 'no-unused-vars' },

  // ---- what copse2 says against what it reads
  { name: 'cli: a flag that is declared and never read', file: 'src/cli.js', find: "new Set(['--chrome'", replace: "new Set(['--model', '--chrome'", by: SAYS, says: 'nothing reads its value' },
  { name: 'cli: a flag that works but is in no help text', file: 'src/cli.js', find: "has('--no-reset')", replace: "has('--no-reset', '--keep')", by: SAYS, says: 'does not mention' },
  { name: 'connect: an option missing from the JSDoc', file: 'src/drivers/puppeteer.js', find: 'preboot?:any, ', replace: '', by: SAYS, says: 'missing from the JSDoc' },
  { name: 'mcp: a declared argument nothing reads', file: 'src/mcp/tools.js', find: "if (typeof a.fps === 'number') opts.fpsCap = a.fps;", replace: '', by: SAYS, says: 'connect declares arguments nothing reads' },
  { name: 'eval context: a builtin that is on no card', file: 'src/core/profile.js', find: 'ctx.until = makeUntil(ctx);', replace: 'ctx.until = makeUntil(ctx); ctx.waitFor = ctx.until;', by: SAYS },
  { name: 'docs: telling an agent to call a tool that is gone', file: 'docs/SCRIPTS.md', append: '\n\n\n\nThen use `pm_get` to read it.', by: SAYS, says: 'pm_get' },
  { name: 'docs: a path that does not exist', file: 'docs/PROFILES.md', append: '\n\n\n\nSee `test/profiles.test.js`.', by: SAYS, says: 'test/profiles.test.js' },
  { name: 'docs: a comment pointing at a document that is gone', file: 'src/junit.js', append: '// why: see HISTORY.m' + 'd', by: SAYS, says: 'src/junit.js:' },
  { name: 'docs: a section that is not in that document', file: 'src/junit.js', append: '// why: docs/ENGINES.md §' + '99', by: SAYS, says: '§99' },
  { name: 'docs: a link to nowhere', file: 'README.md', append: '\n[more](docs/NOWHERE' + '.html)', by: SAYS, says: 'NOWHERE.html' },
  { name: 'docs: a driver method that does not exist', file: 'docs/MCP.md', append: '\n\n\n\nCall `cp.network()`.', by: SAYS, says: 'network' },
  { name: 'package: an export renamed under its consumers', file: 'package.json', find: '"./inject-cocos-probe"', replace: '"./inject-probe"', by: SAYS },
  { name: 'package: an export nothing builds', file: 'package.json', find: '"./dist/copse.inject.pixi.js"', replace: '"./dist/copse.inject.pixijs.js"', by: SAYS },

  { name: 'selector: the engine prefix is taken for the class', ...CORE, find: "ns ? ns[0].length : 0", replace: "0" },
  { name: 'selector: sp. is not a namespace', ...CORE, find: "(?:cc|sp|dragonBones)\\.(?=", replace: "(?:cc|dragonBones)\\.(?=" },

  { name: 'get: a path into a member is ok without a value', ...CORE, find: "(rt.dottedMembers ? /\\[/ : /[.[]/).test(member)", replace: "false" },

  // ---- buttons without cc.Button
  { name: 'touch button: a scroll area or mask counts as one', file: 'src/cocos/runtime.js', find: 'return !!K && ci.target instanceof K;', replace: 'return false;', by: T('touchable') },
  { name: 'touch button: following a drag counts as one', file: 'src/cocos/runtime.js', find: "PRESS_EVENTS.has(type) &&", replace: '', by: T('touchable') },
  { name: 'find: the first touch node beats a cc.Button', file: 'src/cocos/runtime.js', find: 'if (rt.touchable(n)) others.push({ n, ref }); return false;', replace: 'if (rt.touchable(n) && isReachable(n)) { hit = { ref, interactable: true }; return true; } return false;', by: T('touchable') },
  { name: 'press: a made-up click on a touch node', file: 'src/core/index.js', find: '!!btn && code.some(', replace: 'code.some(', by: T('touchable') },
  { name: 'find: takes the neighbour of a Button that is not ready', file: 'src/cocos/runtime.js', find: '>= 0 && !!rt.asButton(n))', replace: '>= 0 && false)', by: T('touchable') },
  { name: 'find: a hidden Button holds up what is on screen', file: 'src/cocos/runtime.js', find: '>= 0 && !!rt.asButton(n))', replace: '>= 0 && !!rt.asButton(n), { includeInactive: true })', by: T('touchable') },
  { name: 'install by hand is overwritten', file: 'src/cocos/inject-probe.js', find: 'chosen || tryInstall()', replace: 'tryInstall()', by: T('touchable') },
  { name: 'patch: bookkeeping goes through the patch', ...TRACE, find: 'if (quietly) return orig.apply(this, args);', replace: '' },
  { name: 'patch: an inherited setter keeps the patch', ...TRACE, find: 'const putBack = hadOwn || !Object.prototype.hasOwnProperty.call(tgt, member);', replace: 'const putBack = hadOwn;' },
  { name: 'touch button: the switch of the game is ignored', file: 'src/cocos/runtime.js', find: 'return c.interactable === false;', replace: 'return false;', by: T('touchable') },
  { name: 'getComponent: no registered name', file: 'src/cocos/runtime.js', find: '(!cc[bare] && bare === type &&', replace: '(false &&', by: T('touchable') },
  { name: 'patch: one name for two objects', ...TRACE, find: 'for (let i = 2; !same(name); i++)', replace: 'for (let i = 2; false; i++)' },
  { name: 'patch: stacks under another spelling', ...TRACE, find: 'if (p.target === tgt && p.member === member) restore(k);', replace: ';' },
  { name: 'facts: an unreadable selector is silent', file: 'src/harness.js', find: "['threw', 'bad-selector']", replace: "['threw']", by: T('harness') },

  // ---- the verdict: what CI and an agent act on without looking
  { name: 'cli run: a failing script exits 0', ...CLI, find: 'process.exitCode = r.pass ? 0 : 1;', replace: 'process.exitCode = 0;' },
  { name: 'cli run: a failing suite exits 0', ...CLI, find: 'process.exitCode = agg.pass ? 0 : 1;', replace: 'process.exitCode = 0;' },
  { name: 'cli run: only the first of a directory', ...CLI, find: 'for (const f of files) scripts.push(', replace: 'for (const f of files.slice(0, 1)) scripts.push(' },
  { name: 'cli run: no report', ...CLI, find: 'writeFileSync(junitPath, toJUnit(agg.suites));', replace: 'void writeFileSync;' },
  { name: 'cli run: the browser stays open', ...CLI, find: "agg.pass ? 0 : 1;\n    }\n  } finally { await cp.close(); }", replace: 'agg.pass ? 0 : 1;\n    }\n  } finally { /* */ }' },
  { name: 'cli eval: ok:false exits 0', ...CLI, find: 'process.exitCode = (r && r.ok === false) ? 1 : 0;', replace: 'process.exitCode = 0;' },
  { name: 'cli doctor: no game exits 0', ...CLI, find: 'process.exitCode = booted ? 0 : 1;', replace: 'process.exitCode = 0;' },
  { name: 'cli doctor: taps the gate', ...CLI, find: '...connectOpts, enter: false, engine', replace: '...connectOpts, engine' },
  { name: 'cli scan: taps the gate', ...CLI, find: 'enter: connectOpts.enter ?? false }', replace: 'enter: connectOpts.enter ?? true }' },
  { name: 'cli profiles: an error exits 0', ...CLI, find: 'process.exitCode = rows.some((r) => r.errors.length) ? 1 : 0;', replace: 'process.exitCode = 0;' },
  { name: 'cli: --no-enter ignored', ...CLI, find: "enter: has('--no-enter') ? false : undefined,", replace: "enter: has('--no-enter') ? undefined : undefined," },
  { name: 'cli: eval --timeout ignored', ...CLI, find: "...(flag('--timeout') ? { timeout: flag('--timeout') } : {}), ", replace: "...(flag('--timeout') ? {} : {}), " },
  { name: 'cli: run --viewport ignored', ...CLI, find: '    if (VIEWPORT) await cp.viewport(VIEWPORT);\n', replace: '' },
  { name: 'cli: --button ignored', ...CLI, find: "...(flag('--button') ? { button: flag('--button') } : {})", replace: "...(flag('--button') ? {} : {})" },
  { name: 'script: runs on a game nobody entered', ...SCRIPT, find: "!['timeout', 'error'].includes(e.status)", replace: 'true' },
  { name: 'script: an error during a sleep is nobody\'s', ...SCRIPT, find: 'const errors = [...own, ...late];', replace: 'const errors = own;' },
  { name: 'script: boot errors count for the first step', ...SCRIPT, find: '  await news();   // what', replace: '  // what' },
  { name: 'script: a failed reload ends the suite', ...SCRIPT, find: "catch (e) { stop = refused(script, 'reload-failed', e instanceof Error ? e.message : String(e)); }", replace: 'catch (e) { throw e; }' },
  { name: 'profile: a broken recipe is no recipe', file: 'src/core/profile.js', by: T('profile', 'driver-promises'), find: 'if (st.enterBad) return { badEnter: st.enterBad };', replace: 'if (st.enterBad) return { noEnter: true };' },
  { name: 'driver: a broken recipe is waited out', ...PROMISE, find: "if (r && r.badEnter) { lastEnter = { status: 'error', error: r.badEnter }; break; }", replace: "if (r && r.badEnter) { lastEnter = { status: 'no-enter' }; break; }" },

  // ---- what a caller can't see is wrong: another tab, another place, an op that ran twice
  { name: 'driver: uncaught throws are not collected', ...PROMISE, find: "page.on('pageerror', (e) =>", replace: "page.on('pageerror-', (e) =>" },
  { name: 'driver: a rejected await is ok', ...PROMISE, find: 'r.then(wrap, (e) => ({ ok: false,', replace: 'r.then(wrap, (e) => ({ ok: true,' },
  { name: 'driver: a call given up on is sent later', ...PROMISE, find: 'if (abandoned) throw lateAbort();\n        try {', replace: 'try {' },
  { name: 'driver: a lost after-state fails the press', ...PROMISE, find: "if (r && typeof r === 'object') r.observation = {", replace: "throw e; if (r && typeof r === 'object') r.observation = {" },
  { name: 'driver: two tabs match, the first is taken', ...PROMISE, find: 'if (cand.length > 1 && opts.pick == null) {', replace: 'if (false) {' },
  { name: 'driver: pick ignored', ...PROMISE, find: 'const chosen = cand[opts.pick || 0];', replace: 'const chosen = cand[0];' },
  { name: 'driver: a click off the page is ok', ...INPUT, find: '    throw err(`copse2: the target is outside', replace: '    return pt; throw err(`copse2: the target is outside' },
  { name: 'driver: the offset of the iframe is left out', ...INPUT, find: 'm.rect.x + m.rect.w / 2 + off.x', replace: 'm.rect.x + m.rect.w / 2' },
  { name: 'driver: viewport reset does nothing', ...INPUT, find: "if (o.reset) await ses.send('Emulation.clearDeviceMetricsOverride');", replace: "if (o.reset) await ses.send('Emulation.noop');" },

  { name: 'script: runs without a game', ...SCRIPT, find: "if (driver.installed === false && driver.mode !== 'web')", replace: 'if (false)' },

  // ---- found by an agent that broke copse2 without reading this list
  { name: 'press: a tap on top of the click', file: 'src/core/index.js', by: T('geom'), find: 'if (fired === 0 && !droveClick && typeof', replace: 'if (fired === 0 && typeof' },
  { name: 'script: the last step decides', ...SCRIPT, find: '    if (!rec.ok) {\n      out.pass = false;', replace: '    out.pass = rec.ok;\n    if (!rec.ok) {' },
  { name: 'script: "" passes for 0', ...SCRIPT, find: 'return expected === actual ?', replace: 'return expected == actual ?' },
  { name: 'script: the filter of the script beats the one of the step', ...SCRIPT, find: 'step.ignoreErrors ?? (script && script.ignoreErrors)', replace: 'script.ignoreErrors ?? step.ignoreErrors' },
  { name: 'eval: an expression that throws a SyntaxError runs twice', ...PROMISE, find: "if (!/\\bawait\\b/.test(code)) return run(code);", replace: "if (!/\\bawait\\b/.test(code)) { try { return run(code); } catch (e) { if (!(e instanceof SyntaxError)) throw e; } }" },
  { name: 'eval: lost on its second try, "retry"', ...PROMISE, find: 'if (sent && isDetached(e2)) throw lostInFlight();', replace: '' },
  { name: 'call: the arguments arrive as one list', ...PROMISE, find: 'ev(([s, a]) => window.__copse.call(s, ...a), [sel, a])', replace: 'ev(([s, a]) => window.__copse.call(s, a), [sel, a])' },
  { name: 'logs: `since` is a place in the ring', ...PROMISE, find: 'o.since > 0 ? buf.filter((l) => l.i >= o.since) :', replace: '' },
  { name: 'logs: tail before the level', ...PROMISE, find: '  if (o.level) { const levels', replace: '  if (o.tail) out = out.slice(-o.tail);\n  if (o.level) { const levels' },
  { name: 'mcp connect: still attached from last time', ...TOOL, find: 'const opts = { ...state.connectOpts };', replace: 'const opts = state.connectOpts;' },
  { name: 'cli input: the frame is dropped', ...CLI, find: "if (flag('--frame')) tgt.frame = flag('--frame');", replace: '' },
  { name: 'cli eval: the frame is dropped', ...CLI, find: "...(flag('--frame') ? { frame: flag('--frame') } : {})", replace: '' },
  { name: 'input: the mouse is not moved there', ...INPUT, find: '        await page.mouse.move(pt.x, pt.y);\n', replace: '' },
  { name: 'input: the touch lands at y,x', ...INPUT, find: 'touchStart(pt.x, pt.y)', replace: 'touchStart(pt.y, pt.x)' },
  { name: 'input: a double click is one click', ...INPUT, find: 'mouse.down({ button: btn, clickCount: o.clickCount || 1 })', replace: 'mouse.down({ button: btn, clickCount: 1 })' },
  { name: 'input: a long touch is short', ...INPUT, find: 'touchStart(pt.x, pt.y);\n        if (hold) await sleep(hold);', replace: 'touchStart(pt.x, pt.y);' },
  { name: 'input: a long click is short', ...INPUT, find: 'clickCount: o.clickCount || 1 });\n        if (hold) await sleep(hold);', replace: 'clickCount: o.clickCount || 1 });' },
  { name: 'input: keys go to the page, not the game', ...INPUT, find: ' c.focus(); } return true;', replace: ' } return true;' },
  { name: 'press: an uncaught throw is not on it', ...INPUT, find: "    if (r && typeof r === 'object') {\n      const errs = logWin.filter((l) => l.level === 'error' || l.level === 'pageerror');", replace: "    if (r && typeof r === 'object') {\n      const errs = logWin.filter((l) => l.level === 'error');" },
  { name: 'input: an uncaught throw is not on it', ...INPUT, find: "finally { logWindows.delete(logWin); }\n    const errs = logWin.filter((l) => l.level === 'error' || l.level === 'pageerror');", replace: "finally { logWindows.delete(logWin); }\n    const errs = logWin.filter((l) => l.level === 'error');" },
  { name: 'press: looks away too soon', ...INPUT, find: 'maxMs: 3000, interval: 150,', replace: 'maxMs: 3000, interval: 20,' },
  { name: 'screenshot: the place of the iframe is left out', ...INPUT, find: 'clip = { x: r.x + foff.x, y: r.y + foff.y,', replace: 'clip = { x: r.x, y: r.y,' },
  { name: 'driver: a method without a time limit', ...INPUT, find: 'const now = await boundedPage(page.mainFrame().evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })))', replace: 'const now = await (page.mainFrame().evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })))' },
  { name: 'cocos: the canvas is taken to sit at 0,0', file: 'src/cocos/runtime.js', by: T('geom'), find: 'left: bcr ? bcr.left : 0, top: bcr ? bcr.top : 0,', replace: 'left: 0, top: 0,' },
  { name: 'pixi press: the resolution is left out', file: 'src/pixi/press.js', by: T('pixi-press'), find: 'const res = events.resolution ?? 1;', replace: 'const res = 1;' },
  { name: 'pixi: the splash is taken for the game', file: 'src/pixi/runtime.js', by: T('pixi-press'), find: 'store.app = app; store', replace: 'store.app ??= app; store' },
  { name: 'pixi reachable: sure about a tree that was not drawn', file: 'src/pixi/reachable.js', by: T('pixi-press'), find: 'if (app.renderer.lastObjectRendered && app.renderer.lastObjectRendered !== stage)', replace: 'if (false)' },
  { name: 'profile: Facade.getInstance() is let through', file: 'src/core/profile.js', by: T('profile'), find: 'if (/\\bFacade\\s*\\.', replace: 'if (false && /\\bFacade\\s*\\.' },
  { name: 'an error code the docs do not have', file: 'docs/MCP.md', by: T('consistency'), find: '`reconnecting` · ', replace: '' },
  { name: 'a runtime dependency', file: 'package.json', by: T('consistency'), find: '"devDependencies": {', replace: '"dependencies": { "left-pad": "1" },\n  "devDependencies": {' },

  { name: 'cli run: a plain web page is taken for a page without a game', file: 'src/script.js', by: T('cli'), find: "driver.mode !== 'web'", replace: "driver.engine !== 'none'" },
  { name: 'cli: ended by a signal, the tab stays', ...CLI, find: 'try { await undo(); } catch', replace: 'try { /* */ } catch' },
  { name: 'driver: nobody can end it while it connects', ...PROMISE, by: T('cli'), find: 'if (opts.onOpen) opts.onOpen(giveBack);', replace: '' },

  // ---- the MCP server as a process
  { name: 'mcp run_script: a game nobody entered is not mentioned', ...TOOL, by: T('misuse'), find: "['timeout', 'error'].includes(e.status) ? { enter: e }", replace: 'false ? { enter: e }' },
  { name: 'mcp: a call that may have happened looks safe to repeat', file: 'src/script.js', by: T('misuse'), find: "e.recoverable && e.code !== 'interrupted'", replace: 'e.recoverable' },
  { name: 'mcp: a signal leaves the browser', ...MCP, find: "try { await undo(); } catch", replace: "try { /* */ } catch" },
  { name: 'mcp: calls overlap', ...MCP, find: '    chain = chain\n', replace: '    chain = Promise.resolve()\n' },
  { name: 'mcp: a print lands in the protocol', ...MCP, find: 'console.log = console.info = console.debug =', replace: 'console.info = console.debug =' },
  { name: 'mcp: the browser outlives the client', ...MCP, find: 'if (state.cp) await state.cp.close(); }', replace: '}' },
  { name: 'mcp: the client leaves while the game opens', ...MCP, find: 'try { await state.opening; if', replace: 'try { if' },
  { name: 'mcp: the handshake waits for the game', ...MCP, find: '    state.opening = /** @type {any} */', replace: '    await /** @type {any} */' },
  { name: 'mcp: a tool does not wait for the game that is opening', ...MCP, find: "if (state.opening && name !== 'list_tabs') await state.opening;", replace: '' },
  { name: 'mcp: a missing argument is evaluated', ...MCP, by: T('misuse'), find: 'if (missing.length)', replace: 'if (false)' },
  { name: 'mcp connect: the old browser stays open', ...TOOL, find: 'if (state.cp) { try { await state.cp.close(); } catch { /* ignore */ } state.cp = null; }\n', replace: 'state.cp = null;\n' },
  { name: 'mcp connect: the old recording goes on', ...TOOL, find: 'state.history = []; // a new', replace: '// a new' },
  { name: 'mcp connect: attach is dropped', ...TOOL, find: 'if (a.attach) { opts.attach = true;', replace: 'if (a.attach) {' },
  { name: 'mcp connect: enter:false is dropped', ...TOOL, find: 'if (a.enter === false) opts.enter = false;', replace: 'if (a.enter === false) opts.enter = true;' },
  { name: 'mcp connect: nothing installed is ok', ...TOOL, find: 'ok: false, url: at(), attached: !!opts.attach, installed: false,', replace: 'ok: true, url: at(), attached: !!opts.attach, installed: false,' },

  // ---- copse2 must not harm what it looks at
  { name: 'probe: loads the engine itself while the page is loading', file: 'src/drivers/puppeteer.js', find: "System.get ? System.get(System.resolve('cc')) : !(cc && cc.director) && document.readyState === 'complete' ? await", replace: "true ? await", by: T('probe-harmless') },
  { name: 'probe: imports before the page is complete', file: 'src/drivers/puppeteer.js', find: "document.readyState === 'complete' ? await", replace: "true ? await", by: T('probe-harmless') },
  { name: 'probe: takes the legacy cc that is on window', file: 'src/drivers/puppeteer.js', find: "if (whole && whole.director) cc = whole;", replace: "if (whole && whole.director && !cc) cc = whole;", by: T('probe-harmless') },
  { name: "close: quits the user's Chrome", file: 'src/drivers/puppeteer.js', find: "if (!remote) return browser.close();", replace: "if (!opts.attach) return browser.close();", by: T('close') },

  // ---- calls that can't mean what was written
  { name: 'connect: options in the url\'s place start a browser', file: 'src/drivers/puppeteer.js', find: "if (url != null && typeof url !== 'string') throw", replace: "if (false) throw", by: T('misuse') },
  { name: 'mcp: an unknown argument is dropped in silence', file: 'src/mcp/server.js', find: 'if (extra.length)', replace: 'if (false)', by: T('misuse') },
  { name: 'guard: tests may start a browser again', file: 'checks/no-chrome.mjs', find: "new Set([basename(process.execPath)", replace: "new Set(['ls', basename(process.execPath)", by: T('no-chrome') },

  // ---- leaks, by shape (spelled in two halves, or this file would be the leak)
  { name: 'de-id: a home directory', file: 'docs/INJECT.md', append: 'cp /Us' + 'ers/somebody/game/dist .', by: DEID, says: 'home directory path' },
  { name: 'de-id: a private host', file: 'test/junit.test.js', append: '// http://192.' + '168.7.7:7456', by: DEID, says: 'private network address' },
  { name: 'de-id: a class name nobody here defined', file: 'test/profile.test.js', append: '// like Reward' + 'Mediator', by: DEID, says: 'Reward' + 'Mediator' },
];
