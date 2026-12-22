// Things that come up a moment AFTER the driver first looks. Both waits here could be deleted with the whole suite
// green: in the fake Chrome everything is there at once unless a test makes it late.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';

const built = buildSync({ entryPoints: [new URL('../src/cocos/inject.js', import.meta.url).pathname], bundle: true, format: 'iife', write: false, logLevel: 'silent' }).outputFiles[0].text;
const bundle = (src) => { const f = join(mkdtempSync(join(tmpdir(), 'copse-late-')), 'inject.js'); writeFileSync(f, src); return f; };
async function open(chrome, opts) {
  const restore = await usePuppeteerFake(chrome);
  try { return await connect('http://game.test/', { enter: false, ...opts }); } finally { restore(); }
}

test('late: a bundle that installs itself only after its first poll is waited for', async () => {
  const cp = await open(makeFakeChrome(), { bundlePath: bundle(`void setTimeout(() => {${built}}, 120)`) });
  assert.equal(cp.installed, true);
  assert.deepEqual(await cp.eval('find("Canvas").name'), { ok: true, value: 'Canvas' });
});

test('late: a tab brought up through /json/activate gets a moment before its loop is judged again', async () => {
  const chrome = makeFakeChrome({ fps: 0 });
  const cp = await open(chrome, { bundlePath: bundle(built), attach: true, browserURL: 'http://fake.invalid', match: 'game' });
  const realFetch = globalThis.fetch; const asked = [];
  globalThis.fetch = /** @type {any} */ (async (url) => { asked.push(String(url)); const from = Date.now() + 750; chrome.win.cc.director.getTotalFrames = () => Math.max(0, Date.now() - from); return {}; });
  try { assert.deepEqual(await cp.wake(), { hidden: false, advancing: true, activated: true }); } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(asked, ['http://fake.invalid/json/activate/T1']);
});
