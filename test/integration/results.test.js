// /api/results computed from streamed rows: the numbers must equal what a hand calculation gives.
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, run, now } from '../../src/db.js';
import { startServer } from '../helpers/server.js';

let srv;
const A = 'https://a.test/', B = 'https://b.test/', LONG = 'https://long.test/';
const env = (bench, chrome = '155.0.1.2') => JSON.stringify({ lighthouseVersion: '13.5.0', benchmarkIndex: bench, chromeVersion: chrome, hostUserAgent: 'x'.repeat(300) });

before(async () => {
  const batch = (at) => Number(run("INSERT INTO batches(name, kind, trigger, status, config, created_at, finished_at) VALUES ('t', 'audit', 'manual', 'done', '{}', ?, ?)", at, at).lastInsertRowid);
  const m = (b, url, lcp, o = {}) => run("INSERT INTO measurements(batch_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, created_at) VALUES (?, 'lighthouse', ?, 'moto-g-power', 'slow-4g', 'local', 0, ?, ?, ?, ?, ?)",
    b, url, o.warmup ? 1 : 0, o.ok === false ? 0 : 1, JSON.stringify({ score: 90, lcp, tbt: 10, cls: 0, fcp: lcp / 2, si: lcp, ttfb: 100 }), o.env ?? env(2000), now());
  const b1 = batch(new Date(Date.now() - 3 * 3600e3).toISOString()), b2 = batch(new Date(Date.now() - 2 * 3600e3).toISOString()), b3 = batch(new Date(Date.now() - 3600e3).toISOString());
  // Page A: 2000, 2100, 2200 in batch 1; 2300 and a failed run in batch 2; a warm-up (must be ignored) and 2400 in batch 3 with another Chrome.
  for (const v of [2000, 2100, 2200]) m(b1, A, v);
  m(b2, A, 2300); m(b2, A, 0, { ok: false });
  m(b3, A, 9999, { warmup: true }); m(b3, A, 2400, { env: env(2000, '156.0.9.9') });
  // Page B: one batch, an environment value that is not valid JSON (the endpoint must not fail on it).
  m(b3, B, 1500, { env: '{not json' }); m(b3, B, 1600); m(b3, B, 1700);
  // A long history for page LONG: 1000 batches with lcp 3000 + i, to exercise thinning.
  db.exec('BEGIN');
  for (let i = 0; i < 1000; i++) { const b = batch(new Date(Date.now() - (2000 - i) * 60e3).toISOString()); m(b, LONG, 3000 + i); }
  db.exec('COMMIT');
  srv = await startServer({ dataDir: TEST_DATA });
});
after(async () => { await srv?.stop(); });

const keyOf = (url) => `lighthouse|${url}|moto-g-power|slow-4g|local`;
const get = async (q = '') => (await srv.api('GET', `/api/results?days=30${q}`)).json;

test('groups: counts, medians, spread, failures, versions and flags match a hand calculation', async () => {
  const r = await get();
  const a = r.groups.find((g) => g.key === keyOf(A)), b = r.groups.find((g) => g.key === keyOf(B));
  // Page A: successes 2000 2100 2200 2300 2400 (the warm-up 9999 and the failed run are not measured).
  assert.deepEqual([a.n, a.failed, a.attempts, a.batches], [5, 1, 6, 3]);
  assert.deepEqual([a.metrics.lcp.median, a.metrics.lcp.min, a.metrics.lcp.max, a.metrics.lcp.mean], [2200, 2000, 2400, 2200]);
  assert.ok(Math.abs(a.metrics.lcp.std - Math.sqrt(25000)) < 1e-6);
  assert.equal(a.metrics.lcp.rating, 'good');
  assert.deepEqual(a.versions, ['13.5.0']);
  assert.equal(a.benchmark.median, 2000);
  const flags = a.flags.map((f) => f.text).join(' | ');
  assert.match(flags, /1 of 6 attempts failed and were retried or excluded/);
  assert.match(flags, /Mixed Chrome versions \(155, 156\)/);
  // Page B: one run has an environment that is not valid JSON; it still counts, it just has no machine speed.
  assert.deepEqual([b.n, b.metrics.lcp.median], [3, 1600]);
  assert.equal(b.benchmark.n, 2);
});

test('trend: one point per batch with its median, minimum, maximum and run count', async () => {
  const t = (await get()).trend[keyOf(A)];
  assert.deepEqual(t.map((p) => [p.metrics.lcp.median, p.metrics.lcp.min, p.metrics.lcp.max, p.metrics.lcp.n]), [[2100, 2000, 2200, 3], [2300, 2300, 2300, 1], [2400, 2400, 2400, 1]]);
  assert.ok(t.every((p) => p.batchId && p.at));
});

test('a long history is thinned for the chart without losing the extremes or the run count', async () => {
  const r = await get();
  const t = r.trend[keyOf(LONG)];
  assert.ok(t.length <= 400 && t.length >= 300, `${t.length} points`);
  assert.equal(Math.min(...t.map((p) => p.metrics.lcp.min)), 3000);
  assert.equal(Math.max(...t.map((p) => p.metrics.lcp.max)), 3999);
  assert.equal(t.reduce((a, p) => a + p.metrics.lcp.n, 0), 1000);
  assert.equal(r.groups.find((g) => g.key === keyOf(LONG)).n, 1000);
  assert.ok(t.every((p, i) => i === 0 || p.batchId > t[i - 1].batchId), 'points stay in time order');
});

test('filters and options', async () => {
  const r = await get(`&url=${encodeURIComponent(A)}`);
  assert.deepEqual(r.groups.map((g) => g.url), [A]);
  assert.deepEqual([...r.options.urls].sort(), [A, B, LONG].sort()); // the option list ignores the selected filter
  assert.equal(r.verdict.label !== undefined, true);
  const none = await get('&url=https%3A%2F%2Fnothing.test%2F'); // matching nothing is an empty result, not an error
  assert.deepEqual([none.groups.length, Object.keys(none.trend).length], [0, 0]);
});
