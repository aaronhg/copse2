# copse2 over MCP

```bash
claude mcp add copse2 -- node /abs/path/to/copse2/src/cli.js mcp     # after npm install && npm run build
```

or in `.mcp.json`: `{ "mcpServers": { "copse2": { "command": "node", "args": ["/abs/path/to/copse2/src/cli.js", "mcp"] } } }`

## Order of work

1. A game behind a login: the user starts Chrome with `--remote-debugging-port=9222` and signs in. `list_tabs`, then
   `connect({attach:true, browserURL:"http://127.0.0.1:9222", match:"<part of the url>"})`. Without `match` it takes the
   active tab. Anything else: `connect({url})` launches a Chrome. With `browserURL`
   too, it opens a tab in that Chrome instead, and `close` closes that tab only.
2. Read the answer: `interface` is what `eval` has in scope on this game (✓/✗ checked just now), `enter` how it got past the
   intro, `wake.advancing:false` that the game stands still.
3. `eval`. Start from the helpers on the card; `help()` shows it again.
4. `run_script` for a sequence in one call; `dump_script` to freeze the session ([`SCRIPTS.md`](SCRIPTS.md)).

## Tools

A missing or unknown argument is refused as `bad-arg`. With `copse2 mcp <url>` every call but `list_tabs` waits until that game is open.

| tool | arguments | notes |
|---|---|---|
| `connect` | `url` \| `attach`, `browserURL`, `match`, `pick` · `engine`, `profiles`, `preboot`, `enter`, `headed`, `fps` | one session at a time; a second call replaces the first |
| `list_tabs` | `browserURL` | does not attach |
| `reload` | `waitUntil`, `enter`, `preboot` | a new build, or a page that is stuck |
| `eval` | `expr`, `timeout`, `frame` | `{ok, value}` or `{ok:false, error}`, plus `errors` logged meanwhile. `await` works; several statements need an IIFE. `frame:'top'` is the page around the game |
| `input_click`, `input_touch` | `at:[x,y]` \| `css` (+ `frame`) \| `node` · `holdMs` · click: `button`, `clickCount` | `hit` is the element that was really there |
| `input_key` | `key`, `holdMs` | goes to the game canvas |
| `viewport` | `width`, `height`, `scale`, `mobile` \| `reset` | until reset or close |
| `screenshot` | `node`, `path` | |
| `logs` | `grep`, `level`, `tail`, `since` | console and uncaught errors, all frames. `since`: the `i` of the last row you saw + 1. |
| `run_script`, `dump_script` | `script` · `name`, `reset` | |
| `close` | | an attached Chrome stays open |

Inside an `eval`, bare names are the builtins and the profile's helpers (`help()` lists them). The rest of copse2 is on `__copse`:
`__copse.snapshot()`, `.interactive()`, `.reachable(ref)`, `.press(ref)`, `.get(sel)`, `.call(sel, ...args)`, `.patch(sel, hooks)`. What each
kind of press proves: `CLAUDE.md`, "What an answer means".

## Errors

`✗ [recoverable] [init-pending] …`: `recoverable` means the same call can work in a moment. Without it, change something
first. **Two kinds may have happened all the same**, so look before you repeat anything that costs or deletes something:
`interrupted` (the page navigated during the call) and `op-timeout` (it can still be running in the page).
The others did nothing (after a `reload` that failed the page did load again):

`init-pending` · `boot-failed` · `reconnecting` · `no-engine` · `not-installed` · `renderer-silent` (halted in a debugger?) · `no-tab` ·
`ambiguous-tab` · `bad-arg` · for a real input: `not-found`, `not-visible`, `offscreen`, `no-frame`, `iframe-offset-unknown`.

An in-page call ends after 60 s; give a long `eval` its own `timeout`.

## Not a game

`engine:"none"` attaches to any web page: no injection, no profile. `eval` runs in the top page with `$`, `$$`, `rect`, `sleep`,
`until`, `help`. Targets by `node` need an engine. For a PixiJS game use `engine:"pixi"` ([`ENGINES.md`](ENGINES.md)).
