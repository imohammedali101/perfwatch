// Report building end to end from database rows: batch, phase, overall, compare, CSV and bundles.
import '../helpers/tmpdata.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { run, now } from '../../src/db.js';
import { buildReport, buildCompareReport, buildCsv, exportBundle } from '../../src/reports.js';
import { importBundle } from '../../src/maintenance.js';

const PLAN = { urls: ['https://a.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 5, warmup: false, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'] }, crux: { enabled: false } };
const batches = [];

function seed(lcps, { url = 'https://a.test/', tbt = 50 } = {}) {
  const b = Number(run(`INSERT INTO batches(plan_id, name, kind, trigger, status, config, env, created_at, started_at, finished_at) VALUES (1, 'p', 'audit', 'schedule', 'done', ?, '{}', ?, ?, ?)`,
    JSON.stringify({ plan: PLAN }), now(), now(), now()).lastInsertRowid);
  const st = Number(run(`INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done) VALUES (?, 0, 'lighthouse', 'LH', ?, 'moto-g-power', 'slow-4g', 'local', 'done', 5, 5)`, b, url).lastInsertRowid);
  lcps.forEach((lcp, i) => run(`INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, ok, metrics, env, created_at) VALUES (?, ?, 'lighthouse', ?, 'moto-g-power', 'slow-4g', 'local', ?, 1, ?, ?, ?)`,
    b, st, url, i, JSON.stringify({ score: 80, lcp, tbt, cls: 0, fcp: 1000, si: 2000, ttfb: 100, tti: 3000, bytes: 500, requests: 20 }), JSON.stringify({ lighthouseVersion: '13.5.0', chromeVersion: '141.0.0.0', benchmarkIndex: 2000 }), now()));
  batches.push(b);
  return b;
}

before(() => {
  seed([2000, 2010, 1990, 2005, 1995]);
  seed([2000, 2020, 1980, 2001, 1999]);
  seed([2600, 2610, 2590, 2605, 2595], { tbt: 0 });
});

test('batch report compares with earlier batches of the same plan and flags the regression', () => {
  const r = buildReport('batch', batches[2]);
  assert.match(r.markdown, /## 4\. Comparison/);
  assert.match(r.markdown, /This batch and the 2 previous batches/);
  const lcp = r.json.comparison.tests[0].rows.find((x) => x.id === 'lcp');
  assert.equal(lcp.assessment, 'Worse');
  assert.match(r.markdown, /Biggest LCP change .*\+0\.60 s \(\+30\.0%\)/);
});

test('compare report across chosen batches, phases and overall report', () => {
  const c = buildCompareReport({ batches: batches.join(',') });
  assert.match(c.markdown, /## 3\. Comparison/);
  assert.equal(c.verdict.label, 'Got worse');
  assert.throws(() => buildCompareReport({ batches: String(batches[0]) }), /at least two/);
  const p1 = Number(run("INSERT INTO phases(name, created_at) VALUES ('before', ?)", now()).lastInsertRowid);
  const p2 = Number(run("INSERT INTO phases(name, created_at) VALUES ('after', ?)", now()).lastInsertRowid);
  run('INSERT INTO phase_batches VALUES (?, ?), (?, ?), (?, ?)', p1, batches[0], p1, batches[1], p2, batches[2]);
  const ph = buildReport('phase', p2);
  // Phases compare batch medians: 2 vs 1 batches is too few to be sure.
  assert.equal(ph.json.comparison.tests[0].rows.find((x) => x.id === 'lcp').assessment, 'Worse (low confidence)');
  assert.match(buildReport('overall', null).markdown, /# Overall performance report/);
});

test('the overall report can be limited to one plan or one site', () => {
  const other = Number(run(`INSERT INTO batches(plan_id, name, kind, trigger, status, config, env, created_at, started_at, finished_at) VALUES (2, 'other', 'audit', 'schedule', 'done', ?, '{}', ?, ?, ?)`,
    JSON.stringify({ plan: { ...PLAN, urls: ['https://other.test/shop/'] } }), now(), now(), now()).lastInsertRowid);
  const all = buildReport('overall', null);
  const byPlan = buildReport('overall', null, { plan: '1' });
  const bySite = buildReport('overall', null, { site: 'https://other.test' });
  assert.ok(all.json.batches.length >= 4);
  assert.ok(byPlan.json.batches.length >= 3 && byPlan.json.batches.every((b) => batches.includes(b.id)), 'only plan 1 batches');
  assert.ok(!byPlan.json.batches.some((b) => b.id === other));
  assert.deepEqual(bySite.json.batches.map((b) => b.id), [other]);
  assert.match(bySite.markdown, /other\.test/);
  assert.deepEqual(buildReport('overall', null, { site: 'https://nowhere.test' }).json.batches, []);
});

test('CSV export has a header and one line per run', () => {
  const lines = buildCsv('batch', batches[0]).trim().split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^id,batch_id,created_at,tool,url/);
});

test('bundle export → import round trip keeps every run', () => {
  const bundle = exportBundle(batches[0]);
  const r = importBundle(JSON.parse(JSON.stringify(bundle)));
  assert.equal(r.duplicate, false);
  assert.equal(r.measurements, 5);
  const rep = buildReport('batch', r.id);
  assert.equal(rep.json.groups[0].n, 5);
});
