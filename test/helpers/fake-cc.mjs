// A synthetic Cocos-shaped engine + scene, big enough to make tree-walking cost visible.
//
// SELF-CONTAINED on purpose: `installFakeCC` is called directly by the in-page benchmarks AND serialized by
// source into the fake Chrome's page (fake-chrome.mjs), so it may not reference anything outside itself.
// Screen space == world space, hitTest is a rect test — the same simplification test/reachable.test.js makes,
// so what is timed is copse2's walking, not an engine's matrix maths.

/**
 * @param {any} g  the global to install `cc` on (or a plain holder object)
 * @param {{nodes?:number, buttonEvery?:number, fanout?:number, seed?:number, wide?:number, fps?:number, inactiveEvery?:number}} [o]
 *   nodes: scene size; buttonEvery: one cc.Button per this many nodes; fanout: children per container;
 *   wide: instead of a tree, ONE container with this many same-named children
 */
export function installFakeCC(g, { nodes = 300, buttonEvery = 20, fanout = 8, seed = 1, wide = 0, fps = 60, inactiveEvery = 11 } = {}) {
  let s = seed; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  class Vec2 { constructor(x = 0, y = 0) { this.x = x; this.y = y; } }
  class Vec3 { constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } }
  class Component {}
  class UITransform extends Component {
    constructor(r) { super(); this._r = r; this.contentSize = { width: r.w, height: r.h }; this.cameraPriority = 0; }
    getBoundingBoxToWorld() { const r = this._r; return { x: r.x, y: r.y, width: r.w, height: r.h }; }
    hitTest(p) { const r = this._r; return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h; }
  }
  class Button extends Component { constructor() { super(); this.interactable = true; this.clickEvents = []; } }
  class Label extends Component { constructor(t) { super(); this.string = t; } }
  class UIRenderer extends Component {}
  class UIOpacity extends Component { constructor(o) { super(); this.opacity = o; } }
  class BlockInputEvents extends Component {}
  class Camera extends Component {
    constructor() { super(); this.priority = 0; this.visibility = 0xffffffff; this.enabled = true; this.node = { activeInHierarchy: true }; }
    worldToScreen(v, o) { o.x = v.x; o.y = v.y; o.z = 0; return o; }
  }
  const byName = { UITransform, Button, Label, UIRenderer, UIOpacity, BlockInputEvents, Camera };
  let uid = 0;
  class Node {
    constructor(name) { this.name = name; this.uuid = 'u' + uid++; this.layer = 1; this.active = true; this.activeInHierarchy = true; this.parent = null; this.children = []; this.components = []; this.scale = { x: 1, y: 1 }; this.position = { x: 0, y: 0 }; this._eventProcessor = { shouldHandleEventTouch: false, capturingTarget: null, bubblingTarget: null }; }
    add(c) { c.parent = this; this.children.push(c); return c; }
    getComponent(t) { const K = typeof t === 'string' ? byName[t.startsWith('cc.') ? t.slice(3) : t] : t; if (!K) return null; const cs = this.components; for (let i = 0; i < cs.length; i++) if (cs[i] instanceof K) return cs[i]; return null; }
    emit() {}
  }
  const scene = new Node('Scene'); scene.name = 'Main';
  const camNode = scene.add(new Node('Camera')); camNode.components.push(new Camera());
  const canvas = scene.add(new Node('Canvas')); canvas.components.push(new UITransform({ x: 0, y: 0, w: 1920, h: 1080 }));
  const NAMES = ['Panel', 'Item', 'Icon', 'Row', 'Group', 'Bg'];
  let made = 0, buttons = 0;
  const queue = [canvas];
  const total = wide || nodes;
  while (made < total) {
    const p = wide ? canvas : queue.shift();
    for (let i = 0; i < (wide || fanout) && made < total; i++) {
      made++;
      const isBtn = made % buttonEvery === 0;
      const n = p.add(new Node(wide ? 'Cell' : isBtn ? 'Btn' + (buttons++) : NAMES[Math.floor(rnd() * NAMES.length)]));
      const w = isBtn ? 60 : 20 + rnd() * 120, h = isBtn ? 40 : 20 + rnd() * 80;
      const r = { x: rnd() * (1920 - w), y: rnd() * (1080 - h), w, h };
      n.position = { x: r.x, y: r.y };
      n.components.push(new UITransform(r));
      if (isBtn) n.components.push(new Button());
      else if (made % 3 === 0) n.components.push(new UIRenderer());
      else if (made % 5 === 0) n.components.push(new Label('t' + made));
      if (made % 97 === 0) n.components.push(new UIOpacity(made % 2 ? 0 : 255));
      if (made % 211 === 0) n._eventProcessor.shouldHandleEventTouch = true;
      if (made % inactiveEvery === 0 && !isBtn) n.active = false;
      n.activeInHierarchy = p.activeInHierarchy && n.active;
      queue.push(n);
    }
  }
  const t0 = Date.now();
  const cc = {
    ENGINE_VERSION: '3.8.6', Vec2, Vec3, Component, UITransform, Button, Label, UIRenderer, UIOpacity, BlockInputEvents, Camera, Node,
    game: { frameRate: 60, canvas: { width: 1920, height: 1080, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) } },
    director: { getScene: () => scene, root: { batcher2D: { getFirstRenderCamera: () => camNode.components[0] } }, getTotalFrames: () => Math.floor((Date.now() - t0) * fps / 1000) },
    assetManager: { downloader: { _downloading: { count: 0 }, _queue: [] } },
  };
  g.cc = cc;
  return { cc, scene, canvas, total: made };
}
