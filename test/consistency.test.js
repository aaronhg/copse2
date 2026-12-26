// What copse2 SAYS it takes against what it READS. Every pair below has drifted at least once, and nothing failed:
// a CLI flag parsed for months and never read, options missing from connect()'s JSDoc, docs telling an agent to call
// a tool that was gone, a sibling project importing an export that had been renamed. (docs/QUALITY.md)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';
import { TOOLS } from '../src/mcp/tools.js';
import { makeContext, BUILTIN_DOCS } from '../src/core/profile.js';
import { cocosRuntime, install, installProbe } from '../src/cocos/runtime.js';
import { installFakeCC } from './helpers/fake-cc.mjs';
import { CONTRACT_VERSION } from '../src/capabilities.js';

const ROOT = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8');
const pkg = JSON.parse(read('package.json'));
const all = (s, re) => [...new Set([...s.matchAll(re)].map((m) => m[1]))].sort();
const minus = (a, b) => a.filter((x) => !b.includes(x));

/** A web-mode session over the fake Chrome: the driver's real method set, no engine and no bundle needed. */
async function session() {
  const restore = await usePuppeteerFake(makeFakeChrome({ engineMs: null }));
  try { return await connect('http://game.test/', { engine: 'none' }); } finally { restore(); }
}

test('CLI: every flag the help names is read, every flag read is in the help, and value flags are declared as such', () => {
  const src = read('src/cli.js');
  const usage = src.slice(src.indexOf('const USAGE = `'), src.indexOf('`;', src.indexOf('const USAGE = `')));
  const code = src.replace(usage, '').replace(/^\s*\/\/.*$/gm, '');
  const valued = all(code, /\bflag\('(--?[\w-]+)'/g);
  const bare = [...code.matchAll(/\bhas\(([^)]*)\)/g)].flatMap((m) => all(m[1], /'(--?[\w-]+)'/g));
  const declared = all(/VAL_FLAGS = new Set\(\[(.*?)\]\)/s.exec(code)[1], /'(--?[\w-]+)'/g);
  const special = ['--version', '-V', '--help', '-h'];   // answered before any command runs
  const named = all(usage, /(?<![\w-])(--?[a-zA-Z][\w-]*)/g).filter((f) => !['--remote-debugging-port'].includes(f));
  assert.deepEqual(minus(declared, valued), [], 'in VAL_FLAGS but nothing reads its value — delete it');
  assert.deepEqual(minus(valued, declared), [], 'takes a value but is not in VAL_FLAGS — its value would be taken for the url or the expression');
  assert.deepEqual(minus(named, [...valued, ...bare, ...special]), [], 'the help promises a flag nothing reads');
  assert.deepEqual(minus([...valued, ...bare], named), [], 'a flag that works but the help does not mention');
});

test('connect(): its JSDoc lists exactly the options the driver reads', () => {
  const src = read('src/drivers/puppeteer.js');
  const doc = /@param \{\{([^\n]*?)\}\} \[opts\]/.exec(src.slice(0, src.indexOf('export async function connect(')).split('Launch (or connect to) a browser').pop());
  assert.ok(doc, 'connect() must keep its one-line @param {{…}} [opts]');
  const documented = all(doc[1].replace(/\{[^{}]*\}/g, ''), /(\w+)\?:/g), used = all(src, /\bopts\.(\w+)/g);
  assert.deepEqual(minus(used, documented), [], 'read by the driver, missing from the JSDoc');
  assert.deepEqual(minus(documented, used), [], 'documented, read by nothing');
});

test('MCP: every argument a tool declares is read when the tool runs', async () => {
  const sample = { url: 'http://game.test/', browserURL: 'http://fake.invalid', match: 'game', engine: 'none', expr: '1', key: 'a', at: [5, 5], width: 800, height: 600, script: { steps: [{ op: 'sleep', ms: 0 }] }, waitUntil: 'load', timeout: '5s', frame: 'top', holdMs: 1, fps: 30, pick: 0, tail: 5, since: 0, grep: 'x', level: 'error', path: null, selector: null };
  for (const t of TOOLS) {
    const declared = Object.keys(t.inputSchema.properties), seen = new Set();
    const args = Object.fromEntries(declared.map((k) => [k, k in sample ? sample[k] : t.inputSchema.properties[k].type === 'boolean' ? k !== 'enter' && k !== 'reset' : undefined]));
    const spy = new Proxy(args, { get: (o, k) => { seen.add(k); return o[k]; } });
    const restore = await usePuppeteerFake(makeFakeChrome({ engineMs: null }));
    const state = { cp: t.name === 'connect' ? null : await connect('http://game.test/', { engine: 'none' }), connectOpts: {}, history: [] };
    try { await t.run(state, spy); } finally { restore(); }
    assert.deepEqual(minus(declared, [...seen]), [], `${t.name} declares arguments nothing reads`);
  }
});

test('eval context: the builtins that exist, their docs card and the eval tool description name the same set', () => {
  const t = /** @type {any} */ ({}); const { cc, scene } = installFakeCC(t);
  const ctx = makeContext({ rt: cocosRuntime(cc), root: () => scene, target: t, engine: {} });
  const names = Object.keys(ctx).filter((k) => typeof ctx[k] === 'function').sort();
  assert.deepEqual(BUILTIN_DOCS.map((d) => d.name).sort(), names);
  const desc = TOOLS.find((x) => x.name === 'eval').description;
  assert.deepEqual(names.filter((n) => !new RegExp(`\\b${n}\\b`).test(desc)), [], 'an agent only learns of a builtin from this text');
});

// ---- docs. All of them are read as
// instructions, by people and by agents.
const DOCS = ['README.md', 'CLAUDE.md', ...readdirSync(new URL('docs/', ROOT)).map((f) => `docs/${f}`)].filter((f) => f.endsWith('.md'));
// Text that says something is gone may name it (three lines either way: the docs are wrapped).
const GONE = /\b(removed|gone|dropped|deleted|not here any more|used to|no longer|moved to|until 20\d\d)\b/i;
const mentions = (re) => DOCS.flatMap((f) => { const lines = read(f).split('\n'); return lines.flatMap((l, i) => (GONE.test(lines.slice(Math.max(0, i - 3), i + 4).join(' ')) ? [] : [...l.matchAll(re)].map((m) => ({ at: `${f}:${i + 1}`, name: m[1] })))); });
const unknown = (found, known) => found.filter((m) => !known.includes(m.name)).map((m) => `${m.at} ${m.name}`);

test('docs: every __copse.x, cp.x(), copse2 command, npm script, export and repo path they mention exists', async () => {
  const t = /** @type {any} */ ({}), p = /** @type {any} */ ({});
  install(installFakeCC(t).cc, t); installProbe(installFakeCC(p).cc, p);
  assert.deepEqual(unknown(mentions(/__copse\.(\w+)/g), [...Object.keys(t.__copse), ...Object.keys(p.__copse), 'app', 'anchors']), []);
  assert.deepEqual(unknown(mentions(/\bcp\.(\w+)\(/g), Object.keys(await session())), []);
  const cli = [...all(read('src/cli.js'), /cmd === '(\w+)'/g)];
  assert.deepEqual(unknown(mentions(/(?:(?:`|\$ )copse2|^copse2(?= \w+ +[<"-])) ([a-z]+)(?=[ `]|$)/g), cli), []);
  assert.deepEqual(unknown(mentions(/npm run ([\w:-]+)/g), Object.keys(pkg.scripts)), []);
  assert.deepEqual(unknown(mentions(/['"`]copse2\/([\w-]+)['"`]/g), Object.keys(pkg.exports).map((k) => k.slice(2))), []);
  const paths = mentions(/(?<![\w./-])((?:src|test|docs|bench|checks)\/[\w./-]*\w\.(?:mjs|json|js|md))/g).filter((m) => !existsSync(new URL(m.name, ROOT)));
  assert.deepEqual(paths, []);
});

// (EDITING.md is coir's, linked by url)
test('docs and comments: every document, section and link they point at is in this repo', () => {
  const files = [...DOCS, ...['src', 'test', 'checks', 'bench'].flatMap((d) => readdirSync(new URL(`${d}/`, ROOT), { recursive: true }).map((f) => `${d}/${f}`)).filter((f) => /\.m?js$/.test(f))];
  const here = (/** @type {string} */ name) => [name, `docs/${name}`].find((x) => existsSync(new URL(x, ROOT)));
  const at = (re, wrong) => files.flatMap((f) => read(f).split('\n').flatMap((l, i) => [...l.matchAll(re)].filter((m) => wrong(m, f)).map((m) => `${f}:${i + 1} ${m[0]}`)));
  const why = 'a reason somebody has to know belongs where it applies, not in a file that is not here';
  assert.deepEqual(at(/(?<![\w./-])(?!EDITING)((?:docs\/)?[A-Z][\w-]*\.md)\b/g, (m) => !here(m[1])), [], why);
  assert.deepEqual(at(/(?<![\w./-])(?!EDITING)((?:docs\/)?[A-Z][\w-]*\.md) §(\d+)/g, (m) => here(m[1]) && !new RegExp(`^## ${m[2]}\\b`, 'm').test(read(here(m[1])))), [], why);
  assert.deepEqual(at(/\]\((?!\w+:|#)([^)\s#]+)/g, (m, f) => f.endsWith('.md') && !existsSync(new URL(m[1], new URL(f, ROOT)))), [], why);
});

test('docs: every tool name written with an underscore is a tool that exists', () => {
  const families = /`((?:pm|input|run|dump|list|click|visual|reachable|register|break|wait|patch|hold)_\w+)`/g;
  assert.deepEqual(unknown(mentions(families), [...TOOLS.map((t) => t.name), 'patch_clear', 'patch_calls']), []);
});

test('package: every export and bin points at a file git tracks or `npm run build` writes', () => {
  const built = all(Object.values(pkg.scripts).join('\n'), /--outfile=(\S+)/g);
  for (const [name, target] of [...Object.entries(pkg.exports), ...Object.entries(pkg.bin)]) {
    const f = target.replace(/^\.\//, '');
    assert.ok(f.startsWith('dist/') ? built.includes(f) : existsSync(new URL(f, ROOT)), `${name} → ${target}`);
  }
});

test('contract: what consumers bind to changes only together with checks/surface.json (and CONTRACT_VERSION when something goes)', async () => {
  const cp = await session();
  const now = { contractVersion: CONTRACT_VERSION, exports: Object.keys(pkg.exports).sort(), index: Object.keys(await import('../src/index.js')).sort(), harness: Object.keys(await import('../src/harness.js')).sort(), sensors: Object.keys(await import('../src/sensors/pixel.js')).sort(), driver: Object.keys(cp).sort() };
  const was = JSON.parse(read('checks/surface.json'));
  const gone = Object.keys(was).filter((k) => Array.isArray(was[k])).flatMap((k) => minus(was[k], now[k]).map((n) => `${k}: ${n}`));
  if (now.contractVersion === was.contractVersion) assert.deepEqual(gone, [], 'a consumer still uses these by name. Bring them back, or bump CONTRACT_VERSION (src/capabilities.js) and tell arbor and mast');
  assert.deepEqual(now, was, 'the surface changed on purpose? record it: node checks/surface.mjs');
});

test('no runtime dependency, and every error code an agent can get is in docs/MCP.md', () => {
  const pkg = JSON.parse(read('package.json')); assert.deepEqual(Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }), []);
  const doc = read('docs/MCP.md'), codes = [...read('src/drivers/puppeteer.js').matchAll(/code: '([\w-]+)'/g)].map((m) => m[1]);
  assert.ok(codes.length > 10); assert.deepEqual([...new Set(codes)].filter((c) => !doc.includes(`\`${c}\``)), []);
});
