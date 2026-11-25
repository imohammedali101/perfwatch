// The last batch judged against the earlier batches of the same plan: which earlier batches count, and what each case reads as.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareColumns } from '../../src/reports.js';
import { runsOf, column } from '../helpers/factory.js';

const S = { unstableCvPct: 10 };
const OFFSETS = [0, 30, -20, 15, -35, 10, 25, -10, 5, -25, 20, -15];
const BASE5 = [2000, 2010, 1990, 2005, 1995];
const history = (n, { spread = 1, env = () => ({}) } = {}) => Array.from({ length: n }, (_, i) =>
  column(`#${i + 1}`, runsOf(BASE5.map((v) => v + OFFSETS[i] * spread), 'lcp', { batch: i + 1, env: env(i) })));
const latest = (shift, env = {}) => column('#now', runsOf(BASE5.map((v) => v + shift), 'lcp', { batch: 100, env }));
const lcpOf = (cmp, key = 'a.test') => cmp.tests.find((t) => t.key.includes(key)).rows.find((r) => r.id === 'lcp');

test('history: 3 or more earlier batches give a calibrated verdict with an expected range', () => {
  const worse = compareColumns([...history(6), latest(600)], S);
  assert.equal(lcpOf(worse).assessment, 'Worse');
  assert.equal(worse.tests[0].reference.k, 6);
  assert.ok(worse.calibrated && lcpOf(worse).interval[0] < 2000 && lcpOf(worse).interval[1] > 2000 && lcpOf(worse).k === 6);
  assert.equal(lcpOf(compareColumns([...history(6), latest(20)], S)).assessment, 'Within noise');
  assert.equal(compareColumns([...history(3), latest(600)], S).tests[0].reference.k, 3);
  assert.equal(compareColumns([...history(12), latest(600)], S).tests[0].reference.k, 12);
});

test('history: a noisy plan\'s own batch-to-batch spread decides, not the minimum change', () => {
  // Medians vary by about ±150 between batches: +250 is 2.5× the minimum change but ordinary for this page.
  const noisy = compareColumns([...history(8, { spread: 5 }), latest(250)], S);
  assert.equal(lcpOf(noisy).assessment, 'Within noise');
  assert.ok(lcpOf(noisy).detectable > 250, `${lcpOf(noisy).detectable}`);
  assert.equal(lcpOf(compareColumns([...history(8, { spread: 5 }), latest(900)], S)).assessment, 'Worse');
});

test('history: with fewer than 3 earlier batches a verdict is only an indication', () => {
  const two = compareColumns([...history(2), latest(600)], S);
  assert.equal(lcpOf(two).assessment, 'Worse (indicative)');
  assert.equal(two.tests[0].reference, null);
  assert.ok(two.indicative && !two.calibrated);
});

test('history: batches measured differently are left out, and the report says why; too few left means indicative', () => {
  const old = (i) => (i < 2 ? { lighthouseVersion: '12.8.0' } : {});
  const cmp = compareColumns([...history(5, { env: old }), latest(600)], S);
  assert.equal(lcpOf(cmp).assessment, 'Worse');
  assert.equal(cmp.tests[0].reference.k, 3);
  assert.equal(cmp.tests[0].reference.left, 2);
  assert.match(cmp.tests[0].reference.leftWhy.join(' '), /Lighthouse major version differs \(12 vs 13\)/);
  assert.equal(lcpOf(compareColumns([...history(4, { env: old }), latest(600)], S)).assessment, 'Worse (indicative)'); // only 2 left
});

test('history: a batch with fewer than 3 successful runs does not count towards the spread', () => {
  const cols = history(5);
  for (const i of [2, 3, 4]) cols[i] = column(`#${i + 1}`, runsOf([2000, 2010], 'lcp', { batch: i + 1 })); // 2 runs: a different statistic
  assert.equal(lcpOf(compareColumns([...cols, latest(600)], S)).assessment, 'Worse (indicative)', 'only 2 batches have a usable median');
});

test('history: identical earlier batches (a deterministic page) leave only the minimum change to decide', () => {
  const flat = Array.from({ length: 5 }, (_, i) => column(`#${i + 1}`, runsOf([2000, 2000, 2000, 2000, 2000], 'lcp', { batch: i + 1 })));
  const at = (shift) => lcpOf(compareColumns([...flat, column('#now', runsOf(Array(5).fill(2000 + shift), 'lcp', { batch: 100 }))], S));
  assert.equal(at(60).assessment, 'Within noise'); // under the 100 ms minimum change
  const w = at(300);
  assert.equal(w.assessment, 'Worse');
  assert.ok(Number.isFinite(w.interval[0]) && w.batchesNeeded === null);
});

test('history: a slower test machine qualifies the verdict instead of blaming the page', () => {
  const fast = history(5, { env: () => ({ benchmarkIndex: 2000 }) });
  const t = compareColumns([...fast, latest(600, { benchmarkIndex: 1300 })], S).tests[0];
  assert.equal(t.comparability.level, 'qualified');
  assert.match(t.comparability.reasons.join(' '), /machine speed differs/);
  assert.equal(t.rows.find((r) => r.id === 'lcp').assessment, 'Worse (conditions differ)');
});

test('history: a test that is missing from some earlier batches is counted separately', () => {
  const cols = history(5);
  cols[0] = column('#1', runsOf(BASE5, 'lcp', { batch: 1, url: 'https://other.test/' }));
  const cmp = compareColumns([...cols, latest(600)], S);
  assert.equal(cmp.tests.find((t) => t.key.includes('a.test')).reference.k, 4);
});

test('phases keep their own rule, now with an interval for the size of the change', () => {
  const phase = (ids, lcp) => ids.flatMap((b) => runsOf([lcp + b, lcp, lcp, lcp, lcp], 'lcp', { batch: b }));
  const cmp = compareColumns([column('P1', phase([1, 2, 3, 4, 5], 2000), { kind: 'phase' }), column('P2', phase([6, 7, 8, 9, 10], 2600), { kind: 'phase' })], S);
  const r = lcpOf(cmp);
  assert.equal(r.assessment, 'Worse');
  assert.ok(r.ci && r.ci.low > 400 && r.ci.high < 800 && r.ci.level >= 0.95, JSON.stringify(r.ci));
  assert.equal(cmp.tests[0].reference, null);
});
