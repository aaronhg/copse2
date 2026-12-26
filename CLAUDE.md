# CLAUDE.md

copse2 drives a **running** Cocos Creator 3.x or PixiJS 8 game through its live node tree, and reports facts. It gets into
the game (inject, profile, wake, enter), keeps that session alive across reloads, and gives an agent `eval` with the
game's own helpers in scope. The CLI, the MCP server and the library are the same driver.

**What belongs here.** Needs a running game → here. Needs project files → **coir** (static analysis). Needs judgment →
**arbor** (plans, loops, pass/fail). copse2 has no LLM, no loop and no verdict; `execute` reports facts, `run` replays a
frozen script. Generic browser control (navigation, network, performance) is `chrome-devtools-mcp`'s job: both attach to one Chrome.

## Commands

```bash
npm run check -- --fast  # while working (~10s): build, types, lint, tests, de-id
npm run check            # before handing over (~1.5 min): the same + the mutants → .check/report.md
npm run test:l2          # needs a real Chrome / engine source; skips what it can't find
npm run test:l2:attach   # the same on the Chrome already at :9222; touches only the tabs it opens
node bench/run.mjs       # where copse2's own time goes, no browser; --json a.json, then bench/compare.mjs a.json b.json
node src/cli.js help <url>   # the interface card of a live game + how enter went. `--help` lists every command. The docs write `copse2` for `node src/cli.js` (or run `npm link`)
node src/cli.js profiles     # offline: which profiles load, and do their sources compile
```

**Before you call a change done**, run `npm run check` and hand over its page. A red line is a mistake this code has made
before; its message says why. Corrected on something new? Add a check, not a sentence here: `docs/QUALITY.md`.

## Where things are

| path | what |
|---|---|
| `src/core/` | engine-free: `index.js` (snapshot, resolve, press, get, call, over the `Runtime` typedef at its top), `bridge.js` (the in-page `__copse` API both engines share, `patch` + trace), `profile.js` (eval context, profiles, enter, top helpers), `sampler.js`, `refpath.js` (node → ref) |
| `src/cocos/` | the only code that touches `cc.*`: `runtime.js` (adapter, `install`, load surface), `reachable.js`, `geom.js` (cameras, visibility, the synthetic touch), `tree-record.js`, `inject*.js` (bundle entries) |
| `src/pixi/` | the same for PixiJS 8: `pixitype.js` (identity), `anchors.js`, `press.js` (real pointer events), `reachable.js` — read `docs/ENGINES.md` before changing it |
| `src/drivers/puppeteer.js` | `connect()`: boot, reconnect, wake, enter, eval, real input, screenshot. Needs `puppeteer-core` (optional peer) |
| `src/mcp/`, `src/cli.js` | thin layers over the driver |
| `src/script.js`, `src/harness.js` | `copse2 run` (`docs/SCRIPTS.md`) · `execute`, which arbor drives (`docs/AI-DRIVER.md`) |
| `test/helpers/` | fake `cc`, fake Chrome, and `process.mjs`, which runs the real command over them: use these, not a browser |

Format references: `docs/PROFILES.md`, `docs/SELECTORS.md`, `docs/MCP.md`, `docs/INJECT.md`.

## Rules no check can hold

- **Zero runtime dependencies.** Framework or game knowledge goes into a profile (`copse.profiles.mjs`, git-ignored),
  never into `src`. `copse.profiles.example.mjs` is made up on purpose.
- **Public repo.** No client, game, project or person names: not in files, tests, commit messages. `npm run deid` knows
  shapes, not names; read what you write.
- **Other projects bind to names.** mast uses the probe bundle (`loadMetrics`, `until`, `record`, `find`, `press`,
  `reachable`), arbor the driver and `capabilities`. The in-page globals (`__copse*`) and `COPSE_*` are part of that.
- **Selectors are coir's grammar** (`Parent/Child[i]:Comp.member`). Change them in both or not at all.
- **Fail loud, not long.** Every wait has a limit; a failure carries `{recoverable, code}` (`errClass` in `src/script.js`).
  An op that may have run is `interrupted` or `op-timeout`: its message says to look first, a blind retry does it twice.
- **A session outlives a reload.** The page side can vanish between any two calls. New in-page state must survive
  re-injection or be reported lost (`cp.reinjects`, a line in `logs`).
- **Some waits are the feature.** The settling time after a wake, the enter recipe's `interval`, `INPUT_SETTLE_MS` and the
  settle after `press` give the game time to react. Shorter means double taps and lost errors, not speed.
- **Page functions are sent as source.** Inside `page.evaluate` nothing from the module exists.
- **Bundles are minified.** Nothing in the page may read its own function names.
- **An index of the scene lives for one synchronous call.** Nothing signals that the tree changed.
- **Check computed answers against built geometry**, not against another copse2 read.

## What an answer means

- `press` calls handlers, or taps a node that only has touch listeners (`touch:true` in `interactive()`; the engine's own ScrollView, Slider, EditBox… don't count; `disabled` when a component of the game's says `interactable: false`) · `synthTap` is a touch inside the engine, overlays don't stop it · `input_*` is real browser input
  and hits whatever is on top. Use `input_*` when the question is whether a player can do it. On Pixi `press` is
  a real pointer event too, and refuses a covered button.
- `reachable` is computed from geometry: `false` and `'unsure'` mean look, not proof. It answers for touches, so a button
  under an opaque picture is `reachable:true`; `visible` and `occludedBy` say more. No alpha hit areas.
- A press with `wired:false` hit something nobody listens to. Confirm with an `eval` (the driver's `press` also returns `changed`).
- Release builds rename component classes: `getComponent('Label')` and serialized handler names still work,
  `components[].type` does not. A release build may have no `window.cc` at all.
- Not testable here: how it looks, timing and feel, physics, audio, state kept in closures.
