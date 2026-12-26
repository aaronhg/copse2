// The command as CI sees it: a process, its exit code and its report. A green exit from `run` is what others act on
// without looking, so every way it could be green for nothing has a case here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copse2, start } from './helpers/process.mjs';

const URL_ = 'http://game.test/', T = mkdtempSync(join(tmpdir(), 'copse-cli-'));
process.on('exit', () => rmSync(T, { recursive: true, force: true }));
const file = (name, body) => { const p = join(T, name); writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body)); return p; };
const is = (expr, value, more = {}) => ({ op: 'eval', expr, expect: { value }, ...more });
const script = (...steps) => JSON.stringify({ steps });
const suite = (scripts) => { const d = mkdtempSync(join(T, 'suite-')); for (const [n, s] of Object.entries(scripts)) writeFileSync(join(d, `${n}.json`), s); return d; };
/** A gate nobody gets through; each try says so on the console. */
const STUCK = file('stuck.mjs', "export default [{ kind: 'stuck', enter: { done: 'false', steps: [{ name: 'gate', when: 'true', do: 'console.error(\"TAPPED\")' }], timeout: 300, interval: 100 } }];");
const par = { concurrency: 4 };

test('run: the exit code is the verdict', par, async (t) => {
  await Promise.all([
    t.test('one script', async () => {
      const [ok, bad] = await Promise.all([copse2(['run', URL_, script(is('1+1', 2))]), copse2(['run', URL_, script(is('1+1', 3))])]);
      assert.equal(ok.code, 0, ok.err); assert.equal(JSON.parse(ok.out).pass, true); assert.match(ok.err, /FAKE closed/);
      assert.equal(bad.code, 1); assert.equal(JSON.parse(bad.out).failedAt, 0); assert.match(bad.err, /FAKE closed/, 'the browser is closed after a failure too');
    }),
    t.test('a directory: every script runs, one failure fails it, and the JUnit file says which', async () => {
      const xml = join(T, 'out/r.xml'), good = script(is('1', 1)), dir = suite({ a: good, b: script(is('1', 2)), c: good });
      const [bad, ok] = await Promise.all([copse2(['run', URL_, dir, '--junit', xml]), copse2(['run', URL_, suite({ a: good, b: good })])]);
      assert.equal(bad.code, 1); assert.match(bad.out, /pass {2}a .*\nFAIL {2}b .*\npass {2}c [^]*2\/3 scripts passed/);
      assert.match(readFileSync(xml, 'utf8'), /<testsuites name="copse2" tests="3" failures="1"/);
      assert.equal(ok.code, 0, ok.err); assert.match(ok.out, /2\/2 scripts passed/);
    }),
    t.test('a game that was never entered fails, and says so in every report; --no-enter goes on', async () => {
      const xml = join(T, 'entered.xml'), one = script(is('1', 1)), dir = suite({ a: one, b: one });
      const [single, all, skip] = await Promise.all([copse2(['run', URL_, one, '--profile', STUCK]), copse2(['run', URL_, dir, '--profile', STUCK, '--junit', xml]), copse2(['run', URL_, one, '--profile', STUCK, '--no-enter'])]);
      assert.equal(single.code, 1); const r = JSON.parse(single.out); assert.equal(r.reason, 'not-entered'); assert.match(r.error, /timeout, fired: gate/); assert.deepEqual(r.steps, []);
      assert.equal(all.code, 1); assert.match(all.out, /0\/2 scripts passed/); assert.match(readFileSync(xml, 'utf8'), /failures="2"[^]*never entered/);
      assert.equal(skip.code, 0, skip.out);
    }),
    t.test('a plain web page needs no game', async () => { const r = await copse2(['run', URL_, script(is('1', 1)), '--engine', 'none'], { engineMs: null }); assert.equal(r.code, 0, r.out + r.err); }),
    t.test('an error the game logs while the script only waits', async () => {
      const r = await copse2(['run', URL_, script({ op: 'eval', expr: 'void setTimeout(() => console.error("late"), 60)' }, { op: 'sleep', ms: 250 })]);
      assert.equal(r.code, 1); const o = JSON.parse(r.out); assert.equal(o.failedAt, 1); assert.equal(o.steps[1].gate, 'errors'); assert.equal(o.steps[1].errors[0].text, 'late');
    }),
  ]);
});

test('run: a file that is not there is named before a browser is started', async () => {
  await Promise.all([[['--profile', 'nope.mjs'], /nope\.mjs/], [['--preboot', 'nope.js'], /preboot file not found/]].map(async ([args, says]) => { const r = await copse2(['run', URL_, script(is('1', 1)), ...args]); assert.equal(r.code, 1); assert.match(r.err, says); assert.doesNotMatch(r.err, /FAKE launch/); }));
});

test('eval: ok:false is exit 1; its flags reach the page', par, async (t) => {
  await Promise.all([
    t.test('exit code', async () => {
      const [ok, bad] = await Promise.all([copse2(['eval', URL_, '1+1']), copse2(['eval', URL_, 'nope()'])]);
      assert.equal(ok.code, 0, ok.err); assert.deepEqual(JSON.parse(ok.out), { ok: true, value: 2 });
      assert.equal(bad.code, 1); assert.match(JSON.parse(bad.out).error, /nope is not defined/);
    }),
    t.test('--timeout', async () => { const r = await copse2(['eval', URL_, 'await sleep(6000)', '--timeout', '300']); assert.equal(r.code, 1); assert.ok(r.ms < 5000, `${r.ms}ms`); assert.match(r.err, /didn't return within/); }),
    t.test('--viewport', async () => { const [e, r] = await Promise.all([copse2(['eval', URL_, '1', '--viewport', '800x600']), copse2(['run', URL_, script(is('1', 1)), '--viewport', '800x600'])]); for (const x of [e, r]) assert.match(x.err, /cdp Emulation\.setDeviceMetricsOverride/); }),
  ]);
});

test('input: the button asked for is the one pressed', async () => {
  const r = await copse2(['input', 'click', URL_, '--at', '5,5', '--button', 'right']);
  assert.equal(r.code, 0, r.err); assert.match(r.err, /cdp mouse\.down right/);
  const lost = await Promise.all([copse2(['input', 'click', URL_, '--css', 'x', '--frame', 'nowhere']), copse2(['eval', URL_, '1', '--frame', 'nowhere'])]);
  assert.deepEqual(lost.map((x) => x.code), [1, 1], 'a frame that is not there is not the game frame');
});

test('doctor and scan look: exit 1 without a game, and neither runs the enter recipe', async () => {
  const [ok, empty, scan] = await Promise.all([copse2(['doctor', URL_, '--profile', STUCK]), copse2(['doctor', URL_], { emptyScene: true }), copse2(['scan', URL_, '--profile', STUCK])]);
  assert.equal(ok.code, 0, ok.err); assert.equal(JSON.parse(ok.out).ok, true);
  assert.equal(empty.code, 1); assert.equal(JSON.parse(empty.out).ok, false);
  assert.equal(scan.code, 0, scan.err); assert.match(scan.out, /buttons: [1-9]/);
  for (const x of [ok, scan]) assert.doesNotMatch(x.err, /TAPPED/);
});

test('profiles: a recipe that cannot work is exit 1', async () => {
  const bad = file('bad.mjs', "export default [{ kind: 'b', enter: { done: '(' } }];");
  const [no, yes] = await Promise.all([copse2(['profiles', '--profile', bad]), copse2(['profiles', '--profile', STUCK])]);
  assert.equal(no.code, 1); assert.match(no.out, /b\.enter\.done/);
  assert.equal(yes.code, 0, yes.out);
});

test('ended by a signal: the tab it opened in the user\'s own Chrome is closed', async () => {
  const mine = ['--browser-url', 'http://fake.invalid'], long = script({ op: 'sleep', ms: 9000 });
  const end = async (sig, args, fake) => { const s = start(args, fake); while (!/FAKE connect/.test(s.r.err)) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 400)); s.p.kill(sig); return s.done; };
  const all = await Promise.all([end('SIGINT', ['run', URL_, long, ...mine]), end('SIGTERM', ['run', URL_, long, ...mine], { engineMs: 8000 }), end('SIGHUP', ['mcp', URL_, ...mine]), end('SIGTERM', ['mcp', URL_, ...mine], { engineMs: 8000 })]);
  for (const r of all) assert.match(r.err, /FAKE tab closed/); assert.deepEqual(all.map((r) => r.code), [130, 143, 0, 0]);
});
