// Coverage for the live node-tree recorder (src/cocos/tree-record.js) — the continuous-stream drain() that
// returns only the nodes whose active/position/opacity/label changed since the last drain, + removed refs.
// Pure over an injected takeSnapshot(), so it's testable without a live engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTreeRecorder } from '../src/cocos/tree-record.js';

test('drain: base first, then only changed nodes + removed refs; non-recorder fields ignored', () => {
  const frames = [
    [{ ref: 'C/Bg', active: true, position: [0, 0] }, { ref: 'C/Play', active: true, position: [10, 10], label: 'PLAY', button: true, interactable: true }],
    // Play.position moves, Bg unchanged; button/interactable churn must NOT count as a change
    [{ ref: 'C/Bg', active: true, position: [0, 0] }, { ref: 'C/Play', active: true, position: [10, 20], label: 'PLAY', button: true, interactable: false }],
    // Play gone, Coin added
    [{ ref: 'C/Bg', active: true, position: [0, 0] }, { ref: 'C/Coin', active: true, position: [5, 5], opacity: 128 }],
    // nothing changes
    [{ ref: 'C/Bg', active: true, position: [0, 0] }, { ref: 'C/Coin', active: true, position: [5, 5], opacity: 128 }],
  ];
  let i = 0; const rec = makeTreeRecorder(() => frames[i]);
  rec.start();

  i = 0; let d = rec.drain();
  assert.equal(d.base, true);
  assert.deepEqual(d.changed.map((c) => c.ref).sort(), ['C/Bg', 'C/Play']); // everything on the first drain
  assert.ok(!('button' in d.changed.find((c) => c.ref === 'C/Play'))); // only recorder fields projected
  assert.deepEqual(d.removed, []);

  i = 1; d = rec.drain();
  assert.equal(d.base, false);
  assert.deepEqual(d.changed.map((c) => c.ref), ['C/Play']);      // only Play moved (interactable flip ignored)
  assert.deepEqual(d.changed[0].position, [10, 20]);
  assert.deepEqual(d.removed, []);

  i = 2; d = rec.drain();
  assert.deepEqual(d.changed.map((c) => c.ref), ['C/Coin']);      // Coin added
  assert.deepEqual(d.removed, ['C/Play']);                         // Play removed

  i = 3; d = rec.drain();
  assert.deepEqual(d.changed, []);                                 // steady state → empty delta
  assert.deepEqual(d.removed, []);
});

test('start() resets the baseline (next drain is base again); null snapshot tolerated', () => {
  const rec = makeTreeRecorder(() => null);
  const d = rec.drain(); assert.equal(d.base, true); assert.deepEqual(d.changed, []); assert.deepEqual(d.removed, []);
});
