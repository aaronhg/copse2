// `copse2 mcp` as a client has it: a process, one JSON message per line, and a browser that must be gone at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/process.mjs';

const GAME = { url: 'http://game.test/' };
const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
/** Send all of it at once, close stdin when the last answer is there (or after `leave` ms). */
async function talk(messages, { args = [], leave, ...fake } = {}) {
  const s = start(['mcp', ...args], fake), at = [];
  const lines = () => s.r.out.split('\n').filter(Boolean);
  s.p.stdout.on('data', () => { while (at.length < lines().length) at.push(performance.now()); if (leave == null && lines().length >= messages.length) s.p.stdin.end(); });
  const t0 = performance.now();
  messages.forEach((m, i) => s.p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...m })}\n`));
  if (leave != null) setTimeout(() => s.p.stdin.end(), leave);
  const r = await s.done, count = (w) => (r.err.match(new RegExp(`FAKE ${w}`, 'g')) || []).length;
  return { ...r, at: at.map((t) => t - t0), answers: lines().map((l) => JSON.parse(l)), launched: count('launch'), closed: count('closed') };
}
const text = (a) => a.result.content[0].text;

test('mcp: calls run one after the other, nothing but answers is on stdout, and the browser is closed at the end', async () => {
  const r = await talk([call('connect', GAME), call('eval', { expr: 'await sleep(200); window.z = 1; return "first"' }), call('eval', { expr: 'typeof z' })], { chatter: 'something a library prints' });
  assert.deepEqual(r.answers.map((a) => a.id), [1, 2, 3]);
  assert.equal(JSON.parse(text(r.answers[1])).value, 'first'); assert.equal(JSON.parse(text(r.answers[2])).value, 'number', 'the second eval saw what the first one did');
  assert.match(r.err, /something a library prints/); assert.deepEqual([r.code, r.launched, r.closed], [0, 1, 1]);
});

test('mcp <url>: the handshake does not wait for the game, a tool does, and no browser is left behind', async () => {
  const [used, again, left] = await Promise.all([
    talk([{ method: 'initialize' }, call('eval', { expr: '1+1' })], { args: [GAME.url], launchMs: 1500 }),
    talk([call('connect', GAME)], { args: [GAME.url], launchMs: 300 }),
    talk([{ method: 'ping' }], { args: [GAME.url], launchMs: 500, leave: 100 }),
  ]);
  assert.ok(used.at[1] - used.at[0] > 700, `initialize was answered with the game (${used.at.map(Math.round)}ms)`); assert.equal(JSON.parse(text(used.answers[1])).value, 2);
  for (const r of [used, again, left]) assert.equal(r.closed, r.launched, r.err);
});

test('mcp: a client that ends it with a signal leaves no browser either, and a game that did not open is explained', async () => {
  const s = start(['mcp', GAME.url]); await new Promise((r) => setTimeout(r, 900)); s.p.kill('SIGTERM');
  assert.match((await s.done).err, /FAKE closed/);
  const no = await talk([call('eval', { expr: '1' })], { args: [GAME.url, '--profile', 'nope.mjs'] });
  assert.match(text(no.answers[0]), /did not open: .*nope\.mjs/); assert.equal(no.launched, 0);
});
