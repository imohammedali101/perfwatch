// A request for more history than the analysis may use must fail with a clear message and leave the
// server running. (Before the analysis moved to a memory-capped worker, "Last year" killed the server.)
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, run, now } from '../../src/db.js';
import { startServer } from '../helpers/server.js';
import { seedYear } from '../helpers/year-db.js';

let srv;
before(async () => {
  seedYear({ db, run, now }, 20000); // 160,000 measurements
  srv = await startServer({ dataDir: TEST_DATA, env: { PERFWATCH_RESULTS_MEM_MB: '24', PERFWATCH_REPORT_MAX_RUNS: '5000' } });
});
after(async () => { await srv?.stop(); });

test('too much history: HTTP 507 with an actionable message, and the server keeps answering', async () => {
  const r = await srv.api('GET', '/api/results?days=3650');
  assert.equal(r.status, 507);
  assert.match(r.json.error, /too many runs to analyse at once\. Choose a shorter period/);
  assert.equal((await srv.api('GET', '/api/health', undefined, { auth: false })).status, 200);
  assert.equal((await srv.api('GET', '/api/status')).status, 200);
});

test('a smaller period still works afterwards, and a failed request does not block the next one', async () => {
  const r = await srv.api('GET', '/api/results?days=2');
  assert.equal(r.status, 200);
  assert.ok(r.json.groups.length > 0 && r.json.groups[0].n > 0);
});

test('a report for more runs than it can hold is refused with an explanation, not an error', async () => {
  const day = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
  // 160,000 runs over about 208 days: the whole history is far above the 5,000-run limit of this test.
  const big = await srv.api('GET', `/api/reports/overall/all?format=md&from=${day(400)}`);
  assert.equal(big.status, 413);
  assert.match(big.json.error, /holds 160,000 runs, and a report can cover up to 5,000\. Choose a shorter period or a phase\./);
  assert.equal((await srv.api('GET', `/api/reports/overall/all?format=csv&from=${day(400)}`)).status, 413);
  // Five days is about 3,840 runs: allowed.
  const small = await srv.api('GET', `/api/reports/overall/all?format=md&from=${day(5)}`);
  assert.equal(small.status, 200);
  assert.match(small.json.markdown, /# Overall performance report/);
  // Refusing a request is not a fault: the error counter stays at zero.
  assert.equal((await srv.api('GET', '/api/health', undefined, { auth: false })).json.errors24h, 0);
});
