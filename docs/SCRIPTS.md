# Test scripts

A script is a flow that was explored once with `eval`, frozen as JSON, and replayed without an LLM. The game's vocabulary
comes from the profile's helpers ([PROFILES.md](PROFILES.md)), so a script reads the same on every game of one template.

## Script format

```jsonc
{
  "name": "one-round",               // the comments are for this page: a script is plain JSON
  "continueOnFail": false,          // default false: a failed step stops the run
                                    // (later steps depend on earlier state)
  "steps": [
    { "op": "eval", "expr": "state()", "note": "entered and idle",
      "expect": { "value": "idle" } },

    { "op": "eval", "expr": "notify('StartRoundCommand')" },        // whatever the profile / game offers

    { "op": "eval", "expr": "await until(() => state() === 'idle', 60000)", "timeout": "90s",
      "expect": { "value": true } },

    { "op": "sleep", "ms": 800 },

    { "op": "screenshot", "opts": { "path": "out/after-round.png" } }
  ]
}
```

- **`op`** is one of:
  - `eval` (`expr`, optional `timeout`, optional `frame` — `'top'` = the outer page, see PROFILES.md) runs with the eval context in scope, exactly like the MCP `eval` tool;
  - `sleep` (`ms`) is handled by the runner itself;
  - `logs` (`since`);
  - `screenshot` (`opts`, passed through);
  - `input.click` / `input.touch` (`at` | `css` + `frame` | `node`, plus `holdMs`, and `button`, `clickCount` for click), `input.key` (`key`, `holdMs`): real browser input, recorded from the `input_*` tools;
  - `viewport` (`width`, `height`, `scale`, `mobile` | `reset: true`).

  Anything else fails as `unknown-op`.
- **`timeout`** raises the driver's 60s op deadline for that eval. A long `await until(...)` frozen out of a session needs it, or it fails on replay.
- **`expect`** is an optional subset match (below). If omitted, the step passes when `result.ok !== false`, meaning the eval didn't throw in-page.
- **`note`** is free-text intent, echoed in the report.

### The errors gate

The driver collects every console error and uncaught throw logged **during** an eval and puts them on its result as `errors: [{level, text, stack?}]`. A step whose result carries `errors` fails even when `expect` matched, so a handler that threw is never a silent pass. An error logged while no eval was running, in a `sleep` or a screenshot, counts for the step it was logged in and is on the step itself (`steps[i].errors`). What the game logged before the script began does not count.

Two ways to opt out entirely:

- put `errors` in `expect` (asserting that the crash IS the test);
- set `"allowErrors": true`.

Two finer levers keep a real crash failing while a chatty game's background noise doesn't. Each can be set on a step or on the whole script; the step's own value wins.

- **`ignoreErrors`** is a regex string or array (OR-joined). Errors whose `text` matches are dropped from the *gate*, but stay in `result.errors` so they remain visible. Example: `"ignoreErrors": ["EventSource", "MIME type"]` for an unrelated `EventSource … MIME type ("text/plain") … Aborting`.
- **`errorGate`** sets the source floor:
  - `"all"` (default): any console error or uncaught throw fails the step;
  - `"uncaught"`: only a real throw (`level: 'pageerror'`) fails, and `console.error` is tolerated;
  - `"off"`: same as `allowErrors`.

An empty `steps` array proves nothing, so it returns `pass:false`.

## Match semantics — subset match, one rule, no DSL

- **Primitives** are compared with `===`.
- **Objects:** every key in `expect` must subset-match the same key in the actual result. Extra actual keys are ignored.
- **Arrays mean "contains":** every element of the expected array must subset-match *some* element of the actual array.
- There are no regexes, comparators or wildcards. If you want an exact value, write the exact value. If you need a computed check, compute it in the eval and expect a plain value: `"expr": "proxy('AppDataProxy').score > 0"`, `"expect": { "value": true }`.

A mismatch reports its path: `{ path: "value", expected: …, actual: … }`.

## Result

`{pass, name, failedAt?, steps:[{step, ok, ms, mismatch?: {path, expected, actual}, gate?: 'errors', errors?, result?}]}`. A script
that was not started has `steps: []`, an `error`, and a `reason`: `not-entered` (the enter recipe timed out or is broken, or there is no engine on the page) or `reload-failed`. A driver error keeps
its class in `result.recoverable` and `result.code`: `init-pending` is not the same failure as a wrong expression.

## Peeking at values on a green run — `capture`

A failing step always carries its full `result`. For a **passing** step:

- `eval` auto-captures its (truncated) result, because the value is the point. Suppress it with `"capture": false`.
- `logs` and `screenshot` stay silent unless the step has `"capture": true`, or the whole script does.

## Recording — the MCP session becomes the script

- Every `eval`, `input_*` and `viewport` call of the session is recorded, with its (truncated) result as `observed`. Nothing else is.
- **`dump_script({name?, reset?})`** returns `{name, steps:[{…step, observed}]}`.
- **`observed` is NOT auto-promoted to `expect`.** A full-result golden is brittle, so the agent that just drove the flow trims it by hand:
  1. drop the exploratory steps;
  2. cut each `observed` down to a minimal `expect` (usually `value`, or one key of it);
  3. save the file.

## Entry points

| surface | usage |
|---|---|
| MCP | `run_script({ script })` returns the runner result JSON; `dump_script()` exports the recording |
| CLI | `copse2 run <url> <script.json>` (or `--attach`) prints the result JSON and exits `pass ? 0 : 1`. `copse2 run <url> <dir> [--junit out.xml]` runs every `*.json` as a suite and reloads between scripts (`--no-reset` to skip the reload) |
| library | `import { runScript, subsetMatch } from 'copse2'` for CI without MCP |

`connect`, and the suite runner's reload, both run the profile's enter recipe. With `copse2 run`, a script whose game was not entered fails without running;
`--no-enter` leaves the recipe out. `run_script` runs it all the same and adds `enter`, since you may have got the game going by hand.
