// A stand-in for puppeteer-core + Chrome — enough of the page/frame/browser/CDP surface for the driver to
// run its REAL code paths (connect, boot, eval, reload, input) with no browser at all. Used by the benchmark
// and by test/driver.test.js.
//
// What is real: the driver, the inject bundle and every page function — they execute in a node:vm context,
// with arguments and results crossing as JSON, the way CDP's Runtime.evaluate carries them.
// What is simulated: the round trip (a fixed `rtt` per CDP call), page loading, and the engine's boot times.
// So this measures COPSE's own waits and call counts. It says nothing about Chrome's or a game's own time.
import vm from 'node:vm';
import { installFakeCC } from './fake-cc.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/**
 * @param {{rtt?:number, engineMs?:number, sceneMs?:number, hidden?:boolean, fps?:number, scene?:object, url?:string, title?:string, onDocument?:(win:any)=>void}} [o]
 *   engineMs / sceneMs: how long after navigation `cc` / its scene exist (null engineMs = no engine at all);
 *   fps 0 = a frozen game loop (a background tab). `chrome.cfg` is live: change it between calls. cfg.halted = the
 *   renderer answers nothing (a breakpoint) until it is set back to false
 */
export function makeFakeChrome(o = {}) {
  const cfg = { rtt: 1, engineMs: 0, sceneMs: 0, hidden: false, fps: 60, scene: {}, url: 'http://game.test/', title: 'game', ...o };
  const stats = { calls: 0, bytesOut: 0, bytesIn: 0, log: [] };
  const handlers = new Map();
  const emit = (ev, arg) => { for (const h of (handlers.get(ev) || []).slice()) h(arg); };
  const preboot = new Map(); let prebootSeq = 0;
  let win = null, timers = new Set(), kill = () => {}, gone = null;

  const newDocument = () => {
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    timers = new Set();
    // a navigation rejects everything still running in the old document, the way Chrome does
    kill(); gone = new Promise((_, rej) => { kill = () => rej(new Error('Execution context was destroyed, most likely because of a navigation.')); }); gone.catch(() => {});
    const track = (t) => { timers.add(t); if (t.unref) t.unref(); return t; };
    const sandbox = {
      setTimeout: (f, ms, ...a) => track(setTimeout(f, ms, ...a)), clearTimeout, setInterval: (f, ms, ...a) => track(setInterval(f, ms, ...a)), clearInterval,
      console: { log() {}, info() {}, debug() {}, warn() {}, error: (...a) => emit('console', { type: () => 'error', text: () => a.join(' ') }) },
      innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1,
      location: { href: cfg.url },
      document: { get hidden() { return cfg.hidden; }, get visibilityState() { return cfg.hidden ? 'hidden' : 'visible'; }, hasFocus: () => !cfg.hidden, title: cfg.title, elementFromPoint: () => null, querySelector: () => null, querySelectorAll: () => [] },
      scrollBy() {},
    };
    sandbox.window = sandbox; sandbox.frames = [];
    win = vm.createContext(sandbox);
    for (const src of preboot.values()) vm.runInContext(src, win);
    const boot = () => {
      vm.runInContext(`(${installFakeCC})(globalThis, ${JSON.stringify({ fps: cfg.fps, ...cfg.scene })})`, win);
      if (cfg.sceneMs > cfg.engineMs) {
        const real = win.cc.director.getScene; win.cc.director.getScene = () => null;
        track(setTimeout(() => { win.cc.director.getScene = real; }, cfg.sceneMs - cfg.engineMs));
      }
    };
    if (cfg.engineMs === 0) boot(); else if (cfg.engineMs != null) track(setTimeout(boot, cfg.engineMs));
    if (cfg.onDocument) cfg.onDocument(win);
  };
  newDocument();

  const evaluate = async (fn, ...args) => {
    const src = typeof fn === 'function' ? `(${fn})(...${JSON.stringify(args)})` : fn;
    stats.calls++; stats.bytesOut += src.length; stats.log.push(src.length > 160 ? src.slice(0, 160) : src);
    const r = await Promise.race([gone, (async () => {
      await delay(cfg.rtt);
      while (cfg.halted) await delay(5);
      return vm.runInContext(src, win);
    })()]);
    const out = json(r); if (out !== undefined) stats.bytesIn += JSON.stringify(out).length;
    return out;
  };
  const cdp = async (name) => { stats.calls++; stats.log.push(name); await delay(cfg.rtt); };
  const frame = {
    evaluate, url: () => cfg.url, detached: false,
    waitForFunction: async (fn, { timeout = 30000 } = {}) => {
      const t0 = Date.now();
      while (!(await evaluate(fn))) { if (Date.now() - t0 > timeout) throw new Error(`Waiting failed: ${timeout}ms exceeded`); await delay(16); }
    },
    $: async () => { await cdp('$'); return { boundingBox: async () => ({ x: 10, y: 10, width: 20, height: 20 }), dispose: async () => {} }; },
  };
  const session = { send: async (m) => { await cdp(m); return m === 'Target.getTargetInfo' ? { targetInfo: { targetId: 'T1' } } : {}; }, detach: async () => {} };
  const navigate = async () => { await cdp('navigate'); newDocument(); emit('framenavigated', frame); await delay(cfg.rtt); };
  const page = {
    on: (ev, h) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(h); return page; },
    off: (ev, h) => { const l = handlers.get(ev) || []; const i = l.indexOf(h); if (i >= 0) l.splice(i, 1); return page; },
    evaluate, url: () => cfg.url, title: async () => { await cdp('title'); return cfg.title; },
    mainFrame: () => frame, frames: () => [frame],
    evaluateOnNewDocument: async (src) => { await cdp('addScript'); const identifier = `s${++prebootSeq}`; preboot.set(identifier, src); return { identifier }; },
    removeScriptToEvaluateOnNewDocument: async (id) => { await cdp('removeScript'); preboot.delete(id); },
    setViewport: () => cdp('setViewport'), bringToFront: () => cdp('bringToFront'),
    goto: navigate, reload: navigate,
    createCDPSession: async () => { await cdp('createSession'); return session; },
    target: () => ({ createCDPSession: async () => { await cdp('createSession'); return session; } }),
    screenshot: async () => { await cdp('screenshot'); return 'iVBORw0KGgo='; },
    mouse: { move: (x, y) => cdp(`mouse.move ${x},${y}`), down: (o) => cdp(`mouse.down ${(o && o.button) || 'left'} x${(o && o.clickCount) || 1}`), up: () => cdp('mouse.up') },
    touchscreen: { touchStart: (x, y) => cdp(`touchStart ${x},${y}`), touchEnd: () => cdp('touchEnd') },
    keyboard: { down: () => cdp('key.down'), up: () => cdp('key.up') },
  };
  const browser = { pages: async () => { await cdp('pages'); return [page]; }, newPage: async () => { await cdp('newPage'); return page; }, close: async () => {}, disconnect: () => {} };
  return { cfg, stats, page, frame, browser, emit, handlers, get win() { return win; }, navigate, reset() { stats.calls = 0; stats.bytesOut = 0; stats.bytesIn = 0; stats.log = []; } };
}

/** Route puppeteer-core's connect/launch to a fake browser. Returns restore(). */
export async function usePuppeteerFake(chrome, puppeteer) {
  const P = puppeteer || (await import('puppeteer-core')).default;
  const saved = { connect: P.connect, launch: P.launch };
  P.connect = async () => chrome.browser; P.launch = async () => chrome.browser;
  return () => { P.connect = saved.connect; P.launch = saved.launch; };
}
