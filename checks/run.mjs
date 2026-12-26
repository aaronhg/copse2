// `npm run check`: everything that can be verified here, and one page of evidence (.check/report.md, git-ignored).
//   npm run check             all of it
//   npm run check -- --fast   without the slow ones, while working
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// EDIT: name, shell command, and what a green result proves. `first` runs alone before the rest (a build);
// `slow` runs alone at the end, only when all else is green, and not with --fast. The others run at the same time.
// `atLeast`: red with fewer passed tests than this. Needed where files are picked by a pattern: node counts a file in which no
// test matched as one passed test.
// `seconds`: kill it after this long (300). About three times a normal run.
// `ran`: finds in the output how many tests passed. None, or no such line, is red: a suite that skips everything exits 0.
const NODE_TEST = /^(?:ℹ|#) pass (\d+)/m;
const CHECKS = [
  { name: 'build', cmd: 'npm run --silent build', proves: 'the inject bundles come from this source', first: true, seconds: 60 },
  { name: 'typecheck', cmd: 'npm run --silent typecheck', proves: 'JSDoc types agree (all of src except the driver)', seconds: 60 },
  { name: 'lint', cmd: 'npm run --silent lint', proves: 'layers, silent catches, unexplained waits, undefined and left-over names', seconds: 60 },
  { name: 'deid', cmd: 'npm run --silent deid', proves: 'nothing shaped like a leak, in files and in unmerged commit messages', seconds: 60 },
  { name: 'test', cmd: 'npm test --silent', proves: 'behaviour, exit codes, cost per call, and that what copse2 says matches what it reads', ran: NODE_TEST, atLeast: 300, seconds: 120 },
  { name: 'mutants', cmd: 'npm run --silent mutants', proves: 'the checks above still go red when copse2 is broken', slow: true, seconds: 600 },
];
// EDIT: what no check here can see. A person does it and says what they saw.
const NOT_COVERED = 'anything that needs a real Chrome or a real game. Say which rows of docs/QUALITY.md "By hand" you did, and what you saw.';

// A stuck check is killed with everything it started. `timeout` does it: it still works when this script is killed first.
// Only the GNU one: the uutils `timeout` that Ubuntu has since 25.10 kills with KILL just the top process, and the rest hangs on.
const LIMIT = ['gnutimeout', 'timeout', 'gtimeout'].find((c) => /GNU/.test(spawnSync(c, ['--version'], { encoding: 'utf8' }).stdout || ''));
if (!LIMIT) { console.error('check: needs GNU `timeout` (macOS: brew install coreutils, Ubuntu: apt install gnu-coreutils)'); process.exit(1); }
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fast = process.argv.includes('--fast');
const git = (...a) => { try { return execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; /* not a git repo, or no commit yet */ } };
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
const run = (c) => new Promise((res) => {
  const t = Date.now(); let out = '';
  const p = spawn(LIMIT, ['-s', 'KILL', String(c.seconds || 300), 'sh', '-c', c.cmd], { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0' } });
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { const n = c.ran && Number((c.ran.exec(out) || [])[1] || 0), skips = Number((/^(?:ℹ|#) skipped (\d+)/m.exec(out) || [])[1] || 0);
    if (c.ran && !n) out += '\nNo test ran: all skipped, none found, or `ran` in checks/run.mjs does not fit this test runner.';
    if (n < c.atLeast) out += `\nOnly ${n} test(s) passed, expected at least ${c.atLeast}: is something no longer picked up?`;
    const r = { ...c, ok: code === 0 && n !== 0 && !(n < c.atLeast), s: secs(t), out, n: c.ran ? ` (${n} passed${skips ? `, **${skips} skipped**` : ''})` : '' }; console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${c.name.padEnd(10)} ${r.s}s`); res(r); });
});

const t0 = Date.now(), done = [];
for (const c of CHECKS.filter((x) => x.first)) done.push(await run(c));
done.push(...await Promise.all(CHECKS.filter((x) => !x.first && !x.slow).map(run)));
const skipped = [];
for (const c of CHECKS.filter((x) => x.slow)) { if (fast || done.some((d) => !d.ok)) skipped.push(`${c.name} (${fast ? '--fast' : 'something above is red'})`); else done.push(await run(c)); }

const ok = done.length > 0 && done.every((d) => d.ok);
const gaps = done.flatMap((d) => d.out.split('\n').filter((l) => l.startsWith('known gap')).map((l) => `- ${l.slice(11)}`));
const debt = {};
for (const rules of Object.values(JSON.parse(readFileSync(new URL('../eslint-suppressions.json', import.meta.url), 'utf8')))) for (const [rule, { count }] of Object.entries(rules)) debt[rule] = (debt[rule] || 0) + count;
const todo = done.flatMap((d) => (d.name === 'test' ? [...d.out.matchAll(/^✖ (.*?) \([\d.]+ms\) # (.*)$/gm)].map((m) => `- ${m[1]}: ${m[2]}`) : []));
const report = [
  `# ${ok ? 'PASS' : 'FAIL'}: ${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain') ? ' + uncommitted changes' : ''}`, '',
  `${git('log', '-1', '--format=%s')} · ${secs(t0)}s · ${new Date().toISOString()}`, '',
  '| check | result | time | what green means |', '|---|---|---|---|',
  ...done.map((d) => `| ${d.name} | ${d.ok ? 'ok' : '**FAIL**'}${d.n} | ${d.s}s | ${d.proves} |`), '',
  'PASS says that these ran, and that the mistakes they look for are not here. It says nothing about a mistake nobody listed.', '',
  ...(CHECKS.some((c) => c.name === 'mutants') ? [] : ['**No mutants:** nothing here shows that these checks can go red.', '']),
  ...(skipped.length ? [`**Not run:** ${skipped.join(', ')}.`, ''] : []),
  `Lint debt still allowed: ${Object.entries(debt).map(([r, n]) => `${r} ${n}`).join(', ') || 'none'}.`, '',
  ...(todo.length ? ['Known bugs, described by a test and not fixed:', ...new Set(todo), ''] : []),
  ...(gaps.length ? ['Known gaps, broken on purpose and noticed by nothing:', ...gaps, ''] : []),
  `**Not covered here:** ${NOT_COVERED}`, '',
  ...done.filter((d) => !d.ok).flatMap((d) => [`## ${d.name}`, '```', d.out.trim().split('\n').slice(-60).join('\n'), '```', '']),
].join('\n');
mkdirSync(new URL('../.check/', import.meta.url), { recursive: true });
writeFileSync(new URL('../.check/report.md', import.meta.url), report);
console.log(`\n${report}`);
process.exit(ok ? 0 : 1);
