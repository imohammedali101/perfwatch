// A finished batch of one Lighthouse test (and its step) with the given LCP values, for the report tests. Returns the batch id.
import { run, now } from '../../src/db.js';

export const PLAN = { urls: ['https://a.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 5, warmup: false, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'] }, crux: { enabled: false } };

export function seedBatch(lcps, { url = 'https://a.test/', tbt = 50 } = {}) {
  const b = Number(run("INSERT INTO batches(plan_id, name, kind, trigger, status, config, env, created_at, started_at, finished_at) VALUES (1, 'p', 'audit', 'schedule', 'done', ?, '{}', ?, ?, ?)",
    JSON.stringify({ plan: { ...PLAN, urls: [url] } }), now(), now(), now()).lastInsertRowid);
  const st = Number(run("INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done) VALUES (?, 0, 'lighthouse', 'LH', ?, 'moto-g-power', 'slow-4g', 'local', 'done', 5, 5)", b, url).lastInsertRowid);
  lcps.forEach((lcp, i) => run("INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, ok, metrics, env, created_at) VALUES (?, ?, 'lighthouse', ?, 'moto-g-power', 'slow-4g', 'local', ?, 1, ?, ?, ?)",
    b, st, url, i, JSON.stringify({ score: 80, lcp, tbt, cls: 0, fcp: 1000, si: 2000, ttfb: 100, tti: 3000, bytes: 500, requests: 20 }), JSON.stringify({ lighthouseVersion: '13.5.0', chromeVersion: '141.0.0.0', benchmarkIndex: 2000 }), now()));
  return b;
}
