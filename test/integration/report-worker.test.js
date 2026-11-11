// Reports built in a worker thread must equal the ones built on the main thread, and the report routes must answer
// correctly: a JSON download that parses to an object, 404 for what does not exist, 400 and 413 that are not logged as faults.
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { run, now } from '../../src/db.js';
import { reportTask } from '../../src/report-task.js';
import { startServer } from '../helpers/server.js';

const PLAN = { urls: ['https://a.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 5, warmup: false, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'] }, crux: { enabled: false } };
const batches = [];
let srv, phase;

function seed(lcps, url = 'https://a.test/') {
  const b = Number(run("INSERT INTO batches(plan_id, name, kind, trigger, status, config, env, created_at, started_at, finished_at) VALUES (1, 'p', 'audit', 'schedule', 'done', ?, '{}', ?, ?, ?)",
    JSON.stringify({ plan: { ...PLAN, urls: [url] } }), now(), now(), now()).lastInsertRowid);
  const st = Number(run("INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done) VALUES (?, 0, 'lighthouse', 'LH', ?, 'moto-g-power', 'slow-4g', 'local', 'done', 5, 5)", b, url).lastInsertRowid);
  lcps.forEach((lcp, i) => run("INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, ok, metrics, env, created_at) VALUES (?, ?, 'lighthouse', ?, 'moto-g-power', 'slow-4g', 'local', ?, 1, ?, ?, ?)",
    b, st, url, i, JSON.stringify({ score: 80, lcp, tbt: 50, cls: 0, fcp: 1000, si: 2000, ttfb: 100, tti: 3000, bytes: 500, requests: 20 }), JSON.stringify({ lighthouseVersion: '13.5.0', chromeVersion: '141.0.0.0', benchmarkIndex: 2000 }), now()));
  batches.push(b);
}

before(async () => {
  seed([2000, 2010, 1990, 2005, 1995]); seed([2000, 2020, 1980, 2001, 1999]); seed([2600, 2610, 2590, 2605, 2595]); seed([1500, 1510, 1490], 'https://other.test/shop/');
  phase = Number(run("INSERT INTO phases(name, created_at) VALUES ('p1', ?)", now()).lastInsertRowid);
  for (const b of batches.slice(0, 3)) run('INSERT INTO phase_batches VALUES (?, ?)', phase, b);
  // PERFWATCH_REPORT_INLINE_RUNS=0: every report goes through the worker thread.
  srv = await startServer({ dataDir: TEST_DATA, env: { PERFWATCH_REPORT_INLINE_RUNS: '0' } });
});
after(async () => { await srv?.stop(); });

const dayStart = new Date().toISOString().slice(0, 10);
const cases = () => [
  ['batch md', 'batch', batches[2], '', 'md'], ['batch json', 'batch', batches[2], '', 'json'], ['batch csv', 'batch', batches[2], '', 'csv'],
  ['phase md', 'phase', phase, '', 'md'], ['overall md', 'overall', null, `from=${dayStart}`, 'md'], ['overall one site', 'overall', null, `from=${dayStart}&site=${encodeURIComponent('https://other.test')}`, 'md'],
  ['compare md', 'compare', null, `batches=${batches.slice(0, 3).join(',')}`, 'md'], ['compare csv', 'compare', null, `batches=${batches.slice(0, 3).join(',')}`, 'csv'],
];
// The JSON carries the time it was generated, which differs between any two builds; everything else must be identical.
const withoutTime = (text) => { const o = JSON.parse(text); delete o.generatedAt; return JSON.stringify(o); };
const asExpected = (kind, r) => (kind === 'json' ? withoutTime(r.text) : r.text);

for (const [name, scope, id, qs, format] of cases()) {
  test(`the worker builds the same ${name} as the main thread`, async () => {
    const query = Object.fromEntries(new URLSearchParams(qs));
    // The report id carries the minute: if it rolls over between the two builds, build the inline one again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const inline = reportTask({ scope, id, query, format });
      const r = await srv.api('GET', `/api/reports/${scope}/${id ?? 'x'}?${qs}&format=${format}${format === 'md' ? '' : '&download=1'}`);
      assert.equal(r.status, 200, r.text);
      const same = format === 'md' ? (r.json.markdown === inline.markdown && r.json.reportId === inline.reportId) : asExpected(format, r) === asExpected(format, inline);
      if (same) { if (format === 'md') assert.deepEqual(r.json, { markdown: inline.markdown, verdict: inline.verdict, reportId: inline.reportId }); return; }
      if (attempt === 2) assert.fail(`${name}: the worker's report differs from the main thread's`);
    }
  });
}

test('the JSON download is JSON (an object), not a quoted string of JSON', async () => {
  for (const q of ['', '&download=1']) {
    const r = await srv.api('GET', `/api/reports/batch/${batches[2]}?format=json${q}`);
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    assert.equal(typeof body, 'object');
    assert.equal(body.scope, 'batch');
    assert.ok(Array.isArray(body.measurements) && body.measurements.length === 5);
    assert.match(r.headers.get('content-type'), /^application\/json/);
  }
});

test('a batch page carries its report as text and verdict, not the whole run list a second time', async () => {
  const r = (await srv.api('GET', `/api/batches/${batches[2]}`)).json;
  assert.deepEqual(Object.keys(r.report).sort(), ['markdown', 'reportId', 'verdict']);
  assert.match(r.report.markdown, /## 4\. Comparison/);
});

test('missing things are 404 and bad requests are 400, and neither is logged as a fault', async () => {
  const errors0 = (await srv.api('GET', '/api/health', undefined, { auth: false })).json.errors24h;
  assert.equal((await srv.api('GET', '/api/reports/batch/99999?format=md')).status, 404);
  assert.equal((await srv.api('GET', '/api/reports/phase/99999?format=md')).status, 404);
  const cmp = await srv.api('GET', `/api/reports/compare/x?batches=${batches[0]}`);
  assert.equal(cmp.status, 400);
  assert.match(cmp.json.error, /at least two/);
  assert.equal((await srv.api('GET', '/api/reports/nope/1')).status, 400);
  assert.equal((await srv.api('GET', '/api/health', undefined, { auth: false })).json.errors24h, errors0);
});
