// Lint for what the type checker and the tests can't see. Few rules, each for a mistake that happened here:
// docs/QUALITY.md lists them with their evidence. Style is deliberately not linted.
//
// Existing violations are counted per file in eslint-suppressions.json (ESLint's bulk suppressions). A count can
// only go DOWN: one more is an error, one fewer is an error too until `npm run lint:prune` records the lower number.
import globals from 'globals';
import own from './checks/lint-rules.mjs';

const ENGINE = 'An engine layer. src/core and the files above it must run in Node over plain objects, or the tests that prove them stop meaning anything. Pass what you need through the Runtime adapter or the engine port (src/core/bridge.js).';
const DRIVER = 'The browser edge (an optional peer dep). `import "copse2"` must work without puppeteer-core installed — import it lazily, from src/cli.js or src/mcp only.';
const OTHER = 'The other engine. What both need belongs in src/core — two copies of one primitive drifted here twice (the synthetic touch camera, `visible`).';
const no = (...patterns) => ({ 'no-restricted-imports': ['error', { patterns }] });
const engines = { group: ['**/cocos/*', '**/pixi/*'], message: ENGINE };
const browser = { group: ['puppeteer-core', '**/drivers/*'], message: DRIVER };

export default [
  { ignores: ['dist/', 'reference/', 'node_modules/', 'harvest*/'] },
  {
    files: ['src/**/*.js'],
    plugins: { own },
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node, ...globals.browser, cc: 'readonly', System: 'readonly' } },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
      'own/silent-catch': 'error',
      'own/race-clears-timer': 'error',
      'own/wait-has-reason': 'error',
      'own/one-trailing-comment': 'error',
    },
  },
  { files: ['src/core/**', 'src/sensors/**', 'src/harness.js', 'src/script.js', 'src/junit.js', 'src/capabilities.js'],
    languageOptions: { globals: { cc: 'off', System: 'off', window: 'off', document: 'off' } }, rules: no(engines, browser) },
  { files: ['src/cocos/**'], rules: no({ group: ['**/pixi/*'], message: OTHER }, browser) },
  { files: ['src/pixi/**'], rules: no({ group: ['**/cocos/*'], message: OTHER }, browser) },
  { files: ['src/index.js', 'src/cli.js', 'src/mcp/**'], rules: no(browser) },
];
