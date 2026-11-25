// A batch against the spread of earlier batches (prediction interval), the effect-size interval for phases, the headline lead.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessAgainstHistory, hodgesLehmann, headlineLead, t975 } from '../../src/stats.js';

const close = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('t975: tabulated to 30 degrees of freedom, then close to the normal 1.96', () => {
  assert.equal(t975(1), 12.706);
  assert.equal(t975(4), 2.776);
  assert.equal(t975(30), 2.042);
  close(t975(60), 2.0, 0.01);
});

test('assessAgainstHistory: outside the earlier batches\' own spread is a change, inside it is noise', () => {
  const def = { mde: 10 };
  const prev = [100, 120, 80, 110, 90]; // mean 100, sd 15.81, half = 2.776 × 15.81 × √1.2 = 48.08
  const r = assessAgainstHistory(def, prev, [150, 150, 150]);
  close(r.interval[0], 100 - 48.08, 0.01);
  close(r.interval[1], 100 + 48.08, 0.01);
  assert.equal(r.assessment, 'Worse');
  assert.equal(r.k, 5);
  assert.equal(assessAgainstHistory(def, prev, [145, 145, 145]).assessment, 'Within noise'); // +45 is more than the minimum change, but inside the spread
  assert.equal(assessAgainstHistory({ ...def, higherBetter: true }, prev, [150, 150, 150]).assessment, 'Better');
  assert.equal(r.batchesNeeded, 40); // 2 × 2.8² × 250 / 10²
});

test('assessAgainstHistory: fewer than 3 earlier batches gives no reference; a thin batch or a deterministic page are handled', () => {
  assert.equal(assessAgainstHistory({ mde: 10 }, [100, 102], [150]), null);
  assert.equal(assessAgainstHistory({ mde: 10 }, [100, 102, NaN, undefined], [150]), null); // non-finite medians do not count
  assert.equal(assessAgainstHistory({ mde: 10 }, [100, 120, 80], []), null);
  assert.equal(assessAgainstHistory({ mde: 10 }, [100, 120, 80, 110], [300, 300]).assessment, 'Worse (low confidence)'); // 2 runs
  // Identical earlier batches: no spread, so only the minimum change (here 5% of 100) decides, and nothing divides by zero.
  const flat = [100, 100, 100, 100];
  assert.equal(assessAgainstHistory({ mde: 3 }, flat, [104, 104, 104]).assessment, 'Within noise');
  const w = assessAgainstHistory({ mde: 3 }, flat, [120, 120, 120]);
  assert.equal(w.assessment, 'Worse');
  assert.equal(w.batchesNeeded, null);
});

test('hodgesLehmann: the shift and an interval at the level the sample sizes can actually reach', () => {
  const r = hodgesLehmann([1, 2, 3, 4], [11, 12, 13, 14]);
  assert.equal(r.shift, 10);
  assert.deepEqual([r.low, r.high], [7, 13]); // 4 against 4 can only reach 97.1% (smallest p = 2/70)
  close(r.level, 1 - 2 / 70);
  assert.equal(hodgesLehmann([1, 2, 3], [11, 12, 13]), null, '3 against 3 cannot reach 95%');
  assert.equal(hodgesLehmann([1], [2, 3]), null);
  const big = hodgesLehmann(Array.from({ length: 40 }, (_, i) => i), Array.from({ length: 40 }, (_, i) => i + 5.5)); // normal approximation
  assert.ok(big.low < 5.5 && big.high > 5.5 && big.low > 0, JSON.stringify(big));
});

test('headlineLead: a lead that grows with the number of tests, but never more than the tests there are', () => {
  assert.deepEqual([1, 2, 3, 10, 11, 25, 100].map(headlineLead), [1, 2, 2, 2, 3, 5, 20]);
});
