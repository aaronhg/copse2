# Profiles — the eval context and the enter recipe

## What is in scope for every eval

| Kind | Where it comes from | Examples |
|---|---|---|
| **Builtins** | copse2 (`src/core/profile.js`), same on every engine | `find(path)`, `walk(fn, from?)`, `synthTap(nodeOrPath)`, `sleep(ms)`, `until(cond, timeoutMs, intervalMs)`, `hook(obj, method, fn)`, `unhookAll()`, `sample(…)` / `sampled(…)` / `unsample(…)`, `help()` |
| **Profile helpers** | the active profile | `proxy(name)`, `state()`, `clickToPlay()`, … whatever the profile defines |
| **Page globals** | the game frame | `cc`, `window`, the framework's own globals |

`help()` returns the **interface card**:

- which profile applies;
- its helpers with `sig` / `doc`, each **live-checked** on this page (✓ value, or ✗ with the error);
- the builtins;
- the enter recipe and its last result.

`connect` returns the same card as its `interface` field, so the AI reads it before writing its first eval.

`synthTap()` is a **synthetic** touch dispatched straight onto a node inside the engine. No browser input is involved, so a modal mask on top does not block it. When the real path matters, use the `input_click` / `input_touch` / `input_key` tools instead of an eval: they send trusted, hit-tested browser input, like a player.

`hook()` sees only the calls that go through the method you name. **Hook the function that does the dispatching, not only the convenience method on top of it.** In a framework where some notifications are asynchronous, the async path often calls the dispatcher directly, and a hook on the upper method misses exactly those. In PureMVC terms: `sendNotification` ends in `notifyObservers`, and code may call `notifyObservers` without it, so that is the one to hook.

Each eval runs in a fresh child scope of the context. An accidental `var state = …` or `find = null` therefore stays inside that eval and cannot break the helper for later evals. To keep something across evals, put it on `window` on purpose.

## Sampling a transient state — `sample`

For a state that lives a few hundred milliseconds: arm the sampler, trigger the action, read in a later eval. It stops by itself, keeps every throw as an error row, and can start at the game's own call (`startOn`):

```js
// eval 1 — arm: start when the game dims the board, keep only changes
sample('dim', () => tiles().map((t) => t.color), { every: 50, for: 8000, changesOnly: true, startOn: [boardView, 'setDim'] })
// eval 2 — trigger the action (whatever the profile offers)
// eval 3 — read
sampled('dim')     // → { state, reason?, rows: [{ i, t, v }, …], next, dropped, errors? }
unsample('dim')
```

| Option | Default | Meaning |
|---|---|---|
| `every` | `50` | time between samples (ms or `'100ms'`, minimum 10) |
| `for` | `10000` | stop after this long running — ms, `'5s'`, `'2m'` (`reason: 'duration'`). An unreadable value throws |
| `armFor` | the longer of `for` and 60 s | how long an armed sampler waits for `startOn` before giving up (`reason: 'never-started'`; its interval and hook are removed) |
| `limit` | `2000` | maximum rows; reaching it stops the sampler (`reason: 'limit'`) |
| `changesOnly` | `false` | keep a row only when the value differs from the last one |
| `startOn` | — | `[obj, 'method']`: armed until the game calls it. The first sample is taken at the call, before the method runs, and the hook is removed. Or a condition (function or expression string), polled at `every` |

- `what` can be a function or an expression string. A string is evaluated with the eval context in scope, so helpers work inside it.
- Values are **copied at sample time**, so a live object read later does not show its later state.
- `sampled(name, { since })` returns rows with `i >= since`. `sampled(name, { consume: true })` returns only what is new since the last consuming read, and frees it.
- `sampled()` with no name returns a summary of every sampler.
- Samplers live in the page. A reload clears them, along with everything else in the page.

## Before the game boots — `preboot`

Some hooks only work if they are in place before the game's own scripts run: a setter on a global the game reads once at boot, a forced language, a per-frame recorder. You can supply these scripts in two ways, and the same mechanism runs both:

| Use | Where | Lifetime |
|---|---|---|
| Every time, for this framework | the profile's `preboot` | registered on every connect |
| **Just this once** | `connect({ preboot })`, MCP `connect`/`reload` `preboot`, CLI `--preboot <file.js\|source>` | this CDP session only: nothing is written anywhere, and disconnecting removes it |

```js
preboot: {
  lang: { match: '[?&]game=', src: "Object.defineProperty(window, 'playerConfig', { set(v) { this._c = { ...v, lang: 'en' } }, get() { return this._c } })" },
}
```

- A preboot script is plain JS **statements** (not an expression).
- **Every profile's preboot is registered**, because which profile applies is only known after boot. `match` (a regex on `location.href`) keeps each one to the frames it is meant for.
- **It runs in every frame**, including cross-origin iframes, before any of that frame's own scripts.
- **The card's `preboot` field** lists each script with `{ran, url}`, `{error}`, or a note: "runs on the next load", or "its match fit no frame that loaded".
- **Attach mode:** the page is already loaded, so a preboot takes effect from the next load. **`reload({ preboot })`** registers and reloads in one call, which is the way to do a one-off on a tab you're attached to. The CLI equivalent is `--preboot x.js --reload`.

## The outer page — `eval({ frame })`

The game usually runs inside a cross-origin iframe. From in there, `window.top.document` throws a `SecurityError`, so an in-game helper can never reach the page around the game, such as a container's confirm button.

The driver can reach it, because CDP evaluates in any frame:

- `eval({ expr, frame: 'top' })` runs in the **top page**. In scope there: `$(sel)`, `$$(sel)`, `rect(elOrSelector)` (returns `{x, y, w, h, cx, cy}` in top-page CSS px), `sleep`, `until`, `help`.
- `eval({ expr, frame: '<url substring>' })` is a plain eval, with no context, in the first frame whose URL contains the substring.
- An unknown frame fails with `code: 'no-frame'` and lists the frames.

It finds things and reads things. A **trusted** click on what it finds (a DOM `.click()` is often ignored) comes from the
driver: `input_click`. In a script the step keeps its `frame`.

## Where profiles come from

When several sources are given, earlier ones are tried first:

1. `connect({ profiles: [...] })`, `--profile <file>[,<file>]`, or the MCP `connect` tool's `profiles` argument. Each item is a profile object or a file path (`.mjs` / `.js` / `.json`).
2. `<cwd>/copse.profiles.mjs`.
3. `<copse2>/copse.profiles.mjs`. This file belongs to the machine and is git-ignored.

The **first profile whose `detect` holds** on the page becomes active. A profile with no `detect` applies everywhere, so put it last.

### When the framework comes up after inject

Profiles are installed as soon as copse2 injects. That can happen before the framework exists: a PureMVC facade, for example, is built by the first scene's startup code. While no profile has applied, `detect` is retried by:

- every enter tick;
- every `help()`;
- every eval.

The retrying stops when a profile detects, or after **10 s**. A profile can raise this limit with `detectWait: <ms>`.

## The format

```js
export default [{
  kind: 'acme-mvc',                       // required, shown on the card
  detect: '!!globalThis.acme?.App?.current',
  detectWait: 10000,                      // optional, ms (see above)
  helpers: {
    model: { sig: 'model(name)', doc: 'a model by name', impl: '(n) => acme.App.current.models.get(n)', check: "model('Session')" },
    startButton: { sig: 'startButton()', doc: 'null once it is gone', impl: "() => find('Canvas/Start')" },
    phase: { sig: 'phase()', impl: "() => model('Session')?.phase", check: 'phase()' },
  },
  enter: {
    done: "phase() === 'ready'",
    steps: [{ name: 'tapStart', when: '!!startButton()', do: 'synthTap(startButton())' }],
    timeout: 60000, interval: 500,
  },
}];
```

- **Every field is a JS source string.** It runs in the page, where your module's variables do not exist. A function is refused.
- **Bare names inside the sources.** Builtins and other helpers are referenced by bare name, and names resolve when the helper is called, so the order of definitions does not matter.
- **What `check` does.** It is evaluated each time the card is built. A result of `null` or `undefined`, or a throw, marks the helper ✗. Point it at the thing that goes stale first, such as the model the helper reaches into.
- **Names a helper cannot use.** A helper cannot reuse a builtin's name, and its name must be a valid identifier. Breaking either rule shows up in the card's `errors`.

`copse.profiles.example.mjs` is a complete example built on a made-up framework.

## The enter recipe

The enter recipe brings a freshly loaded game to a playable state.

`connect` and `reload` first **wake** the tab:

- `bringToFront`;
- if frames still aren't advancing and a `browserURL` is known, `/json/activate`.

Then they run the recipe, polling from Node on each tick:

- `done` holds → finished;
- otherwise, the **first** step whose `when` holds runs its `do`.

A step that never applies simply never fires. That is how **one recipe covers games with and without an intro gate**:

| Game | `enter.fired` |
|---|---|
| Has a ClickToPlay screen | `['clickToPlay']` |
| Has none | `[]` |

The loop runs in Node, not in the page, so it survives a reload or a lost execution context in the middle of entering: the next tick simply lands in the new context.

Result: `{ status, fired, took }`. The possible `status` values:

| `status` | Meaning |
|---|---|
| `done` | `done` held |
| `timeout` | the recipe's `timeout` ran out (`lastError` is what a step's `do` threw; a `when` or `done` that throws counts as false and is not shown, so try it in an `eval`) |
| `error` | the recipe can't work: no `done`, a step without `when` or `do`, a source that does not compile. `error` says which |
| `no-profile` | profiles are installed but none detected within the detect wait |
| `no-enter` | no profiles installed, or the active one has no recipe |

**Write `done` as "past the gate", not as "in the one state I expect."** A game that resumes an unfinished round, or that you attach to in the middle of one, is not idle. If `done` waits for idle, those cases sit through the whole timeout. Wait for the exact state inside the script step that needs it, for example `await until("state() === 'idle'")`.

## Checking a profile

```sh
copse2 profiles                       # offline: which profiles load from where, and does every source compile
copse2 help <url>                     # live: the card on a real game (helpers ✓/✗) + how enter went
copse2 help --browser-url http://127.0.0.1:9222 --attach --match <substr>
```

`copse2 profiles` only compiles the sources; an error makes it exit 1. A name that doesn't exist shows up in `help <url>` only.

