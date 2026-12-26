// Break copse2 on purpose, once per entry of mutants.data.mjs, and see whether the check named there goes red.
// A check nobody has seen fail is a guess. Works on throw-away copies; the checkout is never touched.
//   node checks/mutants.mjs          all of them
//   node checks/mutants.mjs total    only entries whose name contains "total"
// Red here means:
//   SURVIVED        the check stayed green with the code broken: strengthen the check
//   WRONG REASON    it went red without saying what `says` expects
//   NOW CAUGHT      an entry marked `survives` is caught these days: delete the mark
//   DOES NOT PARSE  the broken code is not valid code. Any check goes red on that, so it proves nothing
//   DOES NOT APPLY  the text to break is gone or not unique: point the entry at where it is now
import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir, availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MUTANTS as LIST, LINK, ALL } from './mutants.data.mjs';

const MUTANTS = LIST.map((m) => ({ ...m, by: m.by || ALL }));   // no `by`: its check is not written yet, so ask the whole suite

const SECONDS = '25';   // some mutants make a check wait for ever. That counts as caught, so keep it far above a normal run
// A stuck check is killed with everything it started. `timeout` does it: it still works when this script is killed first.
// Only the GNU one: the uutils `timeout` that Ubuntu has since 25.10 kills with KILL just the top process, and the rest hangs on.
const LIMIT = ['gnutimeout', 'timeout', 'gtimeout'].find((c) => /GNU/.test(spawnSync(c, ['--version'], { encoding: 'utf8' }).stdout || ''));
if (!LIMIT) { console.error('mutants: needs GNU `timeout` (macOS: brew install coreutils, Ubuntu: apt install gnu-coreutils)'); process.exit(1); }
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const only = process.argv.slice(2).find((a) => !a.startsWith('--'));
const todo = MUTANTS.filter((m) => !only || m.name.includes(only));
if (!todo.length) { console.error(only ? `mutants: no entry name contains "${only}"` : 'mutants: checks/mutants.data.mjs is empty'); process.exit(1); }
const base = mkdtempSync(join(tmpdir(), 'mutants-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean);
function makeCopy(i) {
  const dir = join(base, String(i));
  if (existsSync(dir)) return dir;
  for (const f of files) if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(dir, f));   // missing: deleted, not committed yet
  execFileSync('git', ['init', '-q'], { cwd: dir }); execFileSync('git', ['add', '-A'], { cwd: dir });   // for tests that ask git; it has no commits
  writeFileSync(join(dir, '.git/info/exclude'), LINK.join('\n'));   // "node_modules/" in a .gitignore does not cover a link
  for (const l of LINK) if (existsSync(join(ROOT, l))) symlinkSync(join(ROOT, l), join(dir, l));
  return dir;
}
const run = (cmd, cwd) => new Promise((res) => {
  const p = spawn(LIMIT, ['-s', 'KILL', SECONDS, 'sh', '-c', cmd], { cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }); let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => res({ code, out }));
});

async function tryOne(m, dir) {
  const path = join(dir, m.file), src = readFileSync(path, 'utf8');
  if (m.append == null && src.split(m.find).length !== 2) return 'DOES NOT APPLY';
  writeFileSync(path, m.append != null ? `${src}\n${m.append}\n` : src.replace(m.find, () => m.replace));
  try {
    if (/\.[cm]?js$/.test(m.file) && (await run(`node --check "${m.file}"`, dir)).code !== 0) return 'DOES NOT PARSE';
    const r = await run(m.by, dir), red = r.code !== 0;
    if (red && m.says && !r.out.includes(m.says)) return `WRONG REASON (does not say ${JSON.stringify(m.says)})\n${r.out.slice(-600)}\n`;
    return m.survives ? (red ? 'NOW CAUGHT' : 'gap') : (red ? 'caught' : 'SURVIVED');
  } finally { writeFileSync(path, src); }
}

// A check that is red already "catches" everything. So first: each one must be green on the untouched code, in the copy.
const JOBS = Number(process.env.JOBS) || Math.max(2, availableParallelism() - 2);
const lanes = (n, work) => Promise.all(Array.from({ length: Math.min(JOBS, n) }, (_, i) => work(makeCopy(i))));
const bys = [...new Set(todo.map((m) => m.by))];
await lanes(bys.length, async (dir) => { for (let by; (by = bys.shift());) {
  const r = await run(by, dir);
  if (r.code !== 0) { console.error(`mutants: "${by}" is red before anything was broken. Fix that first (is a git-ignored file it needs missing from LINK?)\n${r.out.slice(-1500)}`); process.exit(1); }
} });

const t0 = Date.now(), results = [], queue = todo.slice();
await lanes(todo.length, async (dir) => { for (let m; (m = queue.shift());) results.push({ m, verdict: await tryOne(m, dir) }); });

const bad = results.filter((r) => !['caught', 'gap'].includes(r.verdict)), gaps = results.filter((r) => r.verdict === 'gap');
for (const { m, verdict } of bad) console.error(`${verdict}  ${m.name}\n    ${m.file}, should be caught by: ${m.by}`);
for (const { m } of gaps) console.log(`known gap  ${m.name}: ${m.survives}`);
console.log(`mutants: ${results.length - bad.length - gaps.length} caught, ${gaps.length} known gap(s), ${bad.length} wrong, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
process.exit(bad.length ? 1 : 0);
