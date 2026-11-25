import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quantile, summarize, rate, mannWhitneyU, assessChange, labGroups, verdict, median, fmt, varianceComponents } from '../../src/stats.js';
import { METRICS } from '../../src/presets.js';
import { lhRun } from '../helpers/factory.js';

const close = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('quantile interpolates and handles edges', () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([7], 0.95), 7);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  close(quantile([10, 20, 30, 40, 50], 0.95), 48);
});

test('median ignores non-numbers and averages the middle pair', () => {
  assert.equal(median([3, null, 1, NaN, 2, 'x']), 2);
  assert.equal(median([1, 2, 3, 10]), 2.5);
  assert.equal(median([]), null);
});

test('summarize: n, spread, p95 only from 20 samples, outliers', () => {
  assert.deepEqual(summarize([]), { n: 0 });
  const s = summarize([100, 100, 100, 100, 500]);
  assert.equal(s.n, 5);
  assert.equal(s.median, 100);
  assert.equal(s.outliers, 1); // 500 > 2 × median
  assert.equal(s.p95, null);
  assert.ok(summarize(Array.from({ length: 20 }, (_, i) => i)).p95 != null);
  assert.equal(summarize([50, 10, 50], { higherBetter: true }).outliers, 1); // 10 < median / 2
  assert.equal(summarize([5]).std, 0);
});

test('rate: boundaries are inclusive for good and exclusive for poor', () => {
  assert.equal(rate(METRICS.lcp, 2500), 'good');
  assert.equal(rate(METRICS.lcp, 2501), 'ni');
  assert.equal(rate(METRICS.lcp, 4000), 'ni');
  assert.equal(rate(METRICS.lcp, 4001), 'poor');
  assert.equal(rate(METRICS.score, 90), 'good');
  assert.equal(rate(METRICS.score, 50), 'ni');
  assert.equal(rate(METRICS.score, 49), 'poor');
  assert.equal(rate(METRICS.bytes, 10), null);
  assert.equal(rate(METRICS.lcp, null), null);
});

test('Mann–Whitney exact p-values match reference values', () => {
  close(mannWhitneyU([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]).p, 2 / 252);
  close(mannWhitneyU([1, 2, 3], [4, 5, 6]).p, 0.1);
  close(mannWhitneyU([1, 3, 5, 7, 9], [2, 4, 6, 8, 10]).p, 174 / 252);
  assert.equal(mannWhitneyU([1, 3, 5, 7, 9], [2, 4, 6, 8, 10]).u, 10);
  assert.equal(mannWhitneyU([], [1]).p, null);
});

test('Mann–Whitney normal approximation with ties', () => {
  const { p } = mannWhitneyU([1, 1, 2, 2, 3], [4, 4, 5, 5, 6]);
  assert.ok(p > 0.005 && p < 0.05, `p = ${p}`);
  assert.equal(mannWhitneyU([0, 0, 0, 0, 0], [0, 0, 0, 0, 0]).p, 1);
});

test('assessChange: the reported false alarm (TBT 29 → 77 ms) is within noise', () => {
  const r = assessChange(METRICS.tbt, [25, 29, 31, 28, 30], [70, 77, 80, 75, 79]);
  assert.equal(r.assessment, 'Within noise');
  assert.equal(r.diff, 48);
});

test('assessChange: a regression from a zero baseline is caught (TBT 0 → 400, CLS 0 → 0.3)', () => {
  assert.equal(assessChange(METRICS.tbt, [0, 0, 0, 0, 0], [380, 400, 410, 420, 390]).assessment, 'Worse');
  const cls = assessChange(METRICS.cls, [0, 0, 0, 0, 0], [0.3, 0.29, 0.31, 0.3, 0.32]);
  assert.equal(cls.assessment, 'Worse');
  assert.equal(cls.changePct, null);
});

test('assessChange: direction, significance and low confidence', () => {
  assert.equal(assessChange(METRICS.lcp, [2000, 2010, 1990, 2005, 1995], [2600, 2620, 2590, 2610, 2605]).assessment, 'Worse');
  assert.equal(assessChange(METRICS.lcp, [2600, 2620, 2590, 2610, 2605], [2000, 2010, 1990, 2005, 1995]).assessment, 'Better');
  assert.equal(assessChange(METRICS.score, [70, 71, 70, 69, 70], [90, 91, 90, 92, 90]).assessment, 'Better');
  assert.equal(assessChange(METRICS.lcp, [2000, 2000], [3000, 3000]).assessment, 'Worse (low confidence)');
  assert.equal(assessChange(METRICS.lcp, [2000, 2000, 2000, 2000, 2000], [2000, 2000, 2000, 2000, 2000]).assessment, 'Within noise');
  // Medians far apart but the samples overlap heavily: not significant.
  assert.equal(assessChange(METRICS.lcp, [1500, 2000, 2400, 3500, 4000], [1600, 2100, 2600, 3600, 4100]).assessment, 'Within noise');
  // 5% of a large baseline beats the absolute minimum.
  assert.equal(assessChange(METRICS.lcp, [10000, 10000, 10000, 10000, 10000], [10400, 10400, 10400, 10400, 10400]).assessment, 'Within noise');
  assert.equal(assessChange(METRICS.lcp, [], [1]), null);
});

test('labGroups: grouping, warm-up exclusion, flags', () => {
  const rows = [
    lhRun({ warmup: true, lcp: 9999 }),
    ...[2000, 2010, 1990, 2005].map((lcp) => lhRun({ lcp })),
    lhRun({ ok: false }),
    lhRun({ lcp: 2000, env: { benchmarkIndex: 1500, chromeVersion: '142.0.0.0' } }),
    lhRun({ url: 'https://b.test/', lcp: 3000 }),
  ];
  const g = labGroups(rows, { unstableCvPct: 10 });
  assert.equal(g.length, 2);
  const a = g.find((x) => x.url === 'https://a.test/');
  assert.equal(a.n, 5);
  assert.equal(a.failed, 1);
  assert.equal(a.metrics.lcp.median, 2000);
  assert.ok(a.flags.some((f) => /more than 20% from the median/.test(f.text)));
  assert.ok(a.flags.some((f) => /Mixed Chrome versions \(141, 142\)/.test(f.text)));
  const b = g.find((x) => x.url === 'https://b.test/');
  assert.equal(b.reliable, false); // only 1 run
  assert.equal(verdict(g).label, 'Unreliable');
  assert.equal(verdict([]).label, 'No data');
});

test('fmt formats units', () => {
  assert.equal(fmt('lcp', 2500), '2.50 s');
  assert.equal(fmt('tbt', 49.6), '50 ms');
  assert.equal(fmt('cls', 0.1), '0.100');
  assert.equal(fmt('bytes', 2048), '2.00 MB');
  assert.equal(fmt('lcp', null), '–');
});

test('detectableChange: textbook minimum detectable difference from the spread', async () => {
  const { detectableChange } = await import('../../src/stats.js');
  // Bimodal LCP like the accuracy run (≈ 635 / 760 ms), 5 runs per side.
  const a = [631, 640, 757, 760, 763], b = [790, 795, 1053, 1060, 1065];
  const d = detectableChange(a, b);
  assert.ok(d > 150 && d < 400, `detectable ${d}`);
  assert.equal(detectableChange([1, 2, 3], [1, 2, 3]), null); // too few samples to know the spread
  assert.equal(detectableChange([5, 5, 5, 5], [5, 5, 5, 5]), 0);
  // More runs → smaller detectable change for the same spread.
  const spread = (n) => Array.from({ length: n }, (_, i) => 2000 + (i % 2 ? 100 : -100));
  assert.ok(detectableChange(spread(9), spread(9)) < detectableChange(spread(5), spread(5)));
  const r = assessChange(METRICS.lcp, a, [700, 705, 770, 775, 780]);
  assert.equal(r.assessment, 'Within noise');
  assert.ok(r.detectable > r.threshold);
});

test('varianceComponents: separates variation between batches from variation between runs of one batch', () => {
  // Exact by construction: three batches whose runs are (m-1, m, m+1): within variance 1, batch means 100, 110, 120.
  const g = [[99, 100, 101], [109, 110, 111], [119, 120, 121]];
  const v = varianceComponents(g);
  close(v.within, 1); close(v.between, 100 - 1 / 3); close(v.icc, (100 - 1 / 3) / (100 - 1 / 3 + 1)); assert.deepEqual([v.k, v.n], [3, 9]);
  // Identical batches have no between-batch variance, whatever their run noise.
  const same = varianceComponents([[1, 2, 3], [3, 1, 2], [2, 3, 1]]);
  close(same.between, 0); close(same.icc, 0);
  // Not enough data to say anything: a single batch, or batches of one run.
  assert.equal(varianceComponents([[1, 2, 3]]), null);
  assert.equal(varianceComponents([[1], [2], [3]]), null);
  // Unbalanced groups and non-numbers are tolerated.
  const u = varianceComponents([[10, 11, 12, 13], [20, 21, NaN], [30, 31, 32]]);
  assert.ok(u.icc > 0.95 && u.k === 3 && u.n === 9, JSON.stringify(u));
});

test('labGroups flags a page whose final URL changed, and ignores query strings, fragments and a trailing slash', () => {
  const finalsOf = (...urls) => urls.map((finalUrl) => lhRun({ env: { finalUrl } }));
  const same = labGroups(finalsOf('https://a.test/page/', 'https://a.test/page?x=1#top', 'https://a.test/page'));
  assert.ok(!same[0].flags.some((f) => /Final page changed/.test(f.text)));
  const none = labGroups([lhRun(), lhRun(), lhRun()]); // no final URL recorded: nothing to compare
  assert.ok(!none[0].flags.some((f) => /Final page changed/.test(f.text)));
  const moved = labGroups(finalsOf('https://a.test/', 'https://www.a.test/', 'https://www.a.test/'));
  const flag = moved[0].flags.find((f) => /Final page changed/.test(f.text));
  assert.equal(flag.level, 'warn');
  assert.match(flag.text, /https:\/\/a\.test\/ → https:\/\/www\.a\.test\//);
});
