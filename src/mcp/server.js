// @ts-check
// Hand-rolled MCP server — JSON-RPC 2.0 over stdio (newline-delimited), NO new runtime
// deps, matching coir's no-dependency ethos. Holds ONE live browser session (a copse2 Driver
// from connect()): the `connect` tool establishes it, the read/act tools use it, `close` /
// stdin-EOF tears it down. The tool surface lives in tools.js — this file is transport +
// the session lifecycle. Launched by `copse2 mcp` (see cli.js). All non-protocol output goes
// to stderr; stdout is reserved for the JSON-RPC stream.
import readline from 'node:readline';
import { readFileSync } from 'node:fs';
import { TOOLS, TOOLS_BY_NAME, FAMILY, FAMILY_ORDER, HEADLINE, familyTag } from './tools.js';
import { errClass } from '../script.js';   // one definition of the driver's error class (see script.js)

const VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { return '?'; } })();
const PROTOCOL_VERSION = '2025-06-18';
const log = (s) => process.stderr.write(`[copse2-mcp] ${s}\n`);

/**
 * Build the JSON-RPC message handler over a session `state` ({ cp, connectOpts }).
 * Pure transport logic (no stdio) so it's unit-testable: returns `{ result }` / `{ error }`
 * to wrap in the JSON-RPC envelope, or `null` for notifications (no reply). Exported for tests.
 * @param {{cp:any, connectOpts?:any, opening?:Promise<any>|null}} state
 */
export function createDispatcher(state) {
  const toolResult = (text, isError) => ({ result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) } });
  return async function handle(msg) {
    switch (msg.method) {
      case 'initialize': {
        const pv = (msg.params && msg.params.protocolVersion) || PROTOCOL_VERSION;
        return { result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: { name: 'copse2', version: VERSION } } };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null; // notifications get no response
      case 'ping':
        return { result: {} };
      case 'tools/list': {
        // Group by family and put each family's ★ headline first, then prefix each description with its
        // family tag — a guided map over the flat list (signposting; see FAMILY in tools.js). Stable within a family.
        const rank = (t) => FAMILY_ORDER.indexOf(FAMILY[t.name]) * 10 + (HEADLINE.has(t.name) ? 0 : 1);
        const sorted = TOOLS.slice().sort((a, b) => rank(a) - rank(b));
        return { result: { tools: sorted.map((t) => ({ name: t.name, description: familyTag(t.name) + t.description, inputSchema: t.inputSchema })) } };
      }
      case 'tools/call': {
        const { name } = msg.params || {}, args = (msg.params && msg.params.arguments) || {};
        const tool = TOOLS_BY_NAME.get(name);
        if (!tool) return { error: { code: -32602, message: `unknown tool: ${name}` } };
        // An argument the tool doesn't have used to be dropped in silence: eval({expression}) evaluated `undefined`,
        // connect({port}) launched a new browser. Name it, and what the tool does take, so the next call is right.
        const takes = Object.keys(tool.inputSchema.properties);
        const extra = Object.keys(args).filter((k) => !takes.includes(k));
        if (extra.length) return toolResult(`✗ [bad-arg] ${name} has no argument ${extra.map((k) => `\`${k}\``).join(', ')} — it takes: ${takes.join(', ') || 'nothing'}`, true);
        const missing = (tool.inputSchema.required || []).filter((k) => args[k] == null || args[k] === '');
        if (missing.length) return toolResult(`✗ [bad-arg] ${name} needs ${missing.map((k) => `\`${k}\``).join(', ')}`, true);
        // `copse2 mcp <url>` is still opening its game: a connect now would open a second browser and lose one of them
        if (state.opening && name !== 'list_tabs') await state.opening;
        /** @type {{data?:any,error?:string,image?:any,recoverable?:boolean,code?:string}} */
        let res;
        try { res = await tool.run(state, args); }
        // Keep the driver's error CLASS, not just its sentence (see the `err` helper in drivers/puppeteer.js).
        catch (e) { res = { error: e instanceof Error ? e.message : String(e), ...errClass(e) }; }
        // A tool error reaches the model as TEXT, so the class has to be in the text or it may as well not
        // exist: `[recoverable]` tells a driving agent "this same call may just work in a moment" without
        // asking it to infer that from prose. The tag is the contract; the sentence is the explanation.
        if (res && res.error) return toolResult(`✗ ${res.recoverable ? '[recoverable] ' : ''}${res.code ? `[${res.code}] ` : ''}${`${res.error}`.replace(/^\s*✗\s*/, '')}`, true);
        // A tool returning `{ image }` (screenshot) emits an MCP image content block so the model
        // actually SEES the pixels — the whole point of pairing a logic state with the screen.
        if (res && res.image) return { result: { content: [{ type: 'image', data: res.image.data, mimeType: res.image.mimeType || 'image/png' }] } };
        return toolResult(JSON.stringify(res.data));
      }
      default:
        return msg.id !== undefined ? { error: { code: -32601, message: `method not found: ${msg.method}` } } : null;
    }
  };
}

/**
 * Run the MCP server on stdio. Optionally pre-opens a game if `url` is given
 * (else the client's `connect` tool chooses). Resolves only on stdin EOF (then exits).
 * @param {{url?:string, connectOpts?:any}} [opts]
 */
export async function startMcpServer({ url, connectOpts } = {}) {
  // stdout is the protocol channel — keep stray output (puppeteer, the inject bundle's
  // readiness logs, a chatty page) off it so it can't corrupt the JSON-RPC stream.
  console.log = console.info = console.debug = (...a) => process.stderr.write(`${a.join(' ')}\n`);

  let undo = async () => {};   // gives back what the last connect opened, also one still under way
  /** @type {{cp:any, connectOpts:any, opening:Promise<any>|null, openError?:string}} */
  const state = { cp: null, connectOpts: { ...connectOpts, onOpen: (giveBack) => { undo = giveBack; } }, opening: null };
  const handle = createDispatcher(state);

  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  // Serialise: one message at a time, so two browser ops never overlap.
  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const s = line.trim(); if (!s) return;
    let msg; try { msg = JSON.parse(s); } catch { return; } // ignore non-JSON noise
    chain = chain
      .then(() => handle(msg))
      .then((out) => { if (out) send({ jsonrpc: '2.0', id: msg.id, ...out }); })
      .catch((e) => { log(`handler error: ${e && e.stack ? e.stack : e}`); });
  });
  const giveBack = async () => { try { await state.opening; if (state.cp) await state.cp.close(); } catch { /* ignore */ } };
  // Some clients end a server with a signal: close what we opened, in the user's own Chrome that is a tab.
  for (const sig of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.once(sig, async () => {
    setTimeout(() => process.exit(0), 3000);   // a Chrome that does not answer must not hold the exit
    try { await undo(); } catch { /* going away */ }
    process.exit(0);
  });
  // On stdin EOF: drain the queue, close the browser, then exit once stdout has flushed.
  rl.on('close', () => {
    chain.finally(async () => {
      await giveBack();
      process.stdout.write('', () => process.exit(0));
    });
  });
  log(`ready — ${TOOLS.length} tools${url ? `, pre-opening ${url}` : ', waiting for connect(url)'}`);

  // `copse2 mcp <url>` convenience: pre-open in the BACKGROUND. Never block here — the
  // `initialize` handshake must respond immediately (launching/attaching a browser can take
  // tens of seconds; blocking it makes the client report "Failed to connect", like coir never
  // does because its startup only scans local files). A tool called before it finishes waits for it.
  if (url) {
    state.opening = /** @type {any} */ (TOOLS_BY_NAME.get('connect')).run(state, { url })
      .then(() => log(`pre-opened ${url}`))
      .catch((e) => { state.openError = e instanceof Error ? e.message : String(e); log(`pre-open failed: ${state.openError}`); })
      .finally(() => { state.opening = null; });
  }
}
