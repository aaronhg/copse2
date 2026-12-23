// The ways copse2 has been broken, or could be, without anything else noticing. checks/mutants.mjs applies each one to
// a copy and expects the check in `by` to go red. Adding a check? Add the mistake it is for here, first.
//   { name, file, find → replace | append, by: [test files] or a node command, says?: text the failure must contain,
//     survives?: why nothing catches it yet — a known gap, listed in every report }
const REACH = { file: 'src/cocos/reachable.js', by: ['test/scene-index.test.js', 'test/reachable.test.js', 'test/cost.test.js'] };
const DRIVER = { file: 'src/drivers/puppeteer.js', by: ['test/driver.test.js', 'test/settle.test.js', 'test/late.test.js', 'test/cost.test.js'] };
const CORE = { file: 'src/core/index.js', by: ['test/scene-index.test.js', 'test/core.test.js', 'test/selectors.test.js'] };
const REC = { file: 'src/cocos/tree-record.js', by: ['test/scene-index.test.js', 'test/tree-record.test.js'] };
const RT = { file: 'src/cocos/runtime.js', by: ['test/scene-index.test.js', 'test/until.test.js', 'test/probe.test.js'] };
const REF = { file: 'src/core/refpath.js', by: ['test/scene-index.test.js', 'test/core.test.js'] };
const PRESS = { file: 'src/pixi/press.js', by: ['test/pixi-press.test.js'] };
const PIXI = { by: ['test/pixi.test.js', 'test/pixi-press.test.js'] };
const TRACE = { file: 'src/core/bridge.js', by: ['test/patch-trace.test.js'] };
const LINT = ['node_modules/eslint/bin/eslint.js', 'src'];
const DEID = ['checks/deid.mjs'];
const SAYS = ['test/consistency.test.js'];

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
  { name: 'topKind never re-asked after nav', ...DRIVER, find: '|| topKindNav !== lastNavAt', replace: '' },
  { name: 'reload reachability', ...DRIVER, find: 'interactive({ reachability: false })', replace: 'interactive()' },
  { name: 'install wait dropped', ...DRIVER, find: 'if (!up && installMs > 0)', replace: 'if (false)' },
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
  { name: 'selector: sp. is not a namespace', ...CORE, find: "(?:cc|sp|dragonBones)", replace: "(?:cc|dragonBones)" },

  { name: 'get: a path into a member is ok without a value', ...CORE, find: "(rt.dottedMembers ? /\\[/ : /[.[]/).test(member)", replace: "false" },

  // ---- buttons without cc.Button
  { name: 'touch button: a scroll area or mask counts as one', file: 'src/cocos/runtime.js', find: 'return !!K && ci.target instanceof K;', replace: 'return false;', by: ['test/touchable.test.js'] },
  { name: 'touch button: following a drag counts as one', file: 'src/cocos/runtime.js', find: "PRESS_EVENTS.has(type) &&", replace: '', by: ['test/touchable.test.js'] },
  { name: 'find: the first touch node beats a cc.Button', file: 'src/cocos/runtime.js', find: 'if (rt.touchable(n)) others.push({ n, ref }); return false;', replace: 'if (rt.touchable(n) && isReachable(n)) { hit = { ref, interactable: true }; return true; } return false;', by: ['test/touchable.test.js'] },
  { name: 'press: a made-up click on a touch node', file: 'src/core/index.js', find: '!!btn && code.some(', replace: 'code.some(', by: ['test/touchable.test.js'] },
  { name: 'find: takes the neighbour of a Button that is not ready', file: 'src/cocos/runtime.js', find: '>= 0 && !!rt.asButton(n))', replace: '>= 0 && false)', by: ['test/touchable.test.js'] },
  { name: 'find: a hidden Button holds up what is on screen', file: 'src/cocos/runtime.js', find: '>= 0 && !!rt.asButton(n))', replace: '>= 0 && !!rt.asButton(n), { includeInactive: true })', by: ['test/touchable.test.js'] },
  { name: 'install by hand is overwritten', file: 'src/cocos/inject-probe.js', find: 'chosen || tryInstall()', replace: 'tryInstall()', by: ['test/touchable.test.js'] },
  { name: 'patch: bookkeeping goes through the patch', ...TRACE, find: 'if (quietly) return orig.apply(this, args);', replace: '' },
  { name: 'patch: an inherited setter keeps the patch', ...TRACE, find: 'const putBack = hadOwn || !Object.prototype.hasOwnProperty.call(tgt, member);', replace: 'const putBack = hadOwn;' },
  { name: 'touch button: the switch of the game is ignored', file: 'src/cocos/runtime.js', find: 'return c.interactable === false;', replace: 'return false;', by: ['test/touchable.test.js'] },
  { name: 'getComponent: no registered name', file: 'src/cocos/runtime.js', find: '(!cc[bare] && bare === type &&', replace: '(false &&', by: ['test/touchable.test.js'] },
  { name: 'patch: one name for two objects', ...TRACE, find: 'for (let i = 2; !same(name); i++)', replace: 'for (let i = 2; false; i++)' },
  { name: 'patch: stacks under another spelling', ...TRACE, find: 'if (p.target === tgt && p.member === member) restore(k);', replace: ';' },
  { name: 'facts: an unreadable selector is silent', file: 'src/harness.js', find: "['threw', 'bad-selector']", replace: "['threw']", by: ['test/harness.test.js'] },

  // ---- copse2 must not harm what it looks at
  { name: 'probe: loads the engine itself while the page is loading', file: 'src/drivers/puppeteer.js', find: "System.get ? System.get(System.resolve('cc')) : !(cc && cc.director) && document.readyState === 'complete' ? await", replace: "true ? await", by: ['test/probe-harmless.test.js'] },
  { name: 'probe: imports before the page is complete', file: 'src/drivers/puppeteer.js', find: "document.readyState === 'complete' ? await", replace: "true ? await", by: ['test/probe-harmless.test.js'] },
  { name: 'probe: takes the legacy cc that is on window', file: 'src/drivers/puppeteer.js', find: "if (whole && whole.director) cc = whole;", replace: "if (whole && whole.director && !cc) cc = whole;", by: ['test/probe-harmless.test.js'] },
  { name: "close: quits the user's Chrome", file: 'src/drivers/puppeteer.js', find: "if (!remote) return browser.close();", replace: "if (!opts.attach) return browser.close();", by: ['test/close.test.js'] },

  // ---- calls that can't mean what was written
  { name: 'connect: options in the url\'s place start a browser', file: 'src/drivers/puppeteer.js', find: "if (url != null && typeof url !== 'string') throw", replace: "if (false) throw", by: ['test/misuse.test.js'] },
  { name: 'mcp: an unknown argument is dropped in silence', file: 'src/mcp/server.js', find: 'if (extra.length)', replace: 'if (false)', by: ['test/misuse.test.js'] },
  { name: 'guard: tests may start a browser again', file: 'checks/no-chrome.mjs', find: "new Set([basename(process.execPath)", replace: "new Set(['ls', basename(process.execPath)", by: ['test/no-chrome.test.js'] },

  // ---- leaks, by shape (spelled in two halves, or this file would be the leak)
  { name: 'de-id: a home directory', file: 'docs/INJECT.md', append: 'cp /Us' + 'ers/somebody/game/dist .', by: DEID, says: 'home directory path' },
  { name: 'de-id: a private host', file: 'test/junit.test.js', append: '// http://192.' + '168.7.7:7456', by: DEID, says: 'private network address' },
  { name: 'de-id: a class name nobody here defined', file: 'test/profile.test.js', append: '// like Reward' + 'Mediator', by: DEID, says: 'Reward' + 'Mediator' },
];
