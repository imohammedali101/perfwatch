// One year of 15-minute batches (35,040 batches, 210,240 measurements, steps and logs), served by the real
// server. For every endpoint the dashboard can reach it measures the time, how long it freezes OTHER
// requests (a health check polled every 20 ms), and memory growth. Run with `npm run test:perf`.
//
// The seeding goes straight to SQL (a year of real batches would take a year), with rows the size of real ones.
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { db, run, now } from '../../src/db.js';
import { startServer } from '../helpers/server.js';
import { seedYear } from '../helpers/year-db.js';

const MB = 1048576;
let srv, firstBatch, lastBatch;
const rows = [];

before(() => {
  ({ firstBatch, lastBatch } = seedYear({ db, run, now }));
  // Raw result files exist for the last 120 days (retention keeps 90): 11,520 batch folders of 3 files.
  const gz = Buffer.alloc(1024, 1);
  for (let b = lastBatch - 11519; b <= lastBatch; b++) {
    const dir = path.join(TEST_DATA, 'artifacts', String(b));
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, `lh-${i}.json.gz`), gz);
  }
});
after(async () => { await srv?.stop(); });

/** Times one request while a health check is polled every 20 ms, so a frozen event loop shows up as a long health reply. */
async function measure(name, fn) {
  const rss = async () => (await srv.api('GET', '/api/diagnostics')).json.memory;
  const before = await rss();
  let stop = false, stall = 0;
  const poller = (async () => { while (!stop) { const t = performance.now(); await srv.api('GET', '/api/health', undefined, { auth: false }); stall = Math.max(stall, performance.now() - t); await new Promise((r) => setTimeout(r, 20)); } })();
  const t0 = performance.now();
  const out = await fn();
  const ms = performance.now() - t0;
  stop = true; await poller;
  const after = await rss();
  const row = { name, ms: Math.round(ms), stallMs: Math.round(stall), rssMB: Math.round((after.rss - before.rss) / MB), heapTotalMB: Math.round(after.heapTotal / MB), status: out?.status };
  rows.push(row);
  console.log(`${name.padEnd(34)} ${String(row.ms).padStart(6)} ms  freeze ${String(row.stallMs).padStart(5)} ms  rss ${String(row.rssMB).padStart(5)} MB  heap ${String(row.heapTotalMB).padStart(4)} MB  status ${row.status}`);
  return out;
}

// [time ms, freeze ms, expected HTTP status]. Freeze is how long OTHER requests had to wait: nothing the dashboard
// can ask for may stop the server for more than 300 ms. Large reports are built in a worker thread, so they may not
// stop it for more than 100 ms either, and the main heap must not grow with them (it was 359 MB after one 75-day report).
// The one exception is refusing an oversize request: it counts 280,000 runs on the main thread first (20-150 ms depending on the
// machine), so its freeze budget is 250 ms, still far below the 1.5 s the old build of such a report cost.
const BUDGET = {
  'status': [100, 100, 200], 'plans': [100, 100, 200], 'batches list (100)': [150, 150, 200], 'one batch report': [300, 300, 200],
  'settings (storage size)': [1500, 300, 200], 'backup': [3000, 300, 200],
  'results 30 days': [1500, 300, 200], 'results 90 days': [3000, 300, 200], 'results 365 days': [8000, 300, 200], 'results everything': [8000, 300, 200],
  'overall report (30 days)': [2500, 100, 200], 'overall report (75 days)': [6000, 100, 200], 'overall report (year)': [500, 250, 413],
};

test('a year of data keeps every endpoint inside its budget', { timeout: 900000 }, async () => {
  const t0 = performance.now();
  srv = await startServer({ dataDir: TEST_DATA });
  console.log(`\nserver ready ${Math.round(performance.now() - t0)} ms after start (35,040 batches, 280,320 measurements, 11,520 raw-file folders)`);
  // The first retention and backup jobs run 10 s after start; watch for the freeze they cause.
  let stop = false, startupStall = 0;
  const watch = (async () => { while (!stop) { const t = performance.now(); await srv.api('GET', '/api/health', undefined, { auth: false }); startupStall = Math.max(startupStall, performance.now() - t); await new Promise((r) => setTimeout(r, 20)); } })();
  await new Promise((r) => setTimeout(r, 20000));
  stop = true; await watch;
  console.log(`start-up jobs (retention, backup): longest freeze ${Math.round(startupStall)} ms; raw-file folders left: ${fs.readdirSync(path.join(TEST_DATA, 'artifacts')).length}`);

  const day = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
  await measure('status', () => srv.api('GET', '/api/status'));
  await measure('plans', () => srv.api('GET', '/api/plans'));
  await measure('batches list (100)', () => srv.api('GET', '/api/batches?limit=100'));
  await measure('one batch report', () => srv.api('GET', `/api/batches/${lastBatch}`));
  await measure('settings (storage size)', () => srv.api('GET', '/api/settings'));
  for (const [name, days] of [['results 30 days', 30], ['results 90 days', 90], ['results 365 days', 365], ['results everything', 3650]]) await measure(name, () => srv.api('GET', `/api/results?days=${days}`));
  await measure('overall report (30 days)', () => srv.api('GET', `/api/reports/overall/all?format=md&from=${day(30)}`));
  await measure('overall report (75 days)', () => srv.api('GET', `/api/reports/overall/all?format=md&from=${day(75)}`));
  await measure('overall report (year)', () => srv.api('GET', `/api/reports/overall/all?format=md&from=${day(365)}`));
  await measure('backup', () => srv.api('POST', '/api/backup', {}));

  const problems = rows.filter((r) => BUDGET[r.name] && (r.ms > BUDGET[r.name][0] || r.stallMs > BUDGET[r.name][1] || r.status !== BUDGET[r.name][2]))
    .map((r) => `${r.name}: ${r.ms} ms, freeze ${r.stallMs} ms, HTTP ${r.status} (budget ${BUDGET[r.name].join(' / ')})`);
  for (const r of rows) if (r.heapTotalMB > 120) problems.push(`${r.name}: the server's own heap is ${r.heapTotalMB} MB (budget 120 MB)`);
  if (startupStall > 300) problems.push(`start-up jobs froze the server ${Math.round(startupStall)} ms (budget 300 ms)`);
  const health = (await srv.api('GET', '/api/health', undefined, { auth: false })).json;
  if (health.errors24h) problems.push(`${health.errors24h} errors were logged during the run`);
  assert.deepEqual(problems, []);
});
