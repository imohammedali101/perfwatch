// Batch and compare reports judged against the spread of earlier batches, end to end from database rows.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, buildCompareReport, reportRuns, COMPARISON_METHOD } from '../../src/reports.js';
import { seedBatch } from '../helpers/seed.js';

const OFFSETS = [0, 30, -20, 15, -35, 10];
const lcps = (shift = 0) => [2000, 2010, 1990, 2005, 1995].map((v) => v + shift);
const earlier = OFFSETS.map((o) => seedBatch(lcps(o)));
const steady = seedBatch(lcps(5));
const slow = seedBatch(lcps(600));

test('a batch report judges the batch against the earlier batches and shows the range they vary in', () => {
  const r = buildReport('batch', slow);
  const lcp = r.json.comparison.tests[0].rows.find((x) => x.id === 'lcp');
  assert.equal(lcp.assessment, 'Worse');
  assert.equal(r.json.comparison.tests[0].reference.k, 7);
  assert.equal(r.json.method, COMPARISON_METHOD);
  assert.match(r.markdown, /This batch and the 7 previous batches of the same plan \(/);
  assert.match(r.markdown, /\| Expected range \|/);
  assert.match(r.markdown, /95% prediction interval/);
  assert.doesNotMatch(r.markdown, /\(indicative\)/);
});

test('an ordinary batch reads as within noise against the same history', () => {
  const lcp = buildReport('batch', steady).json.comparison.tests[0].rows.find((x) => x.id === 'lcp');
  assert.equal(lcp.assessment, 'Within noise');
});

test('the first batches of a plan are indicative, and a long history shows only the latest columns', () => {
  const second = buildReport('batch', earlier[1]); // one earlier batch
  const lcp = second.json.comparison.tests[0].rows.find((x) => x.id === 'lcp');
  assert.ok(['Within noise', 'Better (indicative)', 'Worse (indicative)'].includes(lcp.assessment), lcp.assessment);
  const md = buildReport('batch', slow).markdown;
  assert.equal(second.json.comparison.calibrated, false);
  assert.match(md, /The latest 7 of 8 columns are shown/);
});

test('the headline of a comparison across chosen batches needs a calibrated lead, and one test is enough for a single-page site', () => {
  const c = buildCompareReport({ batches: [...earlier, slow].join(',') });
  assert.equal(c.verdict.label, 'Got worse');
  assert.equal(c.json.method, COMPARISON_METHOD);
  assert.equal(buildCompareReport({ batches: [...earlier, steady].join(',') }).verdict.label, 'Mostly unchanged');
  assert.equal(buildCompareReport({ batches: `${earlier[0]},${slow}` }).verdict.label, 'Indicative only');
});

test('reportRuns counts the earlier batches a batch report reads, so the server picks inline or worker correctly', () => {
  assert.equal(reportRuns('batch', slow), 5 * 8);
  assert.equal(reportRuns('batch', earlier[0]), 5);
});
