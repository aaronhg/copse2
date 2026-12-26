# Quality: what to run, what each check stops, how to add one

A correction goes into the highest layer that can hold it: the code refuses the call → lint → a test → a sentence in
`CLAUDE.md` or `docs/`, which the next agent may not read. Review starts from the evidence page, not from the diff.

```bash
npm run check -- --fast   # while working: build, types, lint, tests, de-id (~10s)
npm run check             # before you hand a change over: the same + the mutants (~1.5 min) → .check/report.md
```

## What each check stops

| check | stops |
|---|---|
| `test/misuse.test.js` | a call that can't mean what was written, accepted in silence: `connect({attach:true,…})`, `eval({expression})` |
| `test/cli.test.js`, `test/mcp-stdio.test.js` | the real command as a process, a fake Chrome behind it: a `run` that is green for nothing, wrong exit codes, a browser left open, anything but answers on the MCP stdout |
| `test/driver-promises.test.js`, `test/driver-input.test.js` | what a caller can't see is wrong: another tab, a click in the wrong place, an op that runs after it was given up on |
| lint `own/race-clears-timer` | a timeout race that leaves its timer pending and holds the process open |
| lint `own/wait-has-reason` | a fixed sleep nobody can tell from one that matters |
| lint `own/silent-catch` | `catch {}` with no reason: failures that look like success |
| lint `own/one-trailing-comment` | an edit pushing a comment onto its neighbour's line |
| lint `no-restricted-imports` | core reaching for an engine, one engine for the other, anything but the driver for puppeteer |
| lint `no-undef`, `no-unused-vars` | undefined names in the driver (it is not type-checked); what a removal leaves behind |
| `test/consistency.test.js` | what copse2 says ≠ what it reads: CLI help, JSDoc, MCP schemas, the builtins card, docs, exports |
| `test/cost.test.js` | an answer that is right and hundreds of times slower. Counts round trips and tree walks, never milliseconds |
| `checks/no-chrome.mjs` | a test starting or attaching to a real Chrome. Preloaded by `npm test`; only `*.l2.test.js` runs without it |
| `checks/deid.mjs` | client names, machine paths, private hosts, in files and unpublished commit messages |
| `checks/mutants.mjs` | a check that no longer checks: it breaks copse2 on purpose and expects red |

- **Debt only goes down.** `eslint-suppressions.json` counts, per file, what is older than a rule. One more is an error;
  one fewer is an error until `npm run lint:prune` records it. Never raise a count or use `eslint-disable`: fix the
  line, or write the reason the rule asks for.
- **Known gaps** are mutants marked `survives`, **known bugs** are tests marked `todo`. Both are in every report. Delete the
  mark when the gap or the bug is closed.
- **The public surface** (exports, driver methods) is recorded in `checks/surface.json`. After a deliberate change run
  `node checks/surface.mjs`; if a name went away, bump `CONTRACT_VERSION` too.

## Adding a check

1. Start from a mistake that happened. No mistake, no check.
2. Put it in `checks/mutants.data.mjs`, without `by`, and run `node checks/mutants.mjs "<name>"`. It must say `SURVIVED`.
3. Write the check, in the highest layer that can hold it, and put its command in `by`. Its message says the cause and what to do instead; set `says`
   on the mutant so that it proves it is that message.
4. Run it again: no longer `SURVIVED`. If `CLAUDE.md` had a sentence for this, delete the sentence.

A check that is red for a good change twice gets fixed or removed, not worked around.

## By hand

These need a real Chrome or a real game. Say in the change which ones you did and paste the output.

| when you touched | do | expect |
|---|---|---|
| the driver's boot, reconnect or waits | `npm run test:l2` (starts its own headless Chrome), or `npm run test:l2:attach` on the one at :9222 (opens and closes only its own tabs) | all pass, none skipped |
| connect / wake / enter | `copse2 help --attach --browser-url http://127.0.0.1:9222 --match <tab>` with the tab in the background | `wake.advancing: true`; `enter.status: "done"`; each step in `fired` once |
| a profile's gate step | the same on a game with a gate, then one without | `fired: ["<step>"]`, then `[]` |
| reload / re-inject | press F5 in the tab, then `eval` `find("Canvas").name` over the same MCP session | the value, not `find is not defined`; a re-inject line in `logs` |
| real input | open a panel over a button, `input_click` the button's node, then `synthTap` it | the first does nothing, the second fires |
| `reachable` | `interactive()` with a panel open | covered buttons `reachable:false`, `blockedBy` names the panel |
| the Pixi lane | the same connect with `--engine pixi` | `installed`, `anchors()` not empty |
