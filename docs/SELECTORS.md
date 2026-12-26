# Selectors: copse2's grammar (a subset of coir's)

copse2 and coir address Cocos nodes/components with the **same selector vocabulary** so an
agent can carry a selector from one to the other. The grammar is **coir's** — its canonical
spec, with the full table and parsing rules, is
[**coir/docs/EDITING.md §3 "Addressing model"**](https://github.com/aaronhg/coir/blob/main/docs/EDITING.md).
This page documents only what's **copse2-specific**: the subset copse2's runtime parser
implements, where it deliberately diverges, and what it adds. `test/selectors.test.js` pins this page;
no test sees coir, so a change there has to be carried over by hand.

## Shared core

```
Parent/Child/Grandchild        node path, relative to the scene root (cc.director.getScene())
Parent/Child[i]                i-th among same-name siblings (0-based, child order)
Parent/Child:Comp.member       a component member (property or method) on that node
```

`Comp` is a component class name (`Label`, `Button`, or a custom script class). The engine's prefix may stay on, as coir
prints it: `cc.Label.string` is `Label.string`. `sp.` and `dragonBones.` must stay on (`sp.Skeleton.timeScale`): the engine
has no other name for those. Serialized members such as `_string` can be read too. A node path
segment with no `[i]` means the **first** same-name sibling. These resolve identically in both
tools — they're the interoperable contract (guarded by the interop corpus in the test).

## What copse2 does NOT support (coir does)

| Feature | coir | copse2 | Why |
|---|---|---|---|
| `#N` absolute array index (`#14`, `#4._string`) | ✅ | ❌ | No stable index at runtime (the live tree isn't the serialized `__id__` array). |
| `[i]` on **components** (`Fx:cc.Sprite[1]`) | ✅ | ❌ | copse2 addresses one component by class name; same-type disambiguation isn't exposed. |
| `[i]` / `.i` on **array elements** (`Btn:cc.Button.clickEvents[0].handler`) | ✅ | ❌ | copse2 reads a whole member; drill into the returned value yourself. On Cocos the same goes for `Label._color.r`. `get` answers `member-path`. |
| Literal-first node match (a node actually named `Cell[0]`) | ✅ (full-path-first) | ❌ | copse2's parser **always** treats a trailing `[i]` as an index, so it can't address a node whose name literally ends in `[0]`. |
| Real component class names (`cc.Label`, `ShopController`) | ✅ (from source/`.meta`) | ⚠️ minified | Release builds mangle `constructor.name` to `t`/`e`/`n`. coir keeps the real name; `getComponent('Label')` and serialized ClickEvent handler names still resolve at runtime. |

**Behavioral divergence — ambiguity:** a bare same-name path (`Canvas/Item` when there are several
`Item` siblings) is **refused** by coir (it asks for an explicit `[i]`), but copse2's `resolve` **silently
picks the first** (`[0]`). Prefer an explicit `[i]` for selectors you hand between the tools. (coir's
`test/selectors.test.js` asserts the refusal; copse2's asserts the first-pick.)

A selector that can't be read answers `{ok:false}` like any other failure: `bad-selector` (no `:Comp.member`), `no-member`
(`X:cc.Label`, the member is missing), `no-component`, `member-path`, `not-found`.

## What copse2 ADDS

| Feature | Syntax | Notes |
|---|---|---|
| `Node` pseudo-component | `Canvas/Panel:Node.active` | coir writes `Canvas/Panel._active`; here that is `bad-selector`, with the right form in `error`. Read a **node intrinsic** (`active`, `opacity`, `scale`, …) through the member grammar, as if `Node` were a component. copse2-only — coir addresses node fields differently. |

## Interop / round-trip

The reliable bridge is the **node-path segment**: a selector coir emits (`locSelector` /
`tree`) resolves in copse2 as long as it stays within the shared core above. In practice:

- **Node paths transfer** (unique names and `[i]` siblings). `test/selectors.test.js` keeps an
  interop corpus of coir-shaped paths asserted to resolve in copse2.
- **Component names do NOT transfer on release builds** — join on the **method name** instead
  (it's serialized, minify-proof). That is what arbor's coverage join does: cross-reference on `(nodePath, method)`, let coir supply the real class name.
- **`[i]` can drift** — both tools compute the index independently (copse2: child order at
  runtime; coir: from the prefab/scene JSON). For unique names it's a non-issue; for `[i]`
  paths, treat a near-miss as *ambiguous*, not *absent* (the coverage join does this — it
  fuzzy-matches by name and flags >1 candidate rather than guessing).

Changing the parsing (`resolve`, `splitMember` in `src/core/index.js`) means changing `test/selectors.test.js`, this page and coir.
