// Break copse2 on purpose, once per entry of mutants.data.mjs, and see whether the check named there goes red.
// A check nobody has seen fail is a guess. Works on throw-away copies; the checkout is never touched.
//
//   npm run mutants                 all of them
//   node checks/mutants.mjs wake    only entries whose name contains "wake"
//
// Red here means one of:
//   SURVIVED        the check stayed green with the code broken → strengthen the check
//   NOW CAUGHT      an entry marked `survives` is caught these days → delete the mark, the gap is closed
//   DOES NOT APPLY  the code to break has moved → point the entry at where it is now
import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir, availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MUTANTS } from './mutants.data.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const only = process.argv.slice(2).find((a) => !a.startsWith('--'));
const todo = MUTANTS.filter((m) => !only || m.name.includes(only));
const base = mkdtempSync(join(tmpdir(), 'copse-mutants-'));
const TIMEOUT = 25000;   // some mutants make a test wait for ever: that counts as caught, so it must be far above a normal run

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
function makeCopy(i) {
  const dir = join(base, String(i));
  for (const f of files) { try { cpSync(join(ROOT, f), join(dir, f)); } catch (e) { if (e.code !== 'ENOENT') throw e; } }   // ENOENT: deleted but not committed yet
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  execFileSync('git', ['init', '-q'], { cwd: dir });   // the de-id check asks git what is in the repo …
  writeFileSync(join(dir, '.git/info/exclude'), 'node_modules\n');   // … and "node_modules/" in .gitignore does not cover a symlink
  return dir;
}
const command = (by) => (by.every((f) => f.startsWith('test/')) ? ['--import', './checks/no-chrome.mjs', '--test', '--test-force-exit', ...by] : by);
const run = (args, cwd) => new Promise((res) => {
  const p = spawn(process.execPath, args, { cwd, detached: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }); let out = '';
  // the whole group: `node --test` runs each file in a child, and a stuck child outlives its killed parent for good
  const timer = setTimeout(() => { try { process.kill(-(/** @type {number} */ (p.pid)), 'SIGKILL'); } catch { /* it ended just now */ } }, TIMEOUT);
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { clearTimeout(timer); res({ code, out }); });
});

async function tryOne(m, dir) {
  const path = join(dir, m.file), src = readFileSync(join(ROOT, m.file), 'utf8');
  const broken = m.append != null ? `${src}\n${m.append}\n` : src.replace(m.find, () => m.replace);
  if (broken === src) return 'DOES NOT APPLY';
  writeFileSync(path, broken);
  try {
    const r = await run(command(m.by), dir);
    const caught = r.code !== 0 && (!m.says || r.out.includes(m.says));
    if (r.code !== 0 && !caught) return `WRONG REASON (went red without saying ${JSON.stringify(m.says)})\n${r.out.slice(-600)}`;
    return m.survives ? (caught ? 'NOW CAUGHT' : 'gap') : (caught ? 'caught' : 'SURVIVED');
  } finally { writeFileSync(path, src); }
}

// A check that is red already "catches" everything. So first: is each one green on the code as it is?
{   // in the copy, not only in the checkout: what is git-ignored (dist/) is missing here, and a test needing it "catches" everything
  const dir = makeCopy('clean'), tests = [...new Set(todo.flatMap((m) => m.by.filter((f) => f.startsWith('test/'))))];
  const others = [...new Set(todo.filter((m) => !m.by[0].startsWith('test/')).map((m) => JSON.stringify(m.by)))].map((s) => JSON.parse(s));
  for (const by of [...(tests.length ? [tests] : []), ...others]) {
    const r = await run(command(by), dir);
    if (r.code !== 0) { console.error(`mutants: ${by.join(' ')} is red before anything was broken — fix that first\n${r.out.slice(-1500)}`); rmSync(base, { recursive: true, force: true }); process.exit(1); }
  }
}

const t0 = Date.now(), results = [], queue = todo.slice();
await Promise.all(Array.from({ length: Math.min(Number(process.env.JOBS) || availableParallelism(), todo.length) }, async (_, i) => {
  const dir = makeCopy(i);
  for (let m; (m = queue.shift());) { const t = Date.now(); results.push({ m, verdict: await tryOne(m, dir), ms: Date.now() - t }); }
}));
// "now caught" can also be a loaded machine tripping a time limit: ask again with nothing else running
for (const r of results) if (r.verdict === 'NOW CAUGHT') r.verdict = await tryOne(r.m, join(base, '0'));
rmSync(base, { recursive: true, force: true });

const bad = results.filter((r) => !['caught', 'gap'].includes(r.verdict)), gaps = results.filter((r) => r.verdict === 'gap');
for (const { m, verdict } of bad) console.error(`${verdict}  ${m.name}\n    ${m.file}, should be caught by: ${m.by.join(' ')}`);
for (const { m } of gaps) console.log(`known gap  ${m.name} — ${m.survives}`);
console.log(`mutants: ${results.filter((r) => r.verdict === 'caught').length} caught, ${gaps.length} known gap(s), ${bad.length} wrong — ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (process.argv.includes('--times')) for (const r of results.sort((a, b) => b.ms - a.ms).slice(0, 12)) console.log(`${r.ms}ms  ${r.m.name}`);
process.exit(bad.length || !results.length ? 1 : 0);
