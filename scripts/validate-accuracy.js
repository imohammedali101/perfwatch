#!/usr/bin/env node
// Measures how trustworthy PerfWatch comparisons are on THIS machine, using real Lighthouse:
//   - False alarms (A/A): the same page in consecutive batches must be "Within noise".
//   - Detection: a page with a known regression (+300 ms server delay, +300 ms main-thread work)
//     must be called "Worse" against the unchanged page measured in the same batch.
// It then suggests per-metric minimum meaningful changes (the `mde` values in src/presets.js).
// With --runs above 5 it also repeats every comparison using only the first 5 runs of each test, so
// the value of extra runs is measured from the same data.
//
// It also prints how much of the run-to-run variation is shared by all runs of one batch (the intraclass correlation, ICC).
// The local pages above are nearly deterministic, so their ICC says little about a real site. With --url the same batches
// are measured on YOUR page instead: no known regressions are injected, so only the false-alarm rate and the variation
// table are produced, and that ICC is the one that matters for how much a comparison of two single batches can be trusted.
//
// Usage: npm run validate:accuracy -- [--batches 8] [--runs 5] [--device moto-g-power] [--network slow-4g] [--json out.json] [--url https://your.site/]
// Takes roughly batches × 3 pages × (runs + 1) × 25 s (one third of that with --url). Keep the machine otherwise idle.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BATCHES = Number(arg('batches', 8)), RUNS = Number(arg('runs', 5));
const DEVICE = arg('device', 'moto-g-power'), NETWORK = arg('network', 'slow-4g');
const JSON_OUT = arg('json') ? path.resolve(arg('json')) : null;

process.env.PERFWATCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-accuracy-'));
delete process.env.PERFWATCH_LH_CHILD;
const { all, run, now } = await import('../src/db.js');
const { queuePlan, runBatchById } = await import('../src/runner.js');
const { normalizePlan, normalizeSchedule } = await import('../src/plans.js');
const { assessChange, quantile, varianceComponents } = await import('../src/stats.js');
const { METRICS } = await import('../src/presets.js');
const { startSite } = await import('../test/helpers/site.js');

const REAL_URL = arg('url');
const site = REAL_URL ? null : await startSite();
const PAGES = REAL_URL ? { base: REAL_URL } : {
  base: `${site.origin}/heavy?busy=0`,
  slowServer: `${site.origin}/heavy?busy=0&delay=300`,
  heavyScript: `${site.origin}/heavy?busy=300`,
};
if (REAL_URL) console.log(`Real-site mode: ${REAL_URL}. No known regression is injected, so only false alarms and the variation table are measured.\n`);
const METRIC_IDS = ['score', 'fcp', 'lcp', 'tbt', 'cls', 'si', 'ttfb'];

const p = normalizePlan({ urls: Object.values(PAGES), devices: [DEVICE], networks: [NETWORK], runs: RUNS, warmup: true, probe: { enabled: false } }, { regions: [] });
if (p.errors.length) throw new Error(p.errors.join('; '));
const planId = Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)', 'accuracy', JSON.stringify(p.config), JSON.stringify(normalizeSchedule({}, { defaultTimezone: 'UTC' }).schedule), now(), now()).lastInsertRowid);
console.log(`Accuracy check: ${BATCHES} batches × ${p.totalRuns} audits on ${DEVICE} / ${NETWORK} (about ${Math.ceil((BATCHES * p.estMin) / 5) * 5} min).\nData: ${process.env.PERFWATCH_DATA}\n`);

const batches = [], batchSec = [];
for (let i = 0; i < BATCHES; i++) {
  const id = queuePlan(planId, 'manual');
  const t0 = Date.now();
  await runBatchById(id);
  const failed = all("SELECT COUNT(*) AS n FROM measurements WHERE batch_id = ? AND tool = 'lighthouse' AND ok = 0", id)[0].n;
  batchSec.push((Date.now() - t0) / 1000);
  console.log(`Batch ${i + 1}/${BATCHES} finished in ${Math.round(batchSec.at(-1))} s${failed ? ` (${failed} failed attempts)` : ''}`);
  batches.push(id);
}
await site?.close();

/** The first `take` measured runs of a test in a batch. */
const samples = (batchId, url, metric, take) => all("SELECT metrics FROM measurements WHERE batch_id = ? AND url = ? AND tool = 'lighthouse' AND ok = 1 AND warmup = 0 ORDER BY id", batchId, url)
  .slice(0, take).map((r) => JSON.parse(r.metrics)[metric]).filter(Number.isFinite);
const med = (xs) => quantile([...xs].sort((a, b) => a - b), 0.5);

const regressions = REAL_URL ? [] : [
  ['+300 ms server delay', PAGES.slowServer, ['ttfb', 'lcp', 'fcp']],
  ['+300 ms main-thread work', PAGES.heavyScript, ['tbt']],
];

/** All comparisons using only the first `take` runs of every test. */
function evaluate(take) {
  const aa = {};
  for (const m of METRIC_IDS) {
    const outcomes = [], diffs = [];
    for (const url of Object.values(PAGES)) {
      for (let i = 1; i < batches.length; i++) {
        const a = samples(batches[i - 1], url, m, take), b = samples(batches[i], url, m, take);
        const r = assessChange(METRICS[m], a, b);
        if (!r) continue;
        outcomes.push(r.assessment);
        diffs.push(Math.abs(med(b) - med(a)));
      }
    }
    aa[m] = { pairs: outcomes.length, alarms: outcomes.filter((x) => x !== 'Within noise').length, p95Diff: quantile([...diffs].sort((x, y) => x - y), 0.95) };
  }
  const detection = [];
  for (const [label, url, metrics] of regressions) {
    for (const m of metrics) {
      const out = batches.map((b) => assessChange(METRICS[m], samples(b, PAGES.base, m, take), samples(b, url, m, take))?.assessment).filter(Boolean);
      detection.push({ regression: label, metric: m, n: out.length, worse: out.filter((x) => x === 'Worse').length, primary: m === metrics[0] });
    }
  }
  return { take, aa, detection };
}

const pctS = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '–');
function print(ev) {
  console.log(`\n=== Using ${ev.take} runs per test ===`);
  console.log('False alarms (A/A, target ≤ 5%)');
  console.log('metric  pairs  alarms  rate   p95 |Δ median|  current mde  suggested mde');
  for (const m of METRIC_IDS) {
    const x = ev.aa[m];
    const unit = METRICS[m].unit === 'pts' ? 1 : m === 'cls' ? 0.005 : 10;
    const suggest = x.p95Diff == null ? '–' : Math.max(unit, Math.ceil((x.p95Diff * 1.25) / unit) * unit);
    console.log(`${m.padEnd(7)} ${String(x.pairs).padStart(5)}  ${String(x.alarms).padStart(6)}  ${pctS(x.alarms, x.pairs).padStart(4)}   ${String(x.p95Diff == null ? '–' : +x.p95Diff.toFixed(3)).padStart(14)}  ${String(METRICS[m].mde).padStart(11)}  ${String(suggest).padStart(13)}`);
  }
  console.log('Detection of known regressions (target 100%)');
  for (const d of ev.detection) console.log(`${d.regression.padEnd(26)} ${d.metric.padEnd(5)} ${d.worse}/${d.n} called Worse (${pctS(d.worse, d.n)})`);
}

const evs = [evaluate(RUNS), ...(RUNS > 5 ? [evaluate(5)] : [])];
for (const ev of evs) print(ev);
console.log('(Only the first metric of each regression must be caught every time; the others show how often a smaller knock-on effect is visible.)');

// Real within-batch and between-batch variation, from every measured run: ICC near 0 means the runs of one batch are
// independent; a high ICC means they share conditions, and pooling them (as a comparison of two single batches does) overstates the evidence.
const raw = Object.fromEntries(Object.entries(PAGES).map(([name, url]) => [name, Object.fromEntries(METRIC_IDS.map((m) => [m, batches.map((b) => samples(b, url, m, RUNS))]))]));
const variance = Object.fromEntries(Object.entries(raw).map(([name, byMetric]) => [name, Object.fromEntries(METRIC_IDS.map((m) => [m, varianceComponents(byMetric[m])]))]));
console.log('\nVariation within a batch and between batches (ICC = share of variance common to the runs of one batch)');
console.log('page          metric  within SD  between SD   ICC');
for (const [name, byMetric] of Object.entries(variance)) for (const m of ['lcp', 'fcp', 'tbt', 'ttfb', 'score']) {
  const x = byMetric[m];
  if (x) console.log(`${name.padEnd(13)} ${m.padEnd(7)} ${Math.sqrt(x.within).toFixed(2).padStart(9)}  ${Math.sqrt(x.between).toFixed(2).padStart(10)}  ${x.icc.toFixed(2).padStart(5)}`);
}

const full = evs[0];
const falseAlarmFail = Object.entries(full.aa).filter(([, x]) => x.pairs && x.alarms / x.pairs > 0.05).map(([m]) => m);
const missed = full.detection.filter((d) => d.primary && d.worse < d.n).map((d) => `${d.regression} (${d.metric}: ${d.worse}/${d.n})`);
// A rate needs enough comparisons to mean anything: 3 pairs at 1 run per test (the smoke run) called LCP a 100% false alarm.
const fewestPairs = Math.min(...Object.values(full.aa).map((x) => x.pairs));
const conclusive = fewestPairs >= 20 && full.take >= 5;
const pass = !falseAlarmFail.length && !missed.length;
const outcome = !conclusive ? 'INCONCLUSIVE' : pass ? 'PASS' : 'FAIL';
console.log(`\n${outcome}: ${!conclusive ? `only ${fewestPairs} comparisons per metric at ${full.take} run(s) per test; at least 20 comparisons and 5 runs are needed before a rate means anything.` : pass ? 'comparisons are trustworthy on this machine with the current mde values.' : 'too many false alarms or a missed regression; see the tables above.'}`);
console.log('Suggested mde = 1.25 × the 95th percentile of batch-to-batch median differences on unchanged pages.');
console.log('Caution: these pages are tiny and local, so they vary far less than real sites. Only RAISE an mde from these\nsuggestions; lower one only after checking false alarms on your own pages (compare a few unchanged batches).');

if (JSON_OUT) {
  const bench = all("SELECT env FROM measurements WHERE tool = 'lighthouse' AND ok = 1 ORDER BY id").map((r) => JSON.parse(r.env || '{}').benchmarkIndex).filter(Number.isFinite);
  const failedAttempts = all("SELECT COUNT(*) AS n FROM measurements WHERE tool = 'lighthouse' AND ok = 0")[0].n;
  fs.writeFileSync(JSON_OUT, JSON.stringify({
    verdict: outcome, fails: conclusive ? [...falseAlarmFail.map((m) => `false alarms above 5% for ${m}`), ...missed.map((x) => `known regression not always caught: ${x}`)] : [],
    batches: BATCHES, runs: RUNS, evaluations: evs, variance, raw, mde: Object.fromEntries(METRIC_IDS.map((m) => [m, METRICS[m].mde])),
    batchSec: { p50: med(batchSec), max: Math.max(...batchSec), first: batchSec[0], last: batchSec.at(-1) },
    failedAttempts, benchmarkIndex: bench.length ? { n: bench.length, median: med(bench), min: Math.min(...bench), max: Math.max(...bench) } : null,
  }, null, 2));
}
process.exit(outcome === 'FAIL' ? 1 : 0);
