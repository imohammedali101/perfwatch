// Report build time at a large but realistic size: 200 pages × 2 devices × 5 runs × 6 batches
// (12,000 runs, 400 tests). Reports run in the same process as the runner, so a slow build
// would freeze the dashboard. Target 500 ms; the test fails above 1 s (regression guard).
// Measured on a Windows laptop after the indexing fixes: batch 510 ms, overall 491 ms, compare 459 ms
// (before: 9,009 / 1,572 / 7,592 ms). Run with `npm run test:perf`.
import '../helpers/tmpdata.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { db, run, now, DIRS, DATA_DIR } from '../../src/db.js';
import { buildReport, buildCompareReport, buildCsv } from '../../src/reports.js';

const PAGES = 200, DEVICES = ['moto-g-power', 'desktop-1350'], RUNS = 5, BATCHES = 6, BUDGET_MS = 1000;
const batchIds = [];

before(() => {
  const urls = Array.from({ length: PAGES }, (_, i) => `https://site.test/page-${i}`);
  const cfg = JSON.stringify({ plan: { urls: urls.slice(0, 1), devices: DEVICES, networks: ['slow-4g'], runs: RUNS, warmup: false, method: 'simulate', regions: ['local'], psi: { enabled: false }, crux: { enabled: false }, crawl: { enabled: true, depth: 2, maxPages: PAGES } } });
  const issues = zlib.gzipSync(JSON.stringify({ issues: Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, title: `Audit ${i}`, display: '100 ms' })), metrics: {}, env: {} }));
  const ins = db.prepare(`INSERT INTO measurements(batch_id, tool, url, device, network, region, run_index, ok, metrics, env, artifact, created_at) VALUES (?, 'lighthouse', ?, ?, 'slow-4g', 'local', ?, 1, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  for (let b = 0; b < BATCHES; b++) {
    const id = Number(run(`INSERT INTO batches(plan_id, name, kind, trigger, status, config, env, created_at, started_at, finished_at) VALUES (1, 'big', 'audit', 'schedule', 'done', ?, '{}', ?, ?, ?)`, cfg, now(), now(), now()).lastInsertRowid);
    batchIds.push(id);
    fs.mkdirSync(path.join(DIRS.artifacts, String(id)), { recursive: true });
    for (const [ui, url] of urls.entries()) for (const d of DEVICES) for (let r = 0; r < RUNS; r++) {
      const art = path.join(DIRS.artifacts, String(id), `lh-${ui}-${d}-${r}.json.gz`);
      if (r === RUNS - 1) fs.writeFileSync(art, issues);
      ins.run(id, url, d, r, JSON.stringify({ score: 70 + (r % 20), fcp: 1500 + r * 10, lcp: 2500 + b * 5 + r * 20, tbt: 100 + r, cls: 0.01, si: 3000, tti: 4000, ttfb: 200, bytes: 1500, requests: 60 }),
        JSON.stringify({ lighthouseVersion: '13.5.0', chromeVersion: '141.0.0.0', benchmarkIndex: 2000 + r }), r === RUNS - 1 ? path.relative(DATA_DIR, art) : null, now());
    }
  }
  db.exec('COMMIT');
});

function timed(label, fn) {
  fn(); // warm caches and the JIT once
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  console.log(`${label.padEnd(40)} ${ms.toFixed(0).padStart(6)} ms`);
  return { ms, out };
}

test(`report build times stay under ${BUDGET_MS} ms at ${PAGES * DEVICES.length * RUNS * BATCHES} runs`, () => {
  const last = batchIds[batchIds.length - 1];
  const results = [
    timed('batch report (+5 earlier batches)', () => buildReport('batch', last)),
    timed('overall report (all batches)', () => buildReport('overall', null)),
    timed(`compare report (${BATCHES} batch columns)`, () => buildCompareReport({ batches: batchIds.join(',') })),
    timed('CSV export (one batch)', () => buildCsv('batch', last)),
  ];
  console.log(`markdown size of batch report: ${(results[0].out.markdown.length / 1024).toFixed(0)} KB`);
  for (const r of results) assert.ok(r.ms < BUDGET_MS, `took ${r.ms.toFixed(0)} ms`);
});
