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

test('MCP: a required argument that is not there is named — eval() without expr used to answer ok', async () => {
  const handle = createDispatcher({ cp: { eval: () => assert.fail('it ran') } });
  for (const args of [{}, null, { expr: '' }, { timeout: '5s' }]) {
    const { result } = await handle({ id: 1, method: 'tools/call', params: { name: 'eval', arguments: args } });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /\[bad-arg\] eval needs `expr`/);
  }
});

test('MCP run_script: says so when the game was never entered, and runs all the same', async () => {
  const run = async (more) => { const { result } = await createDispatcher({ cp: { eval: async () => ({ ok: true }), ...more } })({ id: 1, method: 'tools/call', params: { name: 'run_script', arguments: { script: { steps: [{ op: 'eval', expr: '1' }] } } } }); return JSON.parse(result.content[0].text); };
  assert.deepEqual((({ pass, enter }) => [pass, enter.status])(await run({ lastEnter: { status: 'timeout' } })), [true, 'timeout']);
  assert.equal((await run({ stalled: true, lastEnter: null })).enter.status, 'not-run'); assert.equal((await run({ lastEnter: { status: 'done' } })).enter, undefined);
});

test('MCP: a call that may have happened is never tagged as safe to repeat', async () => {
  const says = async (code) => (await createDispatcher({ cp: { eval: async () => { throw Object.assign(new Error('x'), { copse: true, recoverable: true, code }); } } })({ id: 1, method: 'tools/call', params: { name: 'eval', arguments: { expr: '1' } } })).result.content[0].text;
  const r = JSON.parse((await createDispatcher({ cp: { eval: async () => { throw Object.assign(new Error('x'), { copse: true, recoverable: true, code: 'interrupted' }); } } })({ id: 1, method: 'tools/call', params: { name: 'run_script', arguments: { script: { steps: [{ op: 'eval', expr: '1' }] } } } })).result.content[0].text);
  assert.equal(r.steps[0].result.recoverable, undefined, 'nor in a script');
  assert.equal(await says('interrupted'), '✗ [interrupted] x'); assert.equal(await says('init-pending'), '✗ [recoverable] [init-pending] x');
});
