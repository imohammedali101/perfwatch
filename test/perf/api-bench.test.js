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

// A running batch with a large step list: what the dashboard's 2 s status poll costs while a big audit is in progress.
test('status poll while a large batch runs: time and SQL statements per poll', async () => {
  const batch = Number(run("INSERT INTO batches(plan_id, name, kind, trigger, status, config, created_at, started_at) VALUES (1, 'big', 'audit', 'manual', 'running', '{}', ?, ?)", now(), now()).lastInsertRowid);
  const ins = db.prepare("INSERT INTO steps(batch_id, seq, tool, label, status, runs_total, runs_done) VALUES (?, ?, 'lighthouse', 'L', ?, 6, 6)");
  const att = db.prepare("INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, created_at) VALUES (?, ?, 'lighthouse', 'https://site.test/', 'moto-g-power', 'slow-4g', 'local', ?, 0, 1, '{}', '{}', ?)");
  let current = 0;
  db.exec('BEGIN');
  for (let i = 0; i < 200; i++) {
    const id = Number(ins.run(batch, i, i < 100 ? 'done' : i === 100 ? 'running' : 'pending').lastInsertRowid);
    if (i === 100) current = id;
    if (i <= 100) for (let r = 0; r < 6; r++) att.run(batch, id, r, now());
  }
  db.exec('COMMIT');
  run('UPDATE batches SET progress = ? WHERE id = ?', JSON.stringify({ stepId: current, run: 2, of: 6, at: now() }), batch);
  const calls = async () => (await srv.api('GET', '/api/diagnostics')).json.sqlCalls;
  await srv.api('GET', '/api/status');
  const c0 = await calls();
  const n = 20, t0 = performance.now();
  for (let i = 0; i < n; i++) assert.equal((await srv.api('GET', '/api/status')).status, 200);
  const ms = (performance.now() - t0) / n;
  const per = ((await calls()) - c0 - 1) / n; // minus the diagnostics call itself
  const res = await srv.api('GET', '/api/status'), body = res.json;
  console.log(`status with a running batch (200 steps, 606 attempts)  ${ms.toFixed(1).padStart(6)} ms  ${per.toFixed(0)} statements per poll  attempts sent: ${body.current.attempts.length}  payload ${(res.text.length / 1024).toFixed(1)} KB`);
  assert.ok(ms < 50, `status took ${ms.toFixed(0)} ms`);
  // Measured before the change: 28 statements and 63 KB (606 attempts). Two queries for all listed batches, only the current step's attempts.
  assert.ok(per <= 20, `${per} statements per poll`);
  assert.ok(body.current.attempts.length <= 6 && body.current.attempts.every((a) => a.step_id === current), 'only the current step is sent');
  assert.ok(res.text.length < 45 * 1024, `payload ${res.text.length} bytes`);
});

// The list endpoints must cost a fixed number of statements, not a few per item: 10 plans, 10 load tests and 8 phases here.
test('list endpoints cost a constant number of SQL statements', async () => {
  const prof = JSON.stringify({ type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] });
  for (let i = 0; i < 10; i++) run('INSERT INTO k6_profiles(name, config, created_at, updated_at) VALUES (?, ?, ?, ?)', `k${i}`, prof, now(), now());
  for (let i = 0; i < 8; i++) {
    const ph = Number(run("INSERT INTO phases(name, created_at) VALUES (?, ?)", `ph${i}`, now()).lastInsertRowid);
    run('INSERT INTO phase_batches SELECT ?, id FROM batches LIMIT 3', ph);
  }
  const calls = async () => (await srv.api('GET', '/api/diagnostics')).json.sqlCalls;
  const cost = async (path) => { await srv.api('GET', path); const c0 = await calls(); const r = await srv.api('GET', path); assert.equal(r.status, 200); return { n: (await calls()) - c0, body: r.json }; };
  const plans = await cost('/api/plans'), phases = await cost('/api/phases'), loads = await cost('/api/k6profiles');
  console.log(`statements per request: plans (${plans.body.length}) ${plans.n}, phases (${phases.body.length}) ${phases.n}, load tests (${loads.body.length}) ${loads.n}`);
  assert.ok(plans.n <= 3, `GET /api/plans: ${plans.n} statements for ${plans.body.length} plans`);
  assert.ok(phases.n <= 3, `GET /api/phases: ${phases.n} statements for ${phases.body.length} phases`);
  assert.ok(loads.n <= 3, `GET /api/k6profiles: ${loads.n} statements for ${loads.body.length} load tests`);
  assert.ok(phases.body.every((x) => x.batchIds.length === 3 && x.from && x.to), 'each phase still lists its batches and its time span');
});
