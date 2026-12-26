# `execute`: run steps, get facts

For arbor and other harnesses. An agent at the keyboard uses `eval` ([`MCP.md`](MCP.md)); a frozen flow is a script
([`SCRIPTS.md`](SCRIPTS.md)).

```js
import { execute, extractFacts, localDriver } from 'copse2';
const { steps, facts } = await execute(driver, [
  { op: 'press', ref: 'Canvas/ShopBtn' },
  { op: 'call', sel: 'Canvas/Mgr:ShopController.buy', args: [30] },
  { op: 'get', sel: 'Canvas/Mgr:ShopController.gold' },
]);
```

`steps` is `[{step, result}]`. A step that throws is `{ok:false, reason:'threw', error}` and the run goes on; an unknown `op` is
`unknown-op`. `execute` never says pass or fail. That is the caller's decision.

| fact | shape | meaning |
|---|---|---|
| `unreachable` | `[{ref, blockedBy}]` | pressed, but a player could not have reached it |
| `errored` | `[{ref, error}]` | the step threw, its selector can't be read (`bad-selector`), or its handler logged an error |
| `undriven` | `[{ref}]` | nothing was wired behind it |
| `uncertain` | `[{ref, why}]` | `reachable:'unsure'`, occluded, or a tap with no visible handler: verify |
| `visual` | `[{press, node, reason}]` | became active but was not drawn (`blank`, `offscreen`) |

Options: `{reachableGate: true, visualGate: true, visualMax: 4}` choose which facts are collected. A step's
`opts:{force:true}` skips the reachability question for that press.

| step `op` | fields |
|---|---|
| `press` | `ref`, `opts` |
| `get`, `call`, `patch` | `sel` ([`SELECTORS.md`](SELECTORS.md)); `call`: `args`; `patch`: `hooks: {before?, after?, replace?, label?, trace?}` |
| `snapshot` | `opts` |
| `interactive` | |
| `eval` | `expr` |
| `sleep` | `ms` |

A driver has `snapshot`, `interactive`, `press`, `get`, `call`, and optionally `reachable`, `visualCheck`, `patch`, `eval` (sync
or async). Without an optional one, its facts are not collected or its step is `unsupported-op`. `connect()` from
`copse2/driver-puppeteer` returns one; `localDriver(root, rt)` makes one over plain objects, for tests.

## `patch` and trace

In the page (from an `eval`: `__copse.patch(…)`), `patch(sel, {before, after, replace})` wraps a live method, to try a fix without a rebuild or to pin a random number.
`{trace:true}` records its calls instead; `__copse.patch_calls()` without a selector merges all traced methods into one timeline:
`i` order (counted on entry), `d` depth, `t` ms since the first patch, `dt` since the row before, `args` or the
result of `label`, and `ret` or `threw`. `label: '(args, self) => …'` runs before the method and replaces `args`.

Not on a node? Give the object: `patch([obj, 'method'], {trace: true, name: 'shop.open'})`, for a framework's objects, a class's
prototype or `Math`. Same timeline, same `patch_clear`; `name` defaults to `Class.method`. In the page only, an object can't be
sent as JSON. A listener that was registered before keeps the old function: patch what dispatches it. An empty trace is
no proof that nothing ran.

`__copse.patch_clear()` puts everything back. A re-injection drops patches; `logs` says so.
