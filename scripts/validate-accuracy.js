#!/usr/bin/env node
// Measures how trustworthy PerfWatch comparisons are on THIS machine, using real Lighthouse:
//   - False alarms (A/A): the same page in consecutive batches must be "Within noise".
//   - Detection: a page with a known regression (+300 ms server delay, +300 ms main-thread work)
//     must be called "Worse" against the unchanged page measured in the same batch.
// It then suggests per-metric minimum meaningful changes (the `mde` values in src/presets.js).
//
// Usage: npm run validate:accuracy -- [--batches 8] [--runs 5] [--device moto-g-power] [--network slow-4g]
// Takes roughly batches × 3 pages × (runs + 1) × 25 s. Keep the machine otherwise idle.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BATCHES = Number(arg('batches', 8)), RUNS = Number(arg('runs', 5));
const DEVICE = arg('device', 'moto-g-power'), NETWORK = arg('network', 'slow-4g');

process.env.PERFWATCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-accuracy-'));
delete process.env.PERFWATCH_LH_CHILD;
const { all, run, now } = await import('../src/db.js');
const { queuePlan, runBatchById } = await import('../src/runner.js');
const { normalizePlan, normalizeSchedule } = await import('../src/plans.js');
const { assessChange, quantile } = await import('../src/stats.js');
const { METRICS } = await import('../src/presets.js');
const { startSite } = await import('../test/helpers/site.js');

const site = await startSite();
const PAGES = {
  base: `${site.origin}/heavy?busy=0`,
  slowServer: `${site.origin}/heavy?busy=0&delay=300`,
  heavyScript: `${site.origin}/heavy?busy=300`,
};
const METRIC_IDS = ['score', 'fcp', 'lcp', 'tbt', 'cls', 'si', 'ttfb'];

const p = normalizePlan({ urls: Object.values(PAGES), devices: [DEVICE], networks: [NETWORK], runs: RUNS, warmup: true }, { regions: [] });
if (p.errors.length) throw new Error(p.errors.join('; '));
const planId = Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)', 'accuracy', JSON.stringify(p.config), JSON.stringify(normalizeSchedule({}, { defaultTimezone: 'UTC' }).schedule), now(), now()).lastInsertRowid);
console.log(`Accuracy check: ${BATCHES} batches × ${p.totalRuns} audits on ${DEVICE} / ${NETWORK} (about ${Math.ceil((BATCHES * p.estMin) / 5) * 5} min).\nData: ${process.env.PERFWATCH_DATA}\n`);

const batches = [];
for (let i = 0; i < BATCHES; i++) {
  const id = queuePlan(planId, 'manual');
  const t0 = Date.now();
  await runBatchById(id);
  const failed = all("SELECT COUNT(*) AS n FROM measurements WHERE batch_id = ? AND tool = 'lighthouse' AND ok = 0", id)[0].n;
  console.log(`Batch ${i + 1}/${BATCHES} finished in ${Math.round((Date.now() - t0) / 1000)} s${failed ? ` (${failed} failed attempts)` : ''}`);
  batches.push(id);
}
await site.close();

const samples = (batchId, url, metric) => all("SELECT metrics FROM measurements WHERE batch_id = ? AND url = ? AND tool = 'lighthouse' AND ok = 1 AND warmup = 0", batchId, url)
  .map((r) => JSON.parse(r.metrics)[metric]).filter(Number.isFinite);
const med = (xs) => quantile([...xs].sort((a, b) => a - b), 0.5);

// ---------- A/A: unchanged pages in consecutive batches ----------
const aa = {};
for (const m of METRIC_IDS) {
  const outcomes = [], diffs = [];
  for (const url of Object.values(PAGES)) {
    for (let i = 1; i < batches.length; i++) {
      const a = samples(batches[i - 1], url, m), b = samples(batches[i], url, m);
      const r = assessChange(METRICS[m], a, b);
      if (!r) continue;
      outcomes.push(r.assessment);
      diffs.push(Math.abs(med(b) - med(a)));
    }
  }
  aa[m] = { pairs: outcomes.length, alarms: outcomes.filter((x) => x !== 'Within noise').length, p95Diff: quantile([...diffs].sort((x, y) => x - y), 0.95) };
}

// ---------- Known regressions: same batch, base page vs regressed page ----------
const detect = (url, metric) => {
  const out = batches.map((b) => assessChange(METRICS[metric], samples(b, PAGES.base, metric), samples(b, url, metric))?.assessment).filter(Boolean);
  return { n: out.length, worse: out.filter((x) => x === 'Worse').length };
};
const regressions = [
  ['+300 ms server delay', PAGES.slowServer, ['ttfb', 'lcp', 'fcp']],
  ['+300 ms main-thread work', PAGES.heavyScript, ['tbt']],
];

const pctS = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '–');
console.log('\nFalse alarms (A/A, target ≤ 5%)');
console.log('metric  pairs  alarms  rate   p95 |Δ median|  current mde  suggested mde');
let pass = true;
for (const m of METRIC_IDS) {
  const x = aa[m];
  const rate = x.pairs ? x.alarms / x.pairs : 0;
  if (rate > 0.05) pass = false;
  const unit = METRICS[m].unit === 'pts' ? 1 : m === 'cls' ? 0.005 : 10;
  const suggest = x.p95Diff == null ? '–' : Math.max(unit, Math.ceil((x.p95Diff * 1.25) / unit) * unit);
  console.log(`${m.padEnd(7)} ${String(x.pairs).padStart(5)}  ${String(x.alarms).padStart(6)}  ${pctS(x.alarms, x.pairs).padStart(4)}   ${String(x.p95Diff == null ? '–' : +x.p95Diff.toFixed(3)).padStart(14)}  ${String(METRICS[m].mde).padStart(11)}  ${String(suggest).padStart(13)}`);
}
console.log('\nDetection of known regressions (target 100%)');
for (const [label, url, metrics] of regressions) {
  for (const m of metrics) {
    const d = detect(url, m);
    if (m === metrics[0] && d.worse < d.n) pass = false; // the primary metric must always be caught
    console.log(`${label.padEnd(26)} ${m.padEnd(5)} ${d.worse}/${d.n} called Worse (${pctS(d.worse, d.n)})`);
  }
}
console.log('(Only the first metric of each regression must be caught every time; the others show how often a smaller knock-on effect is visible.)');
console.log(`\n${pass ? 'PASS' : 'FAIL'}: ${pass ? 'comparisons are trustworthy on this machine with the current mde values.' : 'too many false alarms or a missed regression; see the tables above.'}`);
console.log('Suggested mde = 1.25 × the 95th percentile of batch-to-batch median differences on unchanged pages.');
console.log('Caution: these pages are tiny and local, so they vary far less than real sites. Only RAISE an mde from these\nsuggestions; lower one only after checking false alarms on your own pages (compare a few unchanged batches).');
process.exit(pass ? 0 : 1);
