// The known-truth harness itself, small and seeded so it runs in about a second. The bounds are the findings it exists to show.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mulberry32, normalFrom, PROFILES, singleBatch, phases, againstHistory, runAll, render } from '../../scripts/simulate-stats.js';

const TRIALS = 400;

test('the generator is reproducible and its normal draws are standard normal', () => {
  const a = mulberry32(7), b = mulberry32(7);
  assert.deepEqual(Array.from({ length: 5 }, a), Array.from({ length: 5 }, b));
  const norm = normalFrom(mulberry32(1)), xs = Array.from({ length: 20000 }, norm);
  const m = xs.reduce((p, c) => p + c, 0) / xs.length, sd = Math.sqrt(xs.reduce((p, c) => p + (c - m) ** 2, 0) / xs.length);
  assert.ok(Math.abs(m) < 0.03 && Math.abs(sd - 1) < 0.03, `mean ${m}, sd ${sd}`);
});

test('independent runs (ICC 0): the pooled comparison keeps false alarms near the nominal 5%', () => {
  const r = singleBatch({ profile: PROFILES['lcp-like'], icc: 0, runs: 5, multiple: 0, trials: TRIALS, seed: 11 });
  assert.ok(r.any <= 0.08, `${r.any}`);
});

test('finding: when runs of a batch share conditions (ICC 0.5), pooling them multiplies false alarms', () => {
  const at = (icc) => singleBatch({ profile: PROFILES['lcp-like'], icc, runs: 5, multiple: 0, trials: TRIALS, seed: 12 }).any;
  assert.ok(at(0.5) > at(0) + 0.1, `ICC 0: ${at(0)}, ICC 0.5: ${at(0.5)}`);
});

test('phases (one median per batch) and the history reference stay near 5% false alarms even at ICC 0.8', () => {
  const p = phases({ profile: PROFILES['lcp-like'], icc: 0.8, runs: 5, batches: 8, multiple: 0, trials: TRIALS, seed: 13 });
  const h = againstHistory({ profile: PROFILES['lcp-like'], icc: 0.8, runs: 5, history: 8, multiple: 0, trials: TRIALS, seed: 14 });
  assert.ok(p.any <= 0.10, `phases ${p.any}`);
  assert.ok(h.any <= 0.11, `history ${h.any}`);
});

test('a metric whose spread is far below its minimum change is never a false alarm and is always caught at 3x', () => {
  const quiet = { profile: PROFILES.tight, icc: 0.2, runs: 5, trials: TRIALS, seed: 15 };
  assert.equal(singleBatch({ ...quiet, multiple: 0 }).any, 0);
  assert.ok(singleBatch({ ...quiet, multiple: 3 }).worse >= 0.99);
});

test('the full report renders all four sections', () => {
  const text = render(runAll({ trials: 20, seed: 2 }));
  for (const h of ['## Two single batches', '## Two phases', '## This batch against the medians', '## Headline over 10 tests']) assert.ok(text.includes(h), h);
});

import { headline } from '../../scripts/simulate-stats.js';

test('the production history rule: false alarms stay near 5% at every ICC, and a quiet metric is always caught at 2x', () => {
  for (const icc of [0, 0.5, 0.8]) {
    const h = againstHistory({ profile: PROFILES['lcp-like'], icc, runs: 5, history: 8, multiple: 0, trials: TRIALS, seed: 20 + icc * 10 });
    assert.ok(h.any <= 0.10, `ICC ${icc}: ${h.any}`);
  }
  const quiet = againstHistory({ profile: PROFILES.tight, icc: 0.8, runs: 5, history: 5, multiple: 2, trials: TRIALS, seed: 31 });
  assert.ok(quiet.worse >= 0.97, `${quiet.worse}`);
});

test('the headline over 10 tests: the history rule with a lead keeps false "worse" low even when load is shared across tests, where today\'s rule does not', () => {
  const at = (icc, shared) => headline({ profile: PROFILES['lcp-like'], icc, runs: 5, tests: 10, shared, multiple: 0, trials: 300, seed: 40 });
  const mid = at(0.5, 0.5);
  assert.ok(mid.history.worse <= 0.10, `history ${mid.history.worse}`);
  assert.ok(mid.current.worse >= 0.25, `current ${mid.current.worse}`);
  const tight = headline({ profile: PROFILES.tight, icc: 0.5, runs: 5, tests: 10, shared: 0.5, multiple: 2, trials: 100, seed: 41 });
  assert.ok(tight.history.worse >= 0.97, `${tight.history.worse}`);
});

import { drift } from '../../scripts/simulate-stats.js';

test('a slow decline: a fixed baseline catches it where the rolling reference follows it, and neither false-alarms without one', () => {
  for (const icc of [0, 0.5]) {
    const none = drift({ profile: PROFILES['lcp-like'], icc, runs: 5, step: 0, trials: TRIALS, seed: 50 + icc * 10 });
    assert.ok(none.rolling <= 0.10 && none.baseline <= 0.10, JSON.stringify(none));
  }
  const quiet = drift({ profile: PROFILES.tight, icc: 0.5, runs: 5, step: 0.25, trials: TRIALS, seed: 52 });
  assert.ok(quiet.baseline >= 0.97 && quiet.rolling <= 0.15, JSON.stringify(quiet));
  const noisy = drift({ profile: PROFILES['lcp-like'], icc: 0, runs: 5, step: 0.25, trials: TRIALS, seed: 53 });
  assert.ok(noisy.baseline >= 2 * noisy.rolling, JSON.stringify(noisy));
});
