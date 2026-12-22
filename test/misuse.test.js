// Calls that can't mean what was written must be refused BEFORE anything happens, and say what to write instead.
// Each case here was really made — by a script or by an agent over MCP — and was accepted in silence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';
import { createDispatcher } from '../src/mcp/server.js';

test('connect: a call that names no page is refused before any browser is started', async () => {
  const puppeteer = (await import('puppeteer-core')).default; let started = 0;
  const restore = await usePuppeteerFake(makeFakeChrome({ engineMs: null }));
  puppeteer.launch = puppeteer.connect = async () => { started++; throw new Error('a browser was started'); };
  try {
    const attach = { attach: true, browserURL: 'http://fake.invalid', match: 'game', engine: 'none' };
    await assert.rejects(() => connect(/** @type {any} */ (attach)), (e) => { assert.equal(e.code, 'bad-arg'); assert.match(e.message, /connect\(null, \{attach:true/); return true; });
    for (const url of [undefined, '', 'game.test/play', 'localhost:7456']) {
      await assert.rejects(() => connect(url, { engine: 'none', match: 'game' }), (e) => { assert.equal(e.code, 'bad-arg'); assert.match(e.message, /attach:true/); return true; }, String(url));
    }
    assert.equal(started, 0);
    await assert.rejects(() => connect(null, attach), /a browser was started/, 'the right form does go on to the browser');
  } finally { restore(); }
});

test('MCP: an argument the tool does not have is named, with the ones it does have — the tool does not run', async () => {
  const ran = []; const cp = { eval: (...a) => { ran.push(a); return { ok: true }; }, reload: (...a) => { ran.push(a); return {}; } };
  const handle = createDispatcher({ cp });
  const call = async (name, args) => (await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  for (const [name, args, wrong, right] of [['eval', { expression: '1' }, 'expression', 'expr'], ['reload', { wait: true }, 'wait', 'waitUntil'], ['connect', { port: '9222' }, 'port', 'browserURL'], ['connect', { attach: true, tabIndex: '0' }, 'tabIndex', 'pick'], ['logs', { limit: 5 }, 'limit', 'tail']]) {
    const r = await call(name, args), text = r.content[0].text;
    assert.equal(r.isError, true); assert.ok(text.includes(`no argument \`${wrong}\``), text); assert.match(text, new RegExp(`\\b${right}\\b`));
  }
  assert.deepEqual(ran, []);
  assert.equal((await call('eval', { expr: '1' })).isError, undefined);
});
