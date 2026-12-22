// Whose browser is it? copse2 may close what it opened, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeChrome, usePuppeteerFake } from './helpers/fake-chrome.mjs';
import { connect } from '../src/drivers/puppeteer.js';

/** A fake Chrome that records what was done to it. `goto` fails when `broken`. */
async function open(opts, { broken = false } = {}) {
  const chrome = makeFakeChrome({ engineMs: null }), done = [];
  Object.assign(chrome.browser, { close: async () => { done.push('browser closed'); }, disconnect: () => { done.push('disconnected'); } });
  Object.assign(chrome.page, { close: async () => { done.push('tab closed'); } });
  if (broken) chrome.page.goto = async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); };
  const restore = await usePuppeteerFake(chrome);
  try { const cp = await connect('http://game.test/', { engine: 'none', ...opts }); await cp.close(); } catch (e) { if (!broken) throw e; } finally { restore(); }
  return done;
}
const REMOTE = { browserURL: 'http://fake.invalid' };

test('close: a Chrome copse2 launched is closed; a tab it attached to is left open', async () => {
  assert.deepEqual(await open({}), ['browser closed']);
  assert.deepEqual(await open({}, { broken: true }), ['browser closed'], 'also when connect fails');
  assert.deepEqual(await open({ ...REMOTE, attach: true, match: 'game' }), ['disconnected']);
});

test('close: a new tab opened in somebody else\'s Chrome is closed — the Chrome is not', async () => {
  assert.deepEqual(await open(REMOTE), ['tab closed', 'disconnected']);
  assert.deepEqual(await open(REMOTE, { broken: true }), ['tab closed', 'disconnected']);
});

test('l2-attach: what the L2 tests do to "their" browser only reaches the tabs they opened', async () => {
  const puppeteer = (await import('puppeteer-core')).default, saved = { launch: puppeteer.launch, connect: puppeteer.connect }, realFetch = globalThis.fetch;
  const chrome = makeFakeChrome({ engineMs: null }), asked = []; chrome.browser.close = async () => { asked.push('BROWSER CLOSED'); };
  globalThis.fetch = /** @type {any} */ (async (url) => { asked.push(String(url)); return {}; });
  try {
    await import('./helpers/l2-attach.mjs'); puppeteer.connect = /** @type {any} */ (async () => chrome.browser);
    const page = Object.assign(chrome.page, { createCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: 'MINE' } }), detach: async () => {} }) });
    const b = await puppeteer.launch(); assert.equal(await b.newPage(), page);
    await b.close(); /** @type {any} */ (b.process()).kill();
    assert.deepEqual(asked, ['http://127.0.0.1:9222/json/close/MINE']);
  } finally { Object.assign(puppeteer, saved); globalThis.fetch = realFetch; }
});
