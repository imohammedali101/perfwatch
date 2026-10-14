// Cost of the endpoints the dashboard polls (status every 2–5 s) and the Results page, on a
// large data set: 10 enabled plans with weekly schedules, 400 tests × 5 runs × 6 batches.
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, run, now } from '../../src/db.js';
import { startServer } from '../helpers/server.js';

let srv;
before(async () => {
  const sched = (i) => JSON.stringify({ enabled: true, mode: 'times', times: ['03:00'], days: [i % 7], timezone: 'America/New_York', missed: 'skip' });
  const cfg = JSON.stringify({ urls: ['https://site.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 5, warmup: true, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'] }, crux: { enabled: false }, crawl: { enabled: false } });
  for (let i = 0; i < 10; i++) run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)', `p${i}`, cfg, sched(i), now(), now());
  const ins = db.prepare(`INSERT INTO measurements(batch_id, tool, url, device, network, region, run_index, ok, metrics, env, created_at) VALUES (?, 'lighthouse', ?, ?, 'slow-4g', 'local', ?, 1, ?, '{"benchmarkIndex":2000}', ?)`);
  db.exec('BEGIN');
  for (let b = 0; b < 6; b++) {
    const id = Number(run(`INSERT INTO batches(plan_id, name, kind, trigger, status, config, created_at, finished_at) VALUES (1, 'p0', 'audit', 'schedule', 'done', '{}', ?, ?)`, now(), now()).lastInsertRowid);
    for (let u = 0; u < 200; u++) for (const d of ['moto-g-power', 'desktop-1350']) for (let r = 0; r < 5; r++) {
      ins.run(id, `https://site.test/p${u}`, d, r, JSON.stringify({ score: 80, lcp: 2500 + r, tbt: 100, cls: 0.01, fcp: 1500, si: 3000, ttfb: 200 }), now());
    }
  }
  db.exec('COMMIT');
  srv = await startServer({ dataDir: TEST_DATA });
});
after(async () => { await srv?.stop(); });

async function timed(label, p, n = 5) {
  await srv.api('GET', p); // warm up
  const t0 = performance.now();
  for (let i = 0; i < n; i++) assert.equal((await srv.api('GET', p)).status, 200);
  const ms = (performance.now() - t0) / n;
  console.log(`${label.padEnd(44)} ${ms.toFixed(1).padStart(7)} ms`);
  return ms;
}

test('dashboard endpoints stay cheap at scale', async () => {
  const status = await timed('GET /api/status (10 weekly plans)', '/api/status');
  const plans = await timed('GET /api/plans (10 plans)', '/api/plans');
  const results = await timed('GET /api/results?days=30 (12,000 runs)', '/api/results?days=30', 3);
  assert.ok(status < 50, `status took ${status.toFixed(0)} ms; it is polled every 2–5 s`);
  assert.ok(plans < 200, `plans took ${plans.toFixed(0)} ms`);
  assert.ok(results < 1000, `results took ${results.toFixed(0)} ms`);
});
