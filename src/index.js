// @ts-check
// Public API. The pure core (core.js) is engine-agnostic — import it to drive a
// snapshot/press over your own Runtime adapter. runtime.js is the Cocos `cc.*`
// adapter + `install(cc)` you inject into a running game.
export { snapshot, resolve, press, get, call, reachable } from './core/index.js';
export { engineCapabilities, CONTRACT_VERSION } from './capabilities.js';
// The coir × copse2 coverage join, its ref-matching adapters and the runtime click surface moved to arbor.
// Profiles: the eval-context builtins + the framework/game helpers and enter recipe a profile contributes.
export { makeContext, installProfiles, card, enterTick, checkProfileSources, BUILTIN_DOCS } from './core/profile.js';
export { makeSamplers, foldKeyed } from './core/sampler.js';
export { cocosRuntime, install } from './cocos/runtime.js';
// The deterministic flow executor (facts, no verdict). The AI-driver LOOP moved to arbor — copse2 stays
// deterministic; a consumer builds its own plan→execute→judge loop + veto over `execute`.
export { execute, extractFacts, localDriver } from './harness.js';
export { runScript, subsetMatch } from './script.js';
export { signature, compareSignatures, detail, visualVerdict } from './sensors/pixel.js';
