// Seeds a database with one year of 15-minute batches (rows the size of real ones), straight through SQL.
// Used by the scale benchmark and for profiling. Returns { firstBatch, lastBatch, planId }.
export const BATCHES = 35040, RUNS = 3, URLS = ['https://site.test/', 'https://site.test/pricing'];

export function seedYear({ db, run, now }, batches = BATCHES) {
  let firstBatch, lastBatch;
  const plan = { urls: URLS, devices: ['moto-g-power'], networks: ['slow-4g'], runs: RUNS, warmup: true, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'] }, crux: { enabled: false }, crawl: { enabled: false }, probe: { enabled: true } };
  const planId = Number(run("INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES ('year', ?, ?, 1, ?, ?)", JSON.stringify(plan),
    JSON.stringify({ enabled: true, mode: 'interval', intervalMin: 15, times: [], days: [], timezone: 'UTC', missed: 'skip' }), now(), now()).lastInsertRowid);
  const env = JSON.stringify({ lighthouseVersion: '13.5.0', benchmarkIndex: 1850, hostUserAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36', chromeVersion: '155.0.8059.82', formFactor: 'mobile', throttlingMethod: 'simulate', throttling: { rttMs: 150, throughputKbps: 1638.4, requestLatencyMs: 562.5, downloadThroughputKbps: 1474.56, uploadThroughputKbps: 675, cpuSlowdownMultiplier: 4 }, screen: { mobile: true, width: 412, height: 823, deviceScaleFactor: 1.75, disabled: false }, finalUrl: 'https://site.test/', fetchTime: '2026-01-01T00:00:00.000Z', warnings: [] });
  const bcfg = JSON.stringify({ plan, k6: null, regions: [] });
  const insB = db.prepare("INSERT INTO batches(plan_id, name, kind, trigger, slot_id, status, config, env, created_at, started_at, finished_at) VALUES (?, 'year', 'audit', 'schedule', ?, 'done', ?, '{\"node\":\"v24\"}', ?, ?, ?)");
  const insS = db.prepare("INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done, runs_failed, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 'done', ?, ?, 0, ?, ?)");
  const insM = db.prepare("INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, created_at) VALUES (?, ?, 'lighthouse', ?, 'moto-g-power', 'slow-4g', 'local', ?, ?, 1, ?, ?, ?)");
  const insL = db.prepare("INSERT INTO logs(batch_id, ts, level, msg) VALUES (?, ?, 'info', ?)");
  const t0 = Date.now() - batches * 900e3; // the history ends now (a full 35,040 batches is exactly one year)
  db.exec('BEGIN');
  for (let i = 0; i < batches; i++) {
    const at = new Date(t0 + i * 900e3).toISOString(), end = new Date(t0 + i * 900e3 + 150e3).toISOString();
    const b = Number(insB.run(planId, `${planId}@${at}`, bcfg, at, at, end).lastInsertRowid);
    firstBatch ??= b; lastBatch = b;
    insS.run(b, 0, 'probe', 'Network path', URLS[0], '-', 'probe', 1, 1, at, end);
    for (const [u, url] of URLS.entries()) {
      const st = Number(insS.run(b, 1 + u, 'lighthouse', `Lighthouse: ${url}`, url, 'moto-g-power', 'slow-4g', RUNS + 1, RUNS, at, end).lastInsertRowid);
      for (let r = 0; r <= RUNS; r++) {
        const m = JSON.stringify({ score: 80 + ((i + r) % 7), fcp: 1500 + ((i * 7 + r) % 90), lcp: 2400 + ((i * 13 + r * 5) % 160), tbt: 100 + (r % 5), cls: 0.01, si: 3000 + (i % 50), tti: 4000, ttfb: 200 + (i % 9), bytes: 1500, requests: 60 });
        insM.run(b, st, url, r, r === 0 ? 1 : 0, m, env, at);
      }
    }
    insL.run(b, at, `Started audit batch "year"`); insL.run(b, end, 'Finished: done');
  }
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return { firstBatch, lastBatch };
}
