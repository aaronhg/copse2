// The guard every `npm test` process is started with (checks/no-chrome.mjs) really is on, and really refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';

test('no-chrome: this process and the node processes it starts can neither launch a browser nor connect to one', async () => {
  assert.ok(globalThis[Symbol.for('copse.no-chrome')], 'run the tests with `npm test` — bare `node --test` has no guard');
  const puppeteer = (await import('puppeteer-core')).default;
  const refused = (e) => /no-chrome/.test(`${e.message} ${e.cause && e.cause.message}`);
  await assert.rejects(async () => puppeteer.launch({ executablePath: '/bin/ls' }), refused);
  await assert.rejects(async () => { await fetch('http://127.0.0.1:59999/json/version'); }, refused);
  assert.throws(() => execSync('true'), refused);
  const p = spawn(process.execPath, ['-e', "import('node:child_process').then((c) => { try { c.spawn('/nonexistent/chrome'); } catch (e) { console.log(e.code); } })"]);
  let out = ''; p.stdout.on('data', (d) => { out += d; }); await new Promise((res) => p.on('close', res));
  assert.equal(out.trim(), 'ERR_NO_CHROME');
});

test('no-chrome: the profiles of whoever runs the tests are not loaded into them', async () => {
  const { resolveProfiles } = await import('../src/drivers/puppeteer.js');
  assert.deepEqual(await resolveProfiles(), []);   // says something only on a machine that has a copse.profiles.mjs
});
