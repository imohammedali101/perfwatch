import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, exitCodeFor } from '../../scripts/campaign-report.js';

const base = { startedAt: '2026-10-17T02:00:00Z', finishedAt: '2026-10-17T05:50:00Z', env: { Node: 'v24' } };
const aa = (alarms) => Object.fromEntries(['score', 'lcp', 'tbt'].map((m) => [m, { pairs: 60, alarms: m === 'lcp' ? alarms : 0, p95Diff: m === 'lcp' ? 230 : 3 }]));
const det = (lcp) => [{ regression: '+300 ms server delay', metric: 'ttfb', n: 12, worse: 12, primary: true }, { regression: '+300 ms server delay', metric: 'lcp', n: 12, worse: lcp }];

test('a clean campaign passes and still lists informational findings', () => {
  const r = buildReport({ ...base, phases: [
    { id: 'accuracy', name: 'Accuracy', status: 'PASS', seconds: 3000, json: { mde: { lcp: 100 }, evaluations: [{ take: 7, aa: aa(1), detection: det(9) }, { take: 5, aa: aa(1), detection: det(5) }], failedAttempts: 0 } },
    { id: 'soak', name: 'Soak', status: 'PASS', seconds: 6000, json: { batches: 4000, hours: 1.7, fails: [], poll: { status: { p95: 18 } }, loopP99Ms: { median: 50, max: 90 }, memory: { rssEnd: 88, retainedEnd: 17 }, growth: { dbMBPerBatch: 0.01, projectedYear: { dbMB: 360 } } } },
  ] });
  assert.equal(r.verdict, 'ALL PASSED');
  assert.ok(!r.findings.some((f) => f.severity === 'high'));
  // 5 vs 7 runs: 75% vs 42% detection is a 33-point gain, which becomes a recommendation.
  assert.match(r.findings.find((f) => /More runs help LCP/.test(f.title)).title, /42% detected with 5 runs, 75% with 7/);
  assert.match(r.markdown, /\*\*Verdict: ALL PASSED\.\*\*/);
  assert.match(r.markdown, /A year of 15-minute batches projects to 360 MB/);
});

test('failures become ranked, actionable findings', () => {
  const r = buildReport({ ...base, phases: [
    { id: 'accuracy', name: 'Accuracy', status: 'FAIL', seconds: 3000, json: { mde: { lcp: 100 }, evaluations: [{ take: 7, aa: aa(9), detection: [{ regression: 'x', metric: 'tbt', n: 12, worse: 10, primary: true }] }], failedAttempts: 3, batches: 12 } },
    { id: 'endurance', name: 'Endurance', status: 'FAIL', seconds: 3600, json: { chrome: { leftAfterLastBatch: 2, maxProcsDuringRun: 9 }, runs: { ok: 90, failed: 10 }, durationsSec: { firstThirdMean: 100, lastThirdMean: 125 } } },
    { id: 'k6', name: 'k6', status: 'TIMEOUT', seconds: 1800, fails: ['no result after 30 min'] },
    { id: 'soak', name: 'Soak', status: 'PASS', seconds: 6000, json: { batches: 100, hours: 1, fails: [], poll: { status: { p95: 80 }, report: { p95: 900, n: 5 } }, growth: { dbMBPerBatch: 0.5, projectedYear: { dbMB: 9000 } } } },
  ] });
  assert.equal(r.verdict, 'ATTENTION NEEDED');
  const titles = r.findings.map((f) => f.title).join('\n');
  assert.match(titles, /False alarms for lcp: 15%/);
  assert.match(titles, /Known regression missed: x \(tbt\)/);
  assert.match(titles, /2 PerfWatch Chrome process\(es\) left/);
  assert.match(titles, /Failed runs: 10\.0% of 100/);
  assert.match(titles, /Batch duration drifted 25\.0%/);
  assert.match(titles, /Phase timeout: k6/);
  assert.match(titles, /Status polling p95 is 80\.0 ms/);
  assert.doesNotMatch(titles, /backup take/); // no backup time is extrapolated from one sample
  const order = r.findings.map((f) => f.severity);
  assert.deepEqual(order, [...order].sort((a, b) => ['high', 'medium', 'low', 'info'].indexOf(a) - ['high', 'medium', 'low', 'info'].indexOf(b)));
  assert.match(r.findings.find((f) => /False alarms/.test(f.title)).suggestion, /METRICS\.lcp\.mde.*288/); // 230 × 1.25 = 287.5
});

test('a phase with no summary is still reported', () => {
  const r = buildReport({ ...base, phases: [{ id: 'faults', name: 'Faults', status: 'ERROR', seconds: 5, fails: ['spawn failed'] }] });
  assert.equal(r.verdict, 'ATTENTION NEEDED');
  assert.match(r.markdown, /_No summary produced\._/);
});

test('a smoke run only fails on phases that did not run or on the non-statistical checks', () => {
  const phases = [
    { id: 'accuracy', name: 'Accuracy', status: 'FAIL', seconds: 100, json: { mde: { lcp: 100 }, evaluations: [{ take: 1, aa: aa(1), detection: [] }], failedAttempts: 0 } },
    { id: 'soak', name: 'Soak', status: 'INCONCLUSIVE', seconds: 100, json: { batches: 10, hours: 0.1, fails: [], poll: { status: { p95: 80 } } } },
    { id: 'k6', name: 'k6', status: 'PASS', seconds: 100, json: { checks: [], experiments: [{ name: 'smoke', peakVUs: 2, k6MemMB: 28 }] } },
  ];
  const ok = buildReport({ ...base, mode: 'smoke', phases });
  assert.equal(ok.verdict, 'SMOKE OK');
  assert.ok(ok.findings.every((f) => f.severity === 'info'), ok.findings.map((f) => f.severity).join());
  assert.ok(!ok.findings.some((f) => /per user/.test(f.title)), 'two users must not produce a per-user memory finding');
  const failed = buildReport({ ...base, mode: 'smoke', phases: [...phases, { id: 'faults', name: 'Faults', status: 'FAIL', seconds: 1, json: { checks: [{ name: 'x', pass: false, detail: 'd' }] } }] });
  assert.equal(failed.verdict, 'ATTENTION NEEDED');
});

test('the exit code follows the verdict: success for ALL PASSED and SMOKE OK, failure for everything else', () => {
  assert.equal(exitCodeFor('ALL PASSED'), 0);
  assert.equal(exitCodeFor('SMOKE OK'), 0);
  for (const v of ['ATTENTION NEEDED', 'INCONCLUSIVE', 'IN PROGRESS']) assert.equal(exitCodeFor(v), 1, v);
});
