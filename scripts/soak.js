#!/usr/bin/env node
// Long-running reliability check: does PerfWatch stay flat (memory, handles, temp files, errors)
// over many batches?
//
//   Accelerated (default): fake Lighthouse, batches back to back through the real server.
//     6 hours here ≈ a week or more of a 15-minute schedule.
//   Real (--real): real Chrome and a real 15-minute schedule, for 48–72 hours.
//
// Usage: npm run soak -- [--hours 6] [--sample 60] [--real] [--url https://your.site/] [--out soak.csv]
// Writes one CSV row per sample and prints PASS/FAIL with the reasons at the end.
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../test/helpers/server.js';
import { startSite } from '../test/helpers/site.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const REAL = process.argv.includes('--real');
const HOURS = Number(arg('hours', REAL ? 48 : 6)), SAMPLE_SEC = Number(arg('sample', REAL ? 600 : 60));
const OUT = path.resolve(arg('out', `soak-${REAL ? 'real' : 'fast'}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.csv`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const site = await startSite();
const srv = await startServer({ env: REAL ? { PERFWATCH_LH_CHILD: '' } : {} });
const urls = arg('url') ? [arg('url')] : REAL ? [`${site.origin}/docs/a`] : [`${site.origin}/?fake=ok`, `${site.origin}/docs/a?fake=ok&lcp=2400`];
const plan = await srv.api('POST', '/api/plans', {
  name: 'soak', config: { urls, devices: ['moto-g-power'], networks: ['slow-4g'], runs: 3, warmup: true },
  schedule: REAL ? { enabled: true, mode: 'interval', intervalMin: 15 } : { enabled: false },
});
if (plan.status !== 200) throw new Error(`Could not create the plan: ${plan.text}`);
console.log(`Soak (${REAL ? 'real Chrome, 15-minute schedule' : 'accelerated, fake Lighthouse'}) for ${HOURS} h, sampling every ${SAMPLE_SEC} s.\nData: ${srv.dataDir}\nCSV:  ${OUT}`);

const cols = ['minute', 'batches_done', 'batches_failed', 'rss_mb', 'heap_mb', 'active_resources', 'tmp_entries', 'tmp_mb', 'db_mb', 'errors_24h', 'loop_p99_ms'];
fs.writeFileSync(OUT, cols.join(',') + '\n');
const rows = [];
const t0 = Date.now(), end = t0 + HOURS * 3600e3;
let nextSample = t0;

while (Date.now() < end) {
  if (!REAL) { // keep exactly one batch queued or running
    const st = (await srv.api('GET', '/api/status')).json;
    if (!st.current && !st.queue.length) await srv.api('POST', `/api/plans/${plan.json.plan.id}/run`, {});
  }
  if (Date.now() >= nextSample) {
    nextSample += SAMPLE_SEC * 1000;
    const d = (await srv.api('GET', '/api/diagnostics')).json;
    const batches = (await srv.api('GET', '/api/batches?limit=500')).json; // newest 500 are enough for counts in a window
    const done = Number(srv.output().match(/Finished: \w+/g)?.length || 0);
    const row = {
      minute: Math.round((Date.now() - t0) / 60000), batches_done: done, batches_failed: batches.filter((b) => ['failed', 'interrupted'].includes(b.status)).length,
      rss_mb: +(d.memory.rss / 1048576).toFixed(1), heap_mb: +(d.memory.heapUsed / 1048576).toFixed(1), active_resources: d.activeResources,
      tmp_entries: d.tmpEntries, tmp_mb: +(d.tmpBytes / 1048576).toFixed(2), db_mb: +(d.dbBytes / 1048576).toFixed(2), errors_24h: d.errors24h, loop_p99_ms: d.eventLoopDelayMs.p99,
    };
    rows.push(row);
    fs.appendFileSync(OUT, cols.map((c) => row[c]).join(',') + '\n');
    console.log(cols.map((c) => `${c}=${row[c]}`).join(' '));
  }
  await sleep(REAL ? 30000 : 1000);
}

// ---------- verdict ----------
await srv.api('POST', '/api/scheduler', { paused: true });
for (let i = 0; i < 600 && (await srv.api('GET', '/api/status')).json.current; i++) await sleep(1000); // let the last batch finish
await sleep(3000);
const tmpLeft = fs.readdirSync(path.join(srv.dataDir, 'tmp')).filter((n) => n.startsWith('perfwatch-chrome-') || n.startsWith('job-'));
await srv.stop();
await site.close();

const half = rows.slice(Math.floor(rows.length / 2));
// Least-squares slope per hour over the second half, relative to the mean.
const slopePerHour = (key) => {
  const xs = half.map((r) => r.minute / 60), ys = half.map((r) => r[key]);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const s = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / (xs.reduce((a, x) => a + (x - mx) ** 2, 0) || 1);
  return { abs: s, rel: my ? s / my : 0 };
};
const fails = [];
const inconclusive = rows.length < 12 || (rows.at(-1)?.minute ?? 0) < 30;
if (inconclusive) {
  console.log(`
INCONCLUSIVE: ${rows.length} samples over ${rows.at(-1)?.minute ?? 0} min. Run at least 30 minutes so warm-up is excluded.`);
  process.exit(2);
}
{
  const rss = slopePerHour('rss_mb'), heap = slopePerHour('heap_mb');
  if (rss.rel > 0.01) fails.push(`memory (RSS) still growing ${(rss.rel * 100).toFixed(2)}%/h in the second half`);
  if (heap.rel > 0.01) fails.push(`JS heap still growing ${(heap.rel * 100).toFixed(2)}%/h in the second half`);
  // Open handles swing with whatever the in-flight batch is doing, so a trend line is mostly noise.
  // A leak raises the floor: the minimum in the last quarter must not exceed the second quarter's.
  const q = Math.floor(rows.length / 4);
  const floor = (part) => Math.min(...part.map((r) => r.active_resources));
  const floorMid = floor(rows.slice(q, 2 * q)), floorEnd = floor(rows.slice(3 * q));
  if (floorEnd > floorMid + 2) fails.push(`open handles leak: the floor rose from ${floorMid} to ${floorEnd}`);
  const firstMaxTmp = Math.max(...rows.slice(0, Math.floor(rows.length / 2)).map((r) => r.tmp_entries));
  if (rows.at(-1).tmp_entries > firstMaxTmp + 2) fails.push(`temp folder keeps growing (${rows.at(-1).tmp_entries} entries, first-half max ${firstMaxTmp})`);
  const perBatch = (a, b) => (b.db_mb - a.db_mb) / Math.max(1, b.batches_done - a.batches_done);
  const mid = rows[Math.floor(rows.length / 2)];
  const early = perBatch(rows[0], mid), late = perBatch(mid, rows.at(-1));
  if (early > 0 && late > early * 2) fails.push(`database grows faster per batch over time (${early.toFixed(3)} → ${late.toFixed(3)} MB/batch)`);
}
if (rows.some((r) => r.errors_24h > 0)) fails.push(`errors were logged (max ${Math.max(...rows.map((r) => r.errors_24h))} in 24 h); see the server output`);
if (tmpLeft.length) fails.push(`left behind in tmp: ${tmpLeft.join(', ')}`);
console.log(`\nBatches finished: ${rows.at(-1)?.batches_done ?? 0}. ${fails.length ? `FAIL:\n- ${fails.join('\n- ')}` : 'PASS: memory, handles, temp files and database growth are flat and no errors were logged.'}`);
process.exit(fails.length ? 1 : 0);
