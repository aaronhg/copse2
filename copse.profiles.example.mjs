// copse.profiles.example.mjs — the FORMAT of a profile, shown on a MADE-UP framework ("Acme MVC").
// Nothing here matches a real game: copy it to copse.profiles.mjs (git-ignored, auto-loaded) and write
// your own. Full reference: docs/PROFILES.md.
//
// A profile tells copse2 two things about one framework / game template:
//   helpers — names put in scope for EVERY eval, so the AI writes `state()` instead of rediscovering how
//             to reach the game's model each session. They show on the interface card (connect / help()),
//             each LIVE-checked on the page, so a stale helper reads ✗ instead of answering wrong.
//   enter   — how a freshly loaded game reaches a playable state. One recipe covers games with and
//             without an intro gate: a step whose `when` never holds simply never fires.
//
// Every field is a JS SOURCE STRING (or a closure-free function, which copse2 turns into its source):
// it runs IN THE PAGE, where this module's variables don't exist. Inside it, the builtins (find, walk,
// synthTap, sleep, until, hook, unhookAll, help) and the other helpers are bare names.
//
// Check without a browser:   copse2 profiles
// See it on a live game:     copse2 help <url>      (or the `interface` field connect returns)

export default [
  {
    kind: 'acme-mvc',

    // Does this profile apply to the page? The FIRST profile whose detect is truthy wins; a profile
    // without detect applies everywhere (put it last). Keep it side-effect free — it runs on every boot.
    detect: '!!(globalThis.acme && globalThis.acme.App && globalThis.acme.App.current)',

    helpers: {
      // sig + doc go on the card; check is evaluated live (null/undefined/throw → ✗).
      model: {
        sig: 'model(name)',
        doc: "a registered model by name, e.g. model('Wallet').balance",
        impl: '(name) => acme.App.current.models.get(name)',
        check: "model('Session')",
      },
      send: {
        sig: 'send(event, payload?)',
        doc: 'dispatch an app event through the bus (what the game itself does on input)',
        impl: '(event, payload) => acme.App.current.bus.emit(event, payload)',
      },
      phase: {
        sig: 'phase()',
        doc: "the app's flow phase: 'boot' | 'title' | 'ready' | 'busy'",
        impl: "() => model('Session') && model('Session').phase",   // helpers call each other by bare name
        check: 'phase()',
      },
      // a closure-free function works too — copse2 sends its source text
      startButton: {
        sig: 'startButton()',
        doc: 'the title screen start button node, wherever the scene puts it (null when not shown)',
        impl: () => walk((n) => n.name === 'StartButton' && n.activeInHierarchy), // eslint-disable-line no-undef
      },
    },

    // scripts that must run BEFORE the game's own (all profiles' preboot are registered — `match` keeps each
    // to its frames). One-off instead? connect({ preboot }) / reload({ preboot }) / --preboot, nothing saved.
    preboot: {
      forceLang: { match: 'acme-game', src: "window.ACME_LANG = 'en';" },
    },

    // helpers for the OUTER page (the game sits in a cross-origin iframe and can't reach it): run with
    // eval({ expr, frame: 'top' }); $ / $$ / rect / sleep / until are in scope there
    top: {
      helpers: {
        dialogOk: { sig: 'dialogOk()', doc: "the container dialog's OK button", impl: "() => $('.acme-dialog .ok')", check: '$("body")' },
        dialogOkAt: { sig: 'dialogOkAt()', doc: 'where a real click would land', impl: '() => rect(dialogOk())' },
      },
    },

    enter: {
      done: "phase() === 'ready'",
      steps: [
        // games WITH a title gate tap through it; games without one never show the button → never fires
        { name: 'tapStart', when: '!!startButton()', do: 'synthTap(startButton())' },
      ],
      timeout: 60000,   // ms before connect reports enter.status = 'timeout'
      interval: 500,    // ms between ticks
    },
  },
];
