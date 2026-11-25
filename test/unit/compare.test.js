import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareColumns, csvFromMeasurements, comparability } from '../../src/reports.js';
import { lhRun, runsOf, column, batchRow } from '../helpers/factory.js';

const S = { unstableCvPct: 10 };
const row = (cmp, key, id) => cmp.tests.find((t) => t.key.includes(key)).rows.find((r) => r.id === id);

test('compare: TBT 29 → 77 ms is within noise, a zero-baseline TBT regression is Worse', () => {
  const c1 = column('#1', [...runsOf([25, 29, 31, 28, 30], 'tbt', { batch: 1 }), ...runsOf([0, 0, 0, 0, 0], 'tbt', { batch: 1, url: 'https://z.test/' })]);
  const c2 = column('#2', [...runsOf([70, 77, 80, 75, 79], 'tbt', { batch: 2 }), ...runsOf([380, 400, 410, 420, 390], 'tbt', { batch: 2, url: 'https://z.test/' })]);
  const cmp = compareColumns([c1, c2], S);
  assert.equal(row(cmp, 'a.test', 'tbt').assessment, 'Within noise');
  assert.equal(row(cmp, 'z.test', 'tbt').assessment, 'Worse (indicative)'); // one batch against one: an indication, not a verdict
});

test('compare: "At a glance" only summarises tests present in every column', () => {
  const pageA = (b, lcp) => runsOf([lcp, lcp, lcp], 'lcp', { batch: b, url: 'https://a.test/' });
  const c1 = column('#1', pageA(1, 2000));
  // Column 2 crawled extra slow pages; they must not drag its glance median.
  const c2 = column('#2', [...pageA(2, 2000), ...['x', 'y', 'z', 'w'].flatMap((p) => runsOf([9000, 9000, 9000], 'lcp', { batch: 2, url: `https://a.test/${p}` }))]);
  const cmp = compareColumns([c1, c2], S);
  assert.equal(cmp.commonTests, 1);
  assert.equal(cmp.testsAnywhere, 5);
  assert.deepEqual(cmp.glance.map((g) => g.lcp), [2000, 2000]);
  assert.deepEqual(cmp.glance.map((g) => g.tests), [1, 1]);
  assert.equal(cmp.glance[1].testsTotal, 5);
});

test('compare: glance median is a true median for an even number of tests', () => {
  const mk = (b) => [1000, 2000, 3000, 4000].flatMap((lcp, i) => runsOf([lcp, lcp, lcp], 'lcp', { batch: b, url: `https://a.test/${i}` }));
  const cmp = compareColumns([column('#1', mk(1)), column('#2', mk(2))], S);
  assert.equal(cmp.glance[0].lcp, 2500);
});

test('compare: phases use one median per batch, and few batches means low confidence', () => {
  const phase = (batchIds, lcp) => batchIds.flatMap((b) => runsOf([lcp, lcp + 10, lcp - 10, lcp + 5, lcp - 5], 'lcp', { batch: b }));
  // 2 batches per phase → 2 samples each → low confidence even though 10 runs per side.
  let cmp = compareColumns([column('P1', phase([1, 2], 2000), { kind: 'phase' }), column('P2', phase([3, 4], 2600), { kind: 'phase' })], S);
  assert.equal(row(cmp, 'a.test', 'lcp').assessment, 'Worse (low confidence)');
  // 4 batches per phase is enough.
  cmp = compareColumns([column('P1', phase([1, 2, 3, 4], 2000), { kind: 'phase' }), column('P2', phase([5, 6, 7, 8], 2600), { kind: 'phase' })], S);
  assert.equal(row(cmp, 'a.test', 'lcp').assessment, 'Worse');
});

test('compare: settings drift produces warnings', () => {
  const c1 = column('#1', runsOf([2000, 2000, 2000], 'lcp', { batch: 1, env: { chromeVersion: '140.0.0.1', throttling: { rttMs: 150 } } }));
  const c2 = column('#2', runsOf([2000, 2000, 2000], 'lcp', { batch: 2, env: { chromeVersion: '141.0.0.1', throttling: { rttMs: 40 }, lighthouseVersion: '14.0.0' } }));
  const w = compareColumns([c1, c2], S).tests[0].warnings.join(' | ');
  assert.match(w, /Lighthouse version differs/);
  assert.match(w, /Chrome major version differs/);
  assert.match(w, /throttling values differ/);
});

test('CSV: cells that would run as spreadsheet formulas are neutralised', () => {
  const m = lhRun({ url: '=HYPERLINK("http://evil.test","x")' });
  m.error = '@SUM(A1)';
  const bad = lhRun({ url: '+cmd|calc' });
  bad.error = '-1+1';
  const csv = csvFromMeasurements([m, bad]);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil.test"",""x"")"`), csv);
  assert.ok(csv.includes("'@SUM(A1)"));
  assert.ok(csv.includes("'+cmd|calc"));
  assert.ok(csv.includes("'-1+1"));
  for (const line of csv.trim().split('\n').slice(1)) for (const c of line.split(',')) assert.doesNotMatch(c, /^[=+@]/);
  // Numbers stay numbers.
  assert.ok(csv.includes(',0.05,'));
});

test('compare: a noisy test says how big a change it could have shown', () => {
  const c1 = column('#1', runsOf([631, 640, 757, 760, 763], 'lcp', { batch: 1 }));
  const c2 = column('#2', runsOf([650, 660, 770, 775, 780], 'lcp', { batch: 2 }));
  const cmp = compareColumns([c1, c2], S);
  const lcp = row(cmp, 'a.test', 'lcp');
  assert.equal(lcp.assessment, 'Within noise');
  assert.ok(lcp.detectable > 150, String(lcp.detectable));
});

// ---- the comparability contract: a change is only called better or worse when the two columns were measured alike ----
const LCP_BASE = [2000, 2010, 1990, 2005, 1995], LCP_WORSE = [2600, 2610, 2590, 2605, 2595];
const pair = (envA = {}, envB = {}, opts = {}) => {
  const a = column('#1', runsOf(LCP_BASE, 'lcp', { batch: 1, env: envA }), opts.a), b = column('#2', runsOf(LCP_WORSE, 'lcp', { batch: 2, env: envB }), opts.b);
  return compareColumns([a, b], S).tests[0];
};
const lcpRow = (t) => t.rows.find((r) => r.id === 'lcp');

test('comparable: measured alike, an ordinary verdict', () => {
  const t = pair();
  assert.deepEqual([t.comparability.level, lcpRow(t).assessment], ['comparable', 'Worse (indicative)']);
});

test('qualified: a different Chrome major keeps the direction but says the conditions differ', () => {
  const t = pair({ chromeVersion: '140.0.0.1' }, { chromeVersion: '141.0.0.1' });
  assert.equal(t.comparability.level, 'qualified');
  assert.match(t.comparability.reasons.join(' '), /Chrome major version differs \(140 vs 141\)/);
  assert.equal(lcpRow(t).assessment, 'Worse (conditions differ)');
});

test('qualified: a minor Lighthouse version, a warm-up on in one column only, a machine 20% faster or slower, another final page', () => {
  assert.equal(pair({ lighthouseVersion: '13.5.0' }, { lighthouseVersion: '13.6.0' }).comparability.level, 'qualified');
  const off = { config: { plan: { runs: 5, method: 'simulate', warmup: false } } };
  assert.match(pair({}, {}, { b: { batches: [batchRow(2, off)] } }).comparability.reasons.join(' '), /warm-up/);
  assert.match(pair({ benchmarkIndex: 2000 }, { benchmarkIndex: 1400 }).comparability.reasons.join(' '), /machine speed differs by 30%/);
  assert.equal(pair({ benchmarkIndex: 2000 }, { benchmarkIndex: 1700 }).comparability.level, 'comparable'); // 15%: within normal drift
  const moved = pair({ finalUrl: 'https://a.test/' }, { finalUrl: 'https://www.a.test/en' });
  assert.equal(moved.comparability.level, 'qualified');
  assert.match(moved.comparability.reasons.join(' '), /ended at a different address/);
});

test('not comparable: other emulation or throttling values, another throttling method, another Lighthouse major: no better or worse at all', () => {
  for (const [a, b, why] of [
    [{ throttling: { cpuSlowdownMultiplier: 4 } }, { throttling: { cpuSlowdownMultiplier: 6 } }, /emulation or network throttling values differ/],
    [{ throttlingMethod: 'simulate' }, { throttlingMethod: 'devtools' }, /throttling method differs \(simulate vs devtools\)/],
    [{ lighthouseVersion: '12.8.0' }, { lighthouseVersion: '13.5.0' }, /Lighthouse major version differs \(12 vs 13\)/],
  ]) {
    const t = pair(a, b);
    assert.equal(t.comparability.level, 'not-comparable');
    assert.match(t.comparability.reasons.join(' '), why);
    assert.ok(t.rows.length && t.rows.every((r) => r.assessment === 'Not comparable' && r.confident === false), t.rows.map((r) => r.assessment).join());
  }
});

test('comparability(): the not-comparable reasons come first, and a column with no recorded value never differs', () => {
  const sig = (o) => ({ versions: '13.5.0', lhMajor: '13', chrome: '141', emulation: 'E', method: 'simulate', warmup: 'on', speed: 2000, final: 'https://a.test/', ...o });
  assert.deepEqual(comparability(sig(), sig()), { level: 'comparable', reasons: [] });
  const both = comparability(sig(), sig({ chrome: '142', method: 'devtools' }));
  assert.equal(both.level, 'not-comparable');
  assert.match(both.reasons[0], /throttling method/);
  assert.match(both.reasons[1], /Chrome/);
  assert.equal(comparability(sig(), sig({ final: '', method: '', speed: null })).level, 'comparable');
});
