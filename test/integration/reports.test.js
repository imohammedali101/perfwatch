// Report building end to end from database rows: batch, phase, overall, compare, CSV and bundles.
import '../helpers/tmpdata.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { run, now } from '../../src/db.js';
import { buildReport, buildCompareReport, buildCsv, exportBundle } from '../../src/reports.js';
import { importBundle } from '../../src/maintenance.js';
import { PLAN, seedBatch } from '../helpers/seed.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA_DIR } from '../../src/db.js';

const batches = [];
const seed = (lcps, opts) => batches.push(seedBatch(lcps, opts));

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
  assert.equal(lcp.assessment, 'Worse (indicative)', 'only 2 earlier batches: no calibrated reference yet');
  assert.match(r.markdown, /Biggest LCP change .*\+0\.60 s \(\+30\.0%\)/);
});

test('compare report across chosen batches, phases and overall report', () => {
  const c = buildCompareReport({ batches: batches.join(',') });
  assert.match(c.markdown, /## 3\. Comparison/);
  assert.equal(c.verdict.label, 'Indicative only', 'single batches cannot call a headline');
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

test('a comparison under different conditions is flagged in the report and does not count towards the headline', () => {
  const a = seedBatch([2000, 2010, 1990, 2005, 1995]), b = seedBatch([2600, 2610, 2590, 2605, 2595]);
  assert.equal(buildCompareReport({ batches: `${a},${b}` }).verdict.label, 'Indicative only', 'alike, but two single batches: an indication');
  run("UPDATE measurements SET env = json_set(env, '$.chromeVersion', '150.0.0.0') WHERE batch_id = ?", b);
  const q = buildCompareReport({ batches: `${a},${b}` });
  assert.equal(q.json.comparison.tests[0].comparability.level, 'qualified');
  assert.match(q.markdown, /\*\*Conditions differ:\*\* Chrome major version differs \(141 vs 150\)/);
  assert.equal(q.verdict.label, 'Mostly unchanged', 'a qualified row is not counted as worse');
  run("UPDATE measurements SET env = json_set(env, '$.throttlingMethod', 'devtools') WHERE batch_id = ?", b);
  run("UPDATE measurements SET env = json_set(env, '$.throttlingMethod', 'simulate') WHERE batch_id = ?", a);
  const n = buildCompareReport({ batches: `${a},${b}` });
  assert.match(n.markdown, /\*\*Not comparable:\*\*/);
  assert.match(n.markdown, /\| Not comparable \|/);
  assert.match(n.markdown, /cannot be compared/);
});

test('a report says when raw files are expired or unreadable, instead of silently leaving sections out', () => {
  const setFile = (batch, content) => {
    const rel = path.join('artifacts', String(batch), 'lh-1-0.json.gz');
    run('UPDATE measurements SET artifact = ? WHERE batch_id = ?', rel, batch);
    if (content !== null) { fs.mkdirSync(path.dirname(path.join(DATA_DIR, rel)), { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, rel), content); }
    return rel;
  };
  const gone = seedBatch([2000, 2010, 1990, 2005, 1995]);
  const goneRel = setFile(gone, null); // the file was removed by retention
  const expired = buildReport('batch', gone).markdown;
  assert.match(expired, /raw files? for 1 of 1 test.* (was|were) removed after 90 days/i);
  assert.match(expired, new RegExp(`\\| expired \\|`), 'the appendix no longer prints a path to a file that is gone');
  assert.ok(!expired.includes(goneRel.replace(/\\/g, '/')) || /expired/.test(expired));

  const bad = seedBatch([2000, 2010, 1990, 2005, 1995]);
  setFile(bad, 'not gzip at all');
  assert.match(buildReport('batch', bad).markdown, /could not be read/);

  const fine = seedBatch([2000, 2010, 1990, 2005, 1995]);
  setFile(fine, zlib.gzipSync(JSON.stringify({ issues: [{ title: 'Reduce unused JavaScript', display: '1.2 s' }] })));
  const ok = buildReport('batch', fine).markdown;
  assert.match(ok, /Reduce unused JavaScript/);
  assert.doesNotMatch(ok, /removed after 90 days|could not be read/);
});

test('the data-quality table gives the scheduled slots: planned, ran, skipped for being busy, and missed', () => {
  const phase = Number(run("INSERT INTO phases(name, created_at) VALUES ('Coverage', ?)", now()).lastInsertRowid);
  const add = (slot, status, error = null) => {
    const id = Number(run("INSERT INTO batches(plan_id, name, kind, trigger, slot_id, status, config, error, created_at, finished_at) VALUES (1, 'p', 'audit', ?, ?, ?, '{}', ?, ?, ?)", slot ? 'schedule' : 'manual', slot, status, error, now(), now()).lastInsertRowid);
    run('INSERT INTO phase_batches VALUES (?, ?)', phase, id);
  };
  add('cov@1', 'done'); add('cov@2', 'done'); add('cov@3', 'partial');
  add('cov@4', 'skipped', 'Skipped: batch #9 for this plan was still queued or running');
  add('cov@5', 'skipped', 'Not run: PerfWatch was not running'); add('cov@6', 'skipped', 'Not run: Scheduling was paused');
  add(null, 'done'); // a manual batch is not a slot
  assert.match(buildReport('phase', phase).markdown, /\| Scheduled slots \| 6 planned: 3 ran, 1 skipped because a batch was still running, 2 missed \(PerfWatch was not running, paused or asleep\) \|/);
});
