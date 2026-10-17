#!/usr/bin/env node
// Long-running reliability check: does PerfWatch stay flat (memory, handles, temp files, errors)
// over many batches?
//
//   Accelerated (default): fake Lighthouse, batches back to back through the real server.
//     6 hours here ≈ a week or more of a 15-minute schedule.
//   Real (--real): real Chrome. On a 15-minute schedule by default (for 48–72 h), or back to back
//     with --asap (for a few hours: the campaign's endurance phase).
//
// Usage: npm run soak -- [--hours 6] [--sample 60] [--real] [--asap] [--runs 3] [--pages 2]
//          [--poll] [--browser] [--url https://your.site/] [--out soak.csv] [--json summary.json]
//   --poll     poll like the dashboard does (status 2 s, plans 10 s, a batch report 5 min, results 10 min)
//   --browser  keep the dashboard open in Chrome and sample its heap and DOM size
// Writes one CSV row per sample and prints PASS/FAIL with the reasons at the end.
// Exit codes: 0 pass, 1 fail, 2 inconclusive (too short to judge).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../test/helpers/server.js';
import { startSite } from '../test/helpers/site.js';
import { judgeMemory } from './soak-judge.js';
import { chromeProcs } from './proc-util.js';

const flag = (k) => process.argv.includes(`--${k}`);
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const REAL = flag('real'), ASAP = flag('asap') || !REAL, POLL = flag('poll'), BROWSER = flag('browser');
const HOURS = Number(arg('hours', REAL ? 48 : 6)), SAMPLE_SEC = Number(arg('sample', REAL && !ASAP ? 600 : 60));
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
const OUT = path.resolve(arg('out', `soak-${REAL ? 'real' : 'fast'}-${stamp}.csv`));
const JSON_OUT = arg('json') ? path.resolve(arg('json')) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1048576;
const pct = (xs, p) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
const median = (xs) => pct(xs, 50);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

const site = await startSite();
// --expose-gc lets each sample also read memory after a forced collection (what is really retained).
const srv = await startServer({ env: { NODE_OPTIONS: '--expose-gc', ...(REAL ? { PERFWATCH_LH_CHILD: '' } : {}) } });
if (REAL) { // the real worker needs a Chrome that PerfWatch can find; nothing to configure when one is installed
  const { Launcher } = await import('chrome-launcher');
  if (!Launcher.getInstallations().length) throw new Error('Chrome is not installed; --real needs it.');
}
const pages = Number(arg('pages', REAL ? 3 : 2));
const fixture = REAL ? ['/docs/a', '/docs/b', '/about'] : ['/?fake=ok', '/docs/a?fake=ok&lcp=2400', '/about?fake=ok'];
const urls = arg('url') ? [arg('url')] : fixture.slice(0, pages).map((p) => `${site.origin}${p}`);
const plan = await srv.api('POST', '/api/plans', {
  name: 'soak', config: { urls, devices: ['moto-g-power'], networks: ['slow-4g'], runs: Number(arg('runs', 3)), warmup: true },
  schedule: REAL && !ASAP ? { enabled: true, mode: 'interval', intervalMin: 15 } : { enabled: false },
});
if (plan.status !== 200) throw new Error(`Could not create the plan: ${plan.text}`);
console.log(`Soak (${REAL ? 'real Chrome' : 'accelerated, fake Lighthouse'}${REAL && !ASAP ? ', 15-minute schedule' : ', back to back'}) for ${HOURS} h, sampling every ${SAMPLE_SEC} s.\nData: ${srv.dataDir}\nCSV:  ${OUT}`);

// ---------- dashboard-style polling ----------
const lat = { status: [], plans: [], report: [], results: [] };
const pollErrors = { n: 0 };
const timers = [];
if (POLL) {
  const timed = (name, p) => async () => {
    const t0 = performance.now();
    try { const r = await srv.api('GET', typeof p === 'function' ? p() : p); if (r.status !== 200) pollErrors.n++; else lat[name].push(performance.now() - t0); } catch { pollErrors.n++; }
  };
  const lastDone = async () => (await srv.api('GET', '/api/batches?limit=5')).json?.find((b) => ['done', 'partial'].includes(b.status))?.id;
  let reportId = null;
  timers.push(setInterval(timed('status', '/api/status'), 2000));
  timers.push(setInterval(timed('plans', '/api/plans'), 10000));
  timers.push(setInterval(async () => { reportId = await lastDone().catch(() => null); if (reportId) await timed('report', `/api/batches/${reportId}`)(); }, 300000));
  timers.push(setInterval(timed('results', '/api/results?days=30'), 600000));
  for (const t of timers) t.unref();
}

// ---------- dashboard open in a real browser ----------
let browser = null, dash = null; const dashErrors = [];
if (BROWSER) {
  const puppeteer = (await import('puppeteer-core')).default;
  const { Launcher } = await import('chrome-launcher');
  browser = await puppeteer.launch({ executablePath: Launcher.getInstallations()[0], headless: true, args: ['--no-sandbox'] });
  dash = await browser.newPage();
  dash.on('pageerror', (e) => dashErrors.push(String(e.message).slice(0, 200)));
  dash.on('console', (m) => { if (m.type() === 'error') dashErrors.push(m.text().slice(0, 200)); });
  await dash.goto(`${srv.base}/?token=${srv.token}`, { waitUntil: 'networkidle0' });
}

const cols = ['minute', 'batches_done', 'batches_failed', 'rss_mb', 'heap_total_mb', 'heap_mb', 'retained_mb', 'external_mb', 'sys_free_mb', 'active_resources', 'tmp_entries', 'tmp_mb', 'db_mb', 'errors_24h', 'loop_p99_ms',
  ...(REAL ? ['chrome_procs'] : []), ...(BROWSER ? ['dash_heap_mb', 'dash_nodes', 'dash_listeners', 'dash_errors'] : [])];
fs.writeFileSync(OUT, cols.join(',') + '\n');
const rows = [];
const t0 = Date.now(), end = t0 + HOURS * 3600e3;
let nextSample = t0;
let maxChrome = 0;

while (Date.now() < end) {
  if (ASAP) { // keep exactly one batch queued or running
    const st = (await srv.api('GET', '/api/status')).json;
    if (!st.current && !st.queue.length) await srv.api('POST', `/api/plans/${plan.json.plan.id}/run`, {});
  }
  if (Date.now() >= nextSample) {
    nextSample += SAMPLE_SEC * 1000;
    const d = (await srv.api('GET', '/api/diagnostics')).json;
    const g = (await srv.api('GET', '/api/diagnostics?gc=1')).json; // after garbage collection
    const batches = (await srv.api('GET', '/api/batches?limit=500')).json; // newest 500 are enough for counts in a window
    const done = Number(srv.output().match(/Finished: \w+/g)?.length || 0);
    const row = {
      minute: Math.round((Date.now() - t0) / 60000), batches_done: done, batches_failed: batches.filter((b) => ['failed', 'interrupted'].includes(b.status)).length,
      rss_mb: r1(d.memory.rss / MB), heap_total_mb: r1(d.memory.heapTotal / MB), heap_mb: r1(d.memory.heapUsed / MB),
      retained_mb: r1((g.memory.heapUsed + g.memory.external) / MB), external_mb: r1(g.memory.external / MB), sys_free_mb: Math.round(os.freemem() / MB), active_resources: d.activeResources,
      tmp_entries: d.tmpEntries, tmp_mb: +(d.tmpBytes / MB).toFixed(2), db_mb: +(d.dbBytes / MB).toFixed(2), errors_24h: d.errors24h, loop_p99_ms: d.eventLoopDelayMs.p99,
    };
    if (REAL) { row.chrome_procs = chromeProcs(); maxChrome = Math.max(maxChrome, row.chrome_procs ?? 0); }
    if (dash) {
      const m = await dash.metrics();
      Object.assign(row, { dash_heap_mb: r1(m.JSHeapUsedSize / MB), dash_nodes: m.Nodes, dash_listeners: m.JSEventListeners, dash_errors: dashErrors.length });
    }
    rows.push(row);
    fs.appendFileSync(OUT, cols.map((c) => row[c]).join(',') + '\n');
    console.log(cols.map((c) => `${c}=${row[c]}`).join(' '));
  }
  await sleep(ASAP ? 1000 : 30000);
}

// ---------- wind down ----------
for (const t of timers) clearInterval(t);
await srv.api('POST', '/api/scheduler', { paused: true });
for (let i = 0; i < 900 && (await srv.api('GET', '/api/status')).json.current; i++) await sleep(1000); // let the last batch finish
await sleep(3000);
const tmpLeft = fs.readdirSync(path.join(srv.dataDir, 'tmp')).filter((n) => n.startsWith('perfwatch-chrome-') || n.startsWith('job-'));
const chromeLeft = REAL ? chromeProcs() : null;
const finalDiag = (await srv.api('GET', '/api/diagnostics')).json;
// Three backups at the database size reached; one timing is too noisy to say anything (a single 618 ms sample once
// suggested a backup 8x slower than the 76 ms measured on the same database).
const backupTimes = []; let backup;
for (let i = 0; i < 3; i++) { const t1 = performance.now(); backup = await srv.api('POST', '/api/backup', {}); backupTimes.push(performance.now() - t1); }
const backupMs = [...backupTimes].sort((a, b) => a - b)[1];
const recent = (await srv.api('GET', '/api/batches?limit=500')).json.filter((b) => b.started_at && b.finished_at && ['done', 'partial'].includes(b.status));
const dashEnd = dash ? await dash.metrics() : null;
if (browser) await browser.close();
await srv.stop();
await site.close();

// Machine-speed drift and per-run facts straight from the database.
let bench = null;
try {
  const db = new DatabaseSync(path.join(srv.dataDir, 'perfwatch.db'), { readOnly: true });
  const b = db.prepare("SELECT env FROM measurements WHERE tool = 'lighthouse' AND ok = 1 ORDER BY id").all().map((r) => JSON.parse(r.env || '{}').benchmarkIndex).filter(Number.isFinite);
  db.close();
  if (b.length >= 6) { const t = Math.floor(b.length / 3); bench = { n: b.length, firstThirdMedian: median(b.slice(0, t)), lastThirdMedian: median(b.slice(-t)), min: Math.min(...b), max: Math.max(...b) }; }
} catch { /* optional */ }

// ---------- verdict ----------
const fails = [], notes = [];
const inconclusive = rows.length < 12 || (rows.at(-1)?.minute ?? 0) < 30;
if (!inconclusive) {
  const mem = judgeMemory(rows);
  fails.push(...mem.fails);
  notes.push(...mem.notes);
  // Open handles swing with whatever the in-flight batch is doing, so a trend line is mostly noise.
  // A leak raises the floor: the minimum in the last quarter must not exceed the second quarter's.
  const q = Math.floor(rows.length / 4);
  const floor = (part) => Math.min(...part.map((r) => r.active_resources));
  const floorMid = floor(rows.slice(q, 2 * q)), floorEnd = floor(rows.slice(3 * q));
  if (floorEnd > floorMid + 2) fails.push(`open handles leak: the floor rose from ${floorMid} to ${floorEnd}`);
  const firstMaxTmp = Math.max(...rows.slice(0, Math.floor(rows.length / 2)).map((r) => r.tmp_entries));
  if (rows.at(-1).tmp_entries > firstMaxTmp + 2) fails.push(`temp folder keeps growing (${rows.at(-1).tmp_entries} entries, first-half max ${firstMaxTmp})`);
  const perBatch = (a, b2) => (b2.db_mb - a.db_mb) / Math.max(1, b2.batches_done - a.batches_done);
  const mid = rows[Math.floor(rows.length / 2)];
  const early = perBatch(rows[0], mid), late = perBatch(mid, rows.at(-1));
  if (early > 0 && late > early * 2) fails.push(`database grows faster per batch over time (${early.toFixed(3)} → ${late.toFixed(3)} MB/batch)`);
  if (dash) {
    const h = rows.map((r) => r.dash_heap_mb), second = h.slice(Math.floor(h.length / 2));
    const grow = median(second.slice(-Math.ceil(second.length / 3))) - median(second.slice(0, Math.ceil(second.length / 3)));
    if (grow > Math.max(3, 0.1 * median(h))) fails.push(`the open dashboard's JS heap keeps growing (+${grow.toFixed(1)} MB within the second half)`);
    // The page's size swings with what is on screen (an idle panel is small, a running batch's step list is
    // large), so judge the floor, as for handles: a leak raises it.
    const nodes = rows.map((r) => r.dash_nodes), nq = Math.floor(nodes.length / 4);
    const nodeFloorMid = Math.min(...nodes.slice(nq, 2 * nq)), nodeFloorEnd = Math.min(...nodes.slice(3 * nq));
    if (nodeFloorEnd > nodeFloorMid * 1.25 + 50) fails.push(`the open dashboard's DOM keeps growing (lowest size ${nodeFloorMid} → ${nodeFloorEnd} nodes)`);
    if (dashErrors.length) fails.push(`the open dashboard logged ${dashErrors.length} console error(s): ${dashErrors[0]}`);
  }
}
if (rows.some((r) => r.errors_24h > 0)) fails.push(`errors were logged (max ${Math.max(...rows.map((r) => r.errors_24h))} in 24 h); see the server output`);
if (tmpLeft.length) fails.push(`left behind in tmp: ${tmpLeft.join(', ')}`);
if (REAL && chromeLeft) fails.push(`${chromeLeft} PerfWatch Chrome process(es) still running after the last batch`);
if (POLL && lat.status.length && pct(lat.status, 95) > 50) fails.push(`status polling p95 ${pct(lat.status, 95).toFixed(0)} ms exceeds 50 ms`);
if (POLL && lat.report.length && pct(lat.report, 95) > 1000) fails.push(`batch report p95 ${pct(lat.report, 95).toFixed(0)} ms exceeds 1000 ms`);
if (POLL && pollErrors.n) fails.push(`${pollErrors.n} dashboard-style request(s) failed`);

const verdict = inconclusive ? 'INCONCLUSIVE' : fails.length ? 'FAIL' : 'PASS';
const durations = recent.map((b) => (Date.parse(b.finished_at) - Date.parse(b.started_at)) / 1000).reverse(); // oldest first
const third = Math.floor(durations.length / 3);
const failedRuns = recent.reduce((a, b) => a + (b.runs?.failed || 0), 0), okRuns = recent.reduce((a, b) => a + (b.runs?.ok || 0), 0);
// Steady-state growth: the second half only, because the first minutes include file pre-allocation.
const h2 = rows.slice(Math.floor(rows.length / 2));
const dbPerBatch = h2.length > 5 ? (h2.at(-1).db_mb - h2[0].db_mb) / Math.max(1, h2.at(-1).batches_done - h2[0].batches_done) : null;
const dbMB = finalDiag.dbBytes / MB;
const perYear = 35040; // one batch every 15 minutes
const lastThird = (key) => median(rows.slice(-Math.ceil(rows.length / 3)).map((r) => r[key]));
const summary = {
  mode: REAL ? 'real' : 'fast', verdict, fails, notes, hours: HOURS, samples: rows.length, csv: OUT,
  batches: rows.at(-1)?.batches_done ?? 0, batchesPerHour: rows.length ? r1((rows.at(-1).batches_done / Math.max(1, rows.at(-1).minute)) * 60) : null, batchesFailed: rows.at(-1)?.batches_failed ?? 0,
  memory: { rssStart: rows[Math.min(10, rows.length - 1)]?.rss_mb, rssEnd: lastThird('rss_mb'), retainedEnd: lastThird('retained_mb'), externalEnd: lastThird('external_mb'), sysFreeMin: Math.min(...rows.map((r) => r.sys_free_mb)) },
  loopP99Ms: { median: median(rows.map((r) => r.loop_p99_ms)), max: Math.max(...rows.map((r) => r.loop_p99_ms)) },
  handlesFloor: rows.length ? Math.min(...rows.map((r) => r.active_resources)) : null,
  tmpLeft, chrome: REAL ? { maxProcsDuringRun: maxChrome, leftAfterLastBatch: chromeLeft } : null,
  durationsSec: durations.length ? { n: durations.length, p50: r1(pct(durations, 50)), p95: r1(pct(durations, 95)), firstThirdMean: r1(durations.slice(0, third).reduce((a, b) => a + b, 0) / Math.max(1, third)), lastThirdMean: r1(durations.slice(-third).reduce((a, b) => a + b, 0) / Math.max(1, third)) } : null,
  runs: { ok: okRuns, failed: failedRuns }, benchmarkIndex: bench,
  poll: POLL ? Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: r1(pct(v, 50)), p95: r1(pct(v, 95)), max: r1(Math.max(...v, 0)) }]).concat([['errors', pollErrors.n]])) : null,
  dashboard: dash ? { heapStartMB: rows[1]?.dash_heap_mb, heapEndMB: lastThird('dash_heap_mb'), nodesStart: rows[1]?.dash_nodes, nodesEnd: lastThird('dash_nodes'), listenersEnd: lastThird('dash_listeners'), consoleErrors: dashErrors.length, firstError: dashErrors[0] || null } : null,
  growth: { dbMBPerBatch: dbPerBatch, dbMB: r1(dbMB), backupMs: Math.round(backupMs), backupOk: backup.status === 200,
    projectedYear: dbPerBatch != null ? { batches: perYear, dbMB: r1(dbMB + dbPerBatch * perYear) } : null },
};
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(summary, null, 2));
console.log(`\nBatches finished: ${summary.batches}. ${verdict === 'INCONCLUSIVE' ? `INCONCLUSIVE: ${rows.length} samples over ${rows.at(-1)?.minute ?? 0} min. Run at least 30 minutes so warm-up is excluded.` : fails.length ? `FAIL:\n- ${fails.join('\n- ')}` : 'PASS: memory, handles, temp files and database growth are flat and no errors were logged.'}`);
for (const n of notes) console.log(`Note: ${n}`);
process.exit(verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2);
