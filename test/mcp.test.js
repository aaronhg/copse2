// MCP server — the hand-rolled JSON-RPC dispatcher tested over a FAKE Driver (no browser,
// no real MCP client). Mirrors the zero-engine posture of the other tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher } from '../src/mcp/server.js';
import { TOOLS, TOOLS_BY_NAME, FAMILY, HEADLINE } from '../src/mcp/tools.js';

// A fake copse2 Driver that records calls and returns plausible shapes.
function fakeCp() {
  return {
    calls: [],
    closed: false,
    lastEnter: { status: 'done', fired: ['clickToPlay'], took: 1800 },
    reload(o) { this.calls.push(['reload', o]); return { ok: true, reloaded: true, url: 'http://localhost:7456/', relevantNodes: 29, buttons: 14, enter: { status: 'done', fired: [] } }; },
    async eval(expr, o) { this.calls.push(['eval', expr, o]); return { ok: true, value: expr === 'state()' ? 'idle' : { name: 'game', children: 2 } }; },
    async help() { this.calls.push(['help']); return { profile: 'puremvc-app', available: ['puremvc-app'], helpers: [{ name: 'state', sig: 'state()', doc: '', check: { ok: true, value: '"idle"' } }], builtins: [], enter: { done: "state() === 'idle'", steps: ['clickToPlay'], last: null } }; },
    logs(arg = 0) {
      this.calls.push(['logs', arg]);
      const o = typeof arg === 'number' ? { since: arg } : (arg || {});
      let out = [{ level: 'error', text: 'boom 500' }, { level: 'log', text: 'ok' }].slice(o.since || 0);
      if (o.level) out = out.filter((l) => l.level === o.level);
      if (o.grep) out = out.filter((l) => new RegExp(o.grep, 'i').test(l.text));
      if (o.tail) out = out.slice(-o.tail);
      return out;
    },
    inputClick(t, o) { this.calls.push(['inputClick', t, o]); return { ok: true, x: 740, y: 50, via: t.css ? 'css' : t.node ? 'node' : 'at', hit: 'button#ok' }; },
    inputTouch(t, o) { this.calls.push(['inputTouch', t, o]); return { ok: true, x: 1, y: 2, via: 'at', hit: 'canvas' }; },
    inputKey(k, o) { this.calls.push(['inputKey', k, o]); return { ok: true, key: k }; },
    viewport(o) { this.calls.push(['viewport', o]); return { ok: true, width: o.width || 800, height: o.height || 600 }; },
    screenshot(o = {}) { this.calls.push(['screenshot', o]); return o.path ? { ok: true, path: o.path, clipped: false } : { base64: 'AAAA', mimeType: 'image/png', clipped: !!o.selector }; },
    close() { this.closed = true; },
  };
}
const call = (handle, name, args = {}, id = 1) => handle({ id, method: 'tools/call', params: { name, arguments: args } });
const body = (r) => JSON.parse(r.result.content[0].text);

test('tools registry: exactly the slim surface — session + eval + real input + observe + script', () => {
  for (const t of TOOLS) {
    assert.equal(typeof t.name, 'string');
    assert.equal(typeof t.description, 'string');
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(typeof t.run, 'function');
  }
  assert.deepEqual(TOOLS.map((t) => t.name).sort(),
    ['close', 'connect', 'dump_script', 'eval', 'input_click', 'input_key', 'input_touch', 'list_tabs', 'logs', 'reload', 'run_script', 'screenshot', 'viewport']);
  assert.equal(TOOLS_BY_NAME.get('eval').name, 'eval');
  // web mode is reachable from the tool surface (connect engine:'none' → eval defaults to the top page)
  assert.ok(TOOLS_BY_NAME.get('connect').inputSchema.properties.engine.enum.includes('none'));
  // the removed families stay removed — the interface is eval + the profile's helpers now
  for (const gone of ['press', 'get', 'call', 'snapshot', 'orient', 'watch', 'pm_get', 'register_framework', 'click_surface', 'break_at']) {
    assert.equal(TOOLS_BY_NAME.has(gone), false, `${gone} should be gone`);
  }
});

test('eval\'s description points at the interface card, not at any one framework', () => {
  const d = TOOLS_BY_NAME.get('eval').description;
  assert.match(d, /help\(\)/);
  assert.match(d, /interface/);
  assert.doesNotMatch(d, /puremvc|AppDataProxy|pm_get/i);
});

test('initialize → serverInfo copse2 + tools capability; ping → {}', async () => {
  const handle = createDispatcher({ cp: null });
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'copse2');
  assert.ok(init.result.capabilities.tools);
  assert.equal(typeof init.result.protocolVersion, 'string');
  assert.deepEqual((await handle({ id: 2, method: 'ping' })).result, {});
});

test('every tool has a family; tools/list is family-tagged, grouped, headline-first', async () => {
  for (const t of TOOLS) assert.ok(FAMILY[t.name], `tool ${t.name} has no family`);
  const heads = {};
  for (const t of TOOLS) if (HEADLINE.has(t.name)) heads[FAMILY[t.name]] = (heads[FAMILY[t.name]] || 0) + 1;
  for (const f of Object.keys(heads)) assert.equal(heads[f], 1, `family ${f} must have at most one headline`);
  const tools = (await createDispatcher({ cp: null })({ id: 1, method: 'tools/list' })).result.tools;
  assert.equal(tools.length, TOOLS.length);
  assert.ok(tools.find((t) => t.name === 'eval').description.startsWith('[drive ★] '));
  assert.ok(tools.find((t) => t.name === 'logs').description.startsWith('[observe] '));
  assert.equal(tools[0].name, 'connect', 'the session headline leads');
  const fams = tools.map((t) => FAMILY[t.name]);
  assert.ok(fams.lastIndexOf('session') < fams.indexOf('drive'), 'families are contiguous & ordered');
});

test('a tool error carries the driver error class into the TEXT an agent reads', async () => {
  // An MCP client only ever sees text, so the class has to be in the string, ahead of the prose.
  // `copse: true` is the brand errClass gates on — an unbranded error must contribute NO class at all.
  const boom = (props) => ({ eval: async () => { throw Object.assign(new Error('still booting'), props); } });
  const rec = await call(createDispatcher({ cp: boom({ copse: true, recoverable: true, code: 'init-pending' }) }), 'eval', { expr: 'x' });
  assert.equal(rec.result.isError, true);
  assert.match(rec.result.content[0].text, /\[recoverable\]/);
  assert.match(rec.result.content[0].text, /\[init-pending\]/);
  assert.match(rec.result.content[0].text, /still booting/);
  const hard = await call(createDispatcher({ cp: boom({ copse: true, recoverable: false, code: 'op-timeout' }) }), 'eval', { expr: 'x' });
  assert.doesNotMatch(hard.result.content[0].text, /\[recoverable\]/);
  assert.match(hard.result.content[0].text, /\[op-timeout\]/);
  assert.equal((await call(createDispatcher({ cp: boom({}) }), 'eval', { expr: 'x' })).result.content[0].text, '✗ still booting');
  const errno = await call(createDispatcher({ cp: boom({ code: 'ECONNREFUSED' }) }), 'eval', { expr: 'x' });
  assert.equal(errno.result.content[0].text, '✗ still booting');
});

test('eval / reload / logs dispatch to the Driver and wrap the result as MCP text content', async () => {
  const cp = fakeCp();
  const handle = createDispatcher({ cp });
  const ev = await call(handle, 'eval', { expr: 'state()' });
  assert.deepEqual(cp.calls.at(-1), ['eval', 'state()', {}]);
  assert.deepEqual(body(ev), { ok: true, value: 'idle' });
  await call(handle, 'eval', { expr: 'await until("state()===\'idle\'")', timeout: '90s' });
  assert.deepEqual(cp.calls.at(-1)[2], { timeout: '90s' });
  await call(handle, 'eval', { expr: "rect('#confirm')", frame: 'top' });
  assert.deepEqual(cp.calls.at(-1)[2], { frame: 'top' }, 'frame passes through to the driver');

  const rl = await call(handle, 'reload');
  assert.deepEqual(cp.calls.at(-1), ['reload', {}]);
  assert.equal(body(rl).enter.status, 'done');
  await call(handle, 'reload', { waitUntil: 'networkidle0', enter: false });
  assert.deepEqual(cp.calls.at(-1), ['reload', { waitUntil: 'networkidle0', enter: false }]);
  await call(handle, 'reload', { preboot: { lang: 'window.forced = "en"' } });
  assert.deepEqual(cp.calls.at(-1), ['reload', { preboot: { lang: 'window.forced = "en"' } }], 'reload({preboot}) passes the one-off scripts through');

  const lg = await call(handle, 'logs', { since: 1 });
  assert.deepEqual(cp.calls.at(-1), ['logs', { since: 1 }]);
  assert.deepEqual(body(lg), [{ level: 'log', text: 'ok' }]);
  assert.deepEqual(body(await call(handle, 'logs', { grep: '500', level: 'error' })), [{ level: 'error', text: 'boom 500' }]);
});

test('screenshot returns an MCP image block inline, or a path when written to disk', async () => {
  const handle = createDispatcher({ cp: fakeCp() });
  const img = await call(handle, 'screenshot');
  assert.equal(img.result.content[0].type, 'image');
  assert.equal(img.result.content[0].data, 'AAAA');
  const toDisk = await call(handle, 'screenshot', { path: '/tmp/shot.png' });
  assert.equal(toDisk.result.content[0].type, 'text');
  assert.equal(body(toDisk).path, '/tmp/shot.png');
});

test('tools/call: unknown tool → JSON-RPC error; no open session → isError tool result', async () => {
  const bad = await call(createDispatcher({ cp: fakeCp() }), 'nope');
  assert.equal(bad.error.code, -32602);
  const r = await call(createDispatcher({ cp: null }), 'eval', { expr: '1' });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /no open game/);
});

test('close tool tears down the session; notifications get no reply; unknown method errors', async () => {
  const cp = fakeCp();
  const state = { cp };
  const handle = createDispatcher(state);
  const closed = await call(handle, 'close');
  assert.equal(cp.closed, true);
  assert.equal(state.cp, null);
  assert.equal(body(closed).ok, true);
  assert.equal(await handle({ method: 'notifications/initialized' }), null);
  assert.equal((await handle({ id: 11, method: 'frobnicate' })).error.code, -32601);
});

test('recording: evals land in state.history as steps+observed; dump_script exports; reset clears', async () => {
  const state = { cp: fakeCp() };
  const handle = createDispatcher(state);
  await call(handle, 'eval', { expr: 'state()' });
  await call(handle, 'eval', { expr: 'act()', timeout: '30s' });
  await call(handle, 'eval', { expr: "okBtn()", frame: 'top' });
  await call(handle, 'logs');                                       // observation: NOT recorded
  await call(handle, 'screenshot');                                 // observation: NOT recorded
  const dump = body(await call(handle, 'dump_script', { name: 'flow', reset: true }));
  assert.equal(dump.name, 'flow');
  assert.equal(dump.steps.length, 3);
  assert.equal(dump.steps[2].frame, 'top', 'a top-frame eval freezes with its frame');
  assert.deepEqual({ ...dump.steps[0], observed: undefined }, { op: 'eval', expr: 'state()', observed: undefined });
  assert.deepEqual(dump.steps[0].observed, { ok: true, value: 'idle' });
  assert.equal(dump.steps[1].timeout, '30s');                       // a long step freezes with its budget
  assert.equal(state.history.length, 0);
});

test('run_script replays a frozen script over the live session and returns the runner result', async () => {
  const handle = createDispatcher({ cp: fakeCp() });
  const green = body(await call(handle, 'run_script', { script: { name: 's', steps: [
    { op: 'eval', expr: 'state()', expect: { value: 'idle' } },
    { op: 'sleep', ms: 1 },
    { op: 'eval', expr: 'act()' },
  ] } }));
  assert.equal(green.pass, true);
  assert.equal(green.steps.length, 3);
  const red = body(await call(handle, 'run_script', { script: { steps: [{ op: 'eval', expr: 'state()', expect: { value: 'paused' } }] } }));
  assert.equal(red.pass, false);
  assert.equal(red.failedAt, 0);
  assert.equal(red.steps[0].mismatch.path, 'value');
});

test('list_tabs needs no session (it inspects a browser without attaching)', () => {
  assert.deepEqual(TOOLS_BY_NAME.get('list_tabs').inputSchema.required, ['browserURL']);
});

test('real input tools: targets + options pass through; they are recorded as replayable steps; the rule is in the text', async () => {
  const state = { cp: fakeCp() }; const handle = createDispatcher(state); const cp = state.cp;
  await call(handle, 'input_click', { css: '#ok', frame: 'top', holdMs: 300, button: 'right' });
  assert.deepEqual(cp.calls.at(-1), ['inputClick', { css: '#ok', frame: 'top' }, { button: 'right', holdMs: 300 }]);
  await call(handle, 'input_touch', { node: 'Canvas/Btn' });
  assert.deepEqual(cp.calls.at(-1), ['inputTouch', { node: 'Canvas/Btn' }, {}]);
  await call(handle, 'input_key', { key: 'Space', holdMs: 50 });
  assert.deepEqual(cp.calls.at(-1), ['inputKey', 'Space', { holdMs: 50 }]);
  await call(handle, 'viewport', { width: 1600, height: 900 });
  assert.deepEqual(cp.calls.at(-1), ['viewport', { width: 1600, height: 900 }]);
  await call(handle, 'screenshot', { node: 'Canvas/Btn', path: '/tmp/x.png' });
  assert.deepEqual(cp.calls.at(-1), ['screenshot', { node: 'Canvas/Btn', path: '/tmp/x.png' }]);
  const dump = body(await call(handle, 'dump_script', {}));
  assert.deepEqual(dump.steps.map((st) => st.op), ['input.click', 'input.touch', 'input.key', 'viewport']);
  assert.deepEqual({ ...dump.steps[0], observed: undefined }, { op: 'input.click', css: '#ok', frame: 'top', button: 'right', holdMs: 300, observed: undefined });
  const d = TOOLS_BY_NAME.get('input_click').description;
  assert.match(d, /synthTap\(\)/); assert.match(d, /isTrusted/); assert.match(d, /press\(\)/);
  assert.match(TOOLS_BY_NAME.get('eval').description, /synthTap/);
  assert.doesNotMatch(TOOLS_BY_NAME.get('eval').description, /\btap\(/, 'no bare tap() left');
});

// engine:'none' (web mode) has to clear connect's option validation and skip the bundle read — both happen
// BEFORE a browser exists, so this is checkable without one: it gets as far as the attach guard and no further.
test("driver connect: engine 'none' passes validation and needs no inject bundle; an unknown engine is refused", async () => {
  const { connect } = await import('../src/drivers/puppeteer.js');
  await assert.rejects(connect('', { engine: 'none', attach: true, bundlePath: '/nonexistent/bundle.js' }), /attach mode needs browserURL/);
  await assert.rejects(connect('', { engine: 'bogus' }), /unknown engine "bogus" — expected 'cocos', 'pixi', 'auto' or 'none'/);
});
