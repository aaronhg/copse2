# PixiJS 8, and what differs from Cocos

Read this before changing `src/pixi/`. Everything here was measured on pixi 8.14.1, dev and minified production builds. When
it is broken, copse2 mostly does not throw; it answers something plausible. `src/pixi/` is a `Runtime` (the typedef in
`src/core/index.js`) plus the engine port of `src/core/bridge.js`; the rest is shared. Source comments refer to
these section numbers.

## 1. Attach before the game boots

Pixi calls `globalThis.__PIXI_APP_INIT__(app, version)` once, inside `Application.init`. The bundle must be registered
before the page loads (`connect({engine:'pixi'})`, or `'auto'`); it survives `reload`. On a tab that is already
running, `findPixi` tries `__PIXI_DEVTOOLS__`, `__PIXI_APP__`, `__PIXI_STAGE__`; if none is there, `reload` after attaching.
`engine:'auto'` can't tell a Pixi game whose boot it missed: it says `engine:null`, never a wrong `cocos`.

## 2. What the Runtime returns

- `visible` means the same everywhere: hidden, alpha 0 or scale 0 anywhere up the chain (`geom.js` `visibleOf`, one per
  engine). It is not part of `reachable`, because input ignores alpha. `isActive` is only the ancestors' `visible` (`visibleChain`).
- `asButton` needs listeners. `eventMode:'static'` alone is often a full-screen background.
- `clickHandlers` is always empty: Pixi serializes no handlers. `codeHandlers` reads `_events`.
- The node is its own component: `getComponent(n, 'Label')` is the node if it is any kind of text, `string` is its `text`.

## 3. Names

- **Class names are gone** in production and wrong in dev (Vite renames Pixi's own). Type comes from `renderPipeId`
  (`pixiType`), never from `constructor.name` or `instanceof`.
- **`label` is a decoy**: Pixi's constructors set `"Sprite"`, `"Graphics"`, … `gameLabel` leaves those out.
- **Method and field names survive** minification: `GameScreen:Node.pauseButton`, `…:Node._game.stats`,
  `…:Node.startPlaying()` work on a production build. Member paths may have several steps.
- So look for **anchors** first (`anchors()`: nodes of the game's own classes, with their methods and named children), then for
  text, and use a path last. Paths are types with positions (`Container[0]/Text[1]`), always with an index
  (`alwaysIndex`), so that a new sibling does not rename an old one. `segOf` and `refOf` must agree on that.
- Finding anchors means subtracting everything Pixi owns: every built-in's prototype chain (not just `Container`'s), and the
  instance fields. Field walks need a visited set: `_observer` points back at its owner.
- A game that keeps its state in closures is out of reach.

## 4. `press` is a real tap

`press` sends DOM pointer events to the canvas, so Pixi's own hit test runs and a covered button is refused. `force:true`
emits on the node instead and says so (`drove:'emit-unsafe'`). Each part is needed:

- `hitTest` throws until `rootBoundary.rootTarget` is set; `reachable.js` sets it.
- all of `pointerover`, `pointerdown`, `pointerup` on the **canvas**, same `pointerId`: otherwise no tap is synthesized;
- `pointerType:'mouse'`: without it `click` never fires, and real buttons listen for `click`;
- a frame between them (hit tests use the last rendered transforms), bounded, because a hidden tab has no frames;
- coordinates go through `resolution` and the canvas's CSS size.

## 5. What Pixi can't have

Stable refs (`capabilities.stableRefs` is false: positions move when something is inserted before a node) and anything
that needs handler names from the editor, such as arbor's coverage join.

## 6. Text and diffs

`snapshot` and `diff` work unchanged: text shows up as `label`, a changed score in `labelChanged`, popups in
`appeared` / `disappeared`. New nodes go to the end of a sibling list, so refs mostly hold during play.

## 10. Limits

Pixi 8 only: v7 differs in `label`, `eventMode` and what `getBounds()` returns. A Vue or React page around the canvas is DOM:
use `eval({frame:'top'})` or `input_click({css})`.
