// What a caller acts on without a second look: which tab, where a click lands, whether an op ran. Each of these could
// be broken with every other test green.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { builtBundle } from './helpers/process.mjs';
import { connect } from '../src/drivers/puppeteer.js';
import { createDispatcher } from '../src/mcp/server.js';

const bundlePath = builtBundle(), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function open(opts = {}, cfg = {}, prepare = (_chrome) => {}) {
  const chrome = makeFakeChrome({ scene: { nodes: 60 }, ...cfg }); prepare(chrome);
  const restore = await usePuppeteerFake(chrome);
  try { return { chrome, cp: await connect(opts.attach ? null : 'http://game.test/', { bundlePath, enter: false, ...opts }) }; } finally { restore(); }
}
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };

test('an uncaught throw during an eval, and an await that is rejected, are on the result', async () => {
  const { chrome, cp } = await open();
  setTimeout(() => chrome.emit('pageerror', new Error('handler blew up')), 30);
  const r = await cp.eval('await sleep(80); return 1');
  assert.deepEqual(r.errors.map((e) => [e.level, e.text]), [['pageerror', 'handler blew up']]);
  const no = await cp.eval('await Promise.reject(new Error("no"))'); assert.deepEqual([no.ok, no.error], [false, 'no']);
});

test('a call reported as timed out before it was sent is never sent later', async () => {
  const { chrome, cp } = await open({ rebootTries: 2 });
  await cp.eval('window.runs = 0'); chrome.cfg.engineMs = 400; await chrome.navigate();
  await assert.rejects(() => cp.eval('window.runs = (window.runs || 0) + 1', { timeout: 100 }), code('reconnecting'));
  await sleep(700);
  assert.equal((await cp.eval('window.runs || 0')).value, 0);
});

test('a press that navigates the page did press: ok stays, only the after-state is lost', async () => {
  const { chrome, cp } = await open({ rebootTries: 0.2 });
  const ref = (await cp.interactive())[0].ref, evaluate = chrome.frame.evaluate; let pressed = false;
  chrome.frame.evaluate = async (fn, ...a) => {
    if (pressed) throw new Error('Execution context was destroyed, most likely because of a navigation.');
    const r = await evaluate(fn, ...a); if (/\.press\(/.test(String(fn))) pressed = true; return r;
  };
  const r = await cp.press(ref);
  assert.equal(r.ok, true); assert.equal(r.observation.lost, true);
});

test('attach: two tabs that match are an error that lists them; pick takes the one asked for', async () => {
  const two = (chrome) => { const other = { ...chrome.page, url: () => 'http://game.test/?second' }; chrome.browser.pages = async () => [chrome.page, other]; };
  const ATTACH = { attach: true, browserURL: 'http://fake.invalid', match: 'game.test' };
  await assert.rejects(() => open(ATTACH, {}, two), (e) => { assert.match(e.message, /\[1\].*\?second/s); return code('ambiguous-tab')(e); });
  const { cp } = await open({ ...ATTACH, pick: 1 }, {}, two); assert.equal(cp.attachedTab.url, 'http://game.test/?second');
});

test('MCP connect: replaces the session (closing it) and its recording, and passes on attach, enter and what it found', async () => {
  const chrome = makeFakeChrome({ scene: { nodes: 60 } }), restore = await usePuppeteerFake(chrome); let closed = 0, attached = 0;
  chrome.browser.close = async () => { closed++; }; chrome.browser.disconnect = () => { attached++; };
  const gate = { kind: 'g', enter: { done: 'window.t', steps: [{ name: 'tap', when: 'true', do: 'window.t = 1' }], interval: 20 } };
  const state = { cp: null, connectOpts: { bundlePath, bootTries: 0.2, profiles: [gate] } }, handle = createDispatcher(state);
  const call = async (name, args) => { const r = await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }); const t = r.result.content[0].text; return r.result.isError ? t : JSON.parse(t); };
  try {
    const url = 'http://game.test/', far = { attach: true, browserURL: 'http://fake.invalid', match: 'game' };
    assert.equal((await call('connect', { url })).enter.status, 'done'); await call('eval', { expr: '1' });
    assert.equal((await call('connect', { url, enter: false })).enter, undefined); assert.equal(closed, 1, 'the first browser was given back');
    assert.deepEqual((await call('dump_script', {})).steps, [], 'a new session records from nothing');
    assert.equal((await call('connect', far)).attached, true); assert.equal(closed, 2);
    assert.equal((await call('connect', { url })).attached, false, 'the attach before it is not remembered'); await call('connect', far);
    await call('close', {}); assert.deepEqual([closed, attached], [3, 2], 'an attached Chrome stays open');
    chrome.cfg.engineMs = null; await chrome.navigate();
    const none = await call('connect', far); assert.deepEqual([none.ok, none.installed], [false, false], JSON.stringify(none));
  } finally { restore(); }
});

test('connect: a recipe that cannot work is reported as enter error', async () => {
  const { cp } = await open({ enter: true, profiles: [{ kind: 'k', enter: { done: 'false', steps: [{ name: 's', do: '1' }] } }] });
  assert.equal(cp.lastEnter.status, 'error'); assert.match(cp.lastEnter.error, /k\.enter\.s/);
});

test('an eval that acts and then fails to parse something ran once; call() passes its arguments one by one', async () => {
  const { cp } = await open();
  const r = await cp.eval("window.n = (window.n || 0) + 1; JSON.parse('oops')"); assert.equal(r.ok, false); assert.equal((await cp.eval('n')).value, 1);
  await cp.eval("find('Canvas').components.push(Object.assign(new cc.Label('x'), { setSize(...a) { window.size = a; } })), 1");
  await cp.call('Canvas:Label.setSize', 50, 3); assert.deepEqual((await cp.eval('size')).value, [50, 3]);
});

test('a call that was sent on its second try and lost to a reload may have happened: interrupted, not "retry"', async () => {
  const { chrome, cp } = await open(), evaluate = chrome.frame.evaluate; let n = 0;
  chrome.frame.evaluate = (fn, ...a) => {
    if (!/holderKey/.test(String(fn))) return evaluate(fn, ...a);
    if (++n === 1) throw new Error('Attempted to use detached Frame');
    return evaluate(fn, ...a).then(() => { throw new Error('Execution context was destroyed'); });
  };
  await assert.rejects(() => cp.eval('1'), code('interrupted')); assert.equal(n, 2);
});

test('logs: `since` finds what is new after the log is full, and `tail` counts what the filter left', async () => {
  const { chrome, cp } = await open({ maxLogs: 5 }), log = (type, text) => chrome.emit('console', { type: () => type, text: () => text, location: () => ({}), args: () => [] });
  log('warn', 'payment failed'); for (let i = 0; i < 4; i++) log('log', 'tick');
  assert.deepEqual(cp.logs({ level: 'warn', tail: 2 }).map((l) => l.text), ['payment failed']);
  const next = cp.logs().at(-1).i + 1; log('log', 'new'); assert.deepEqual(cp.logs({ since: next }).map((l) => l.text), ['new']);
});
