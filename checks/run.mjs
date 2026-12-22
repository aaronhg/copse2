// `npm run check` — everything that can be verified without a browser, and one page of evidence about it.
// The page (.check/report.md, git-ignored) is what goes with a change: reviewing starts from it, not from the diff.
//
//   npm run check             all of it (~1 min)
//   npm run check -- --fast   without the mutants (~10s) — while working
//
// It says what it did NOT cover too: anything that needs a real Chrome is a list for a person (docs/QUALITY.md).
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fast = process.argv.includes('--fast');
const git = (...a) => { try { return execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return ''; } };
const run = (name, proves, args) => new Promise((res) => {
  const t = Date.now(); let out = '';
  const p = spawn('npm', ['run', '--silent', ...args], { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0' } });
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { const r = { name, proves, ok: code === 0, s: ((Date.now() - t) / 1000).toFixed(1), out }; console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${name.padEnd(10)} ${r.s}s`); res(r); });
});

const t0 = Date.now(), done = [];
done.push(await run('build', 'the inject bundles come from this source', ['build']));
done.push(...await Promise.all([
  run('typecheck', 'JSDoc types agree (all of src except the driver)', ['typecheck']),
  run('lint', 'layers, silent catches, unexplained waits, undefined and left-over names', ['lint']),
  run('deid', 'nothing shaped like a leak, in files and in unmerged commit messages', ['deid']),
  run('test', 'behaviour, cost per call, and that what copse2 says matches what it reads', ['test']),
]));
// after the tests, alone: both have time limits in them
if (!fast && done.every((d) => d.ok)) done.push(await run('mutants', 'the checks above still go red when copse2 is broken', ['mutants']));

const count = (s) => Number((new RegExp(`^ℹ ${s} (\\d+)`, 'm').exec(done.find((d) => d.name === 'test').out) || [])[1] || 0);
const debt = {};
for (const rules of Object.values(JSON.parse(readFileSync(new URL('../eslint-suppressions.json', import.meta.url), 'utf8')))) for (const [rule, { count: n }] of Object.entries(rules)) debt[rule] = (debt[rule] || 0) + n;
const gaps = (done.find((d) => d.name === 'mutants') || { out: '' }).out.split('\n').filter((l) => l.startsWith('known gap')).map((l) => `- ${l.slice(11)}`);
const todo = [...new Set([...done.find((d) => d.name === 'test').out.matchAll(/^✖ (.*?) \([\d.]+ms\) # (.*)$/gm)].map((m) => `- ${m[1]} — ${m[2]}`))];
const mutants = /^mutants: .*$/m.exec((done.find((d) => d.name === 'mutants') || { out: '' }).out);
const ok = done.every((d) => d.ok), dirty = git('status', '--porcelain');
const report = [
  `# ${ok ? 'PASS' : 'FAIL'} — copse2 ${git('rev-parse', '--short', 'HEAD')}${dirty ? ' + uncommitted changes' : ''}`, '',
  `${git('log', '-1', '--format=%s')} · node ${process.version} · ${((Date.now() - t0) / 1000).toFixed(0)}s · ${new Date().toISOString()}`, '',
  '| check | result | time | what green means |', '|---|---|---|---|',
  ...done.map((d) => `| ${d.name} | ${d.ok ? 'ok' : '**FAIL**'} | ${d.s}s | ${d.proves} |`), '',
  `Tests: ${count('pass')} passed, ${count('fail')} failed, ${count('skipped')} skipped.${mutants ? ` M${mutants[0].slice(1)}.` : ` Mutants: not run (${fast ? '--fast' : 'something above is red'}).`}`,
  `Lint debt still allowed: ${Object.entries(debt).map(([r, n]) => `${r} ${n}`).join(', ') || 'none'}.`, '',
  ...(gaps.length ? ['Known gaps — broken on purpose, noticed by nothing:', ...gaps, ''] : []),
  ...(todo.length ? ['Known bugs — a test describes them, nobody has fixed them:', ...todo, ''] : []),
  '**Not covered here:** anything that needs a real Chrome or a real game. Say which rows of docs/QUALITY.md "By hand" you did, and what you saw.', '',
  ...done.filter((d) => !d.ok).flatMap((d) => [`## ${d.name}`, '```', d.out.trim().split('\n').slice(-60).join('\n'), '```', '']),
].join('\n');
mkdirSync(new URL('../.check/', import.meta.url), { recursive: true });
writeFileSync(new URL('../.check/report.md', import.meta.url), report);
console.log(`\n${report}`);
process.exit(ok ? 0 : 1);
