// Looking for the engine must not stop the game from loading it. SystemJS keeps a failed import for good, so one
// import('cc') made too early by the probe was enough to keep a slow-loading game from ever booting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';

const bundlePath = join(mkdtempSync(join(tmpdir(), 'copse-probe-')), 'inject.js');
buildSync({ entryPoints: [new URL('../src/cocos/inject.js', import.meta.url).pathname], bundle: true, minify: true, format: 'iife', outfile: bundlePath, logLevel: 'silent' });

/** A page whose engine scripts arrive after `ms`; importing 'cc' before that poisons it, as SystemJS does. */
const slowPage = (ms, { hasGet, globalCC = true }) => (w) => {
  const boot = { ready: false, failed: false, imports: 0 }; w.boot = boot; w.document.readyState = 'loading';
  const real = w.cc; w.cc = undefined;   // the fake page starts with its engine up: take it away until its scripts are in
  w.System = {
    resolve: (id) => id,
    import: async () => { boot.imports++; if (!boot.ready) boot.failed = true; if (boot.failed) throw new Error('SystemJS Error#3'); return { default: real }; },
    ...(hasGet ? { get: () => (boot.ready && !boot.failed ? { default: real } : null) } : {}),
  };
  setTimeout(() => { boot.ready = true; w.document.readyState = 'complete'; if (globalCC && !boot.failed) w.cc = { director: real.director, game: real.game, Node: real.Node, legacy: true }; }, ms);
};
async function open(cfg) {
  const chrome = makeFakeChrome({ onDocument: slowPage(300, cfg) }); const restore = await usePuppeteerFake(chrome);
  try {
    const cp = await connect(null, { bundlePath, attach: true, browserURL: 'http://fake.invalid', match: 'game', enter: false, bootTries: 3 });
    const out = { installed: cp.installed, boot: await cp.page.evaluate(() => ({ failed: window.boot.failed, imports: window.boot.imports })) };
    await cp.close(); return out;
  } finally { restore(); }
}

test('probe: a page still loading its engine is only looked at, and boots', async () => {
  assert.deepEqual(await open({ hasGet: true }), { installed: true, boot: { failed: false, imports: 0 } });
});
test('probe: an engine that is not on window is found in SystemJS without importing it', async () => {
  assert.deepEqual(await open({ hasGet: true, globalCC: false }), { installed: true, boot: { failed: false, imports: 0 } });
});
test('probe: a SystemJS without get() is asked to import only once the page is complete', async () => {
  const { installed, boot } = await open({ hasGet: false, globalCC: false });   // a build that keeps cc off window: import is the only way in
  assert.equal(installed, true); assert.equal(boot.failed, false); assert.ok(boot.imports > 0);
});

test('probe: `cc` is the whole engine module, not the legacy object the page has on window', async () => {
  const chrome = makeFakeChrome({ onDocument: slowPage(100, { hasGet: true }) }); const restore = await usePuppeteerFake(chrome);
  try {
    const cp = await connect(null, { bundlePath, attach: true, browserURL: 'http://fake.invalid', match: 'game', enter: false });
    assert.deepEqual((await cp.eval('!!cc.legacy')).value, false); await cp.close();
  } finally { restore(); }
});
