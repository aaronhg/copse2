# Getting the bundle into a page yourself

Only for a page the driver does not open: a console, Playwright, a dev build. `npm run build` writes three files, each
complete in itself:

| file | engine | what |
|---|---|---|
| `dist/copse.inject.cocos.js` | Cocos | everything; what the driver injects |
| `dist/copse.inject.cocos.probe.js` | Cocos | the load surface only: `loadMetrics`, `until`, `record`, `find`, `press`, `reachable`, `probe` |
| `dist/copse.inject.pixi.js` | PixiJS 8 | everything; must be in the page **before** the game boots |

They install `window.__copse` once the engine is up (they look for about 10 s) and expose `globalThis.copse`. `window.cc` can be
the engine's legacy object, which lacks classes: `probe().warnings` says so. `copse.install(module)` replaces it, and it stays.

```js
await page.addInitScript(fs.readFileSync('dist/copse.inject.cocos.js', 'utf8'));   // Playwright
await page.goto(url);
await page.waitForFunction(() => !!window.__copse);
await page.evaluate(() => __copse.press('Canvas/ShopBtn'));
```

Pasting the file into the console of a running Cocos game works too. No `window.cc` (a release build)? Find the engine module and
call `copse.install(cc)`. In a dev build: `import { install } from 'copse2'; install(cc)`.

`__copse.probe()` says which engine internals resolve on this build. Run it first when answers look wrong. The whole API is
the `api` object at the end of `src/core/bridge.js`, plus the load surface in `src/cocos/runtime.js`.
copse and copse2 use the same names in the page: never have both in one tab.
