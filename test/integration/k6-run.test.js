// k6 process handling with a stand-in k6 (see helpers/fake-k6.mjs): completion, graceful Stop
// on every OS, and no unsupervised load test left running after PerfWatch is killed.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DIRS } from '../../src/db.js';
import { normalizeProfile, buildPlan, runK6, k6Version } from '../../src/tools/k6.js';
import { isAlive, sleep, killTree } from '../../src/util.js';
import { startServer } from '../helpers/server.js';
import { startSite } from '../helpers/site.js';

const FAKE = `--import=${pathToFileURL(path.join(import.meta.dirname, '..', 'helpers', 'fake-k6.mjs')).href}`;
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${FAKE}`.trim(); // inherited by spawned "k6"
const plan = buildPlan(normalizeProfile({ type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'http://127.0.0.1:1/' }] }), { k6MaxVUs: 10, k6MaxDurationMin: 5, k6MaxRps: 100 }).plan;
let n = 0;
const workDir = () => path.join(DIRS.tmp, `k6-test-${++n}`);

test('k6 version is detected', async () => {
  assert.match(await k6Version(process.execPath), /k6 v1\.8\.1/);
});

test('a finished load test returns its summary', async () => {
  process.env.FAKE_K6_SECONDS = '1';
  const progress = [];
  const r = await runK6({ plan, k6Path: process.execPath, workDir: workDir(), onProgress: (p) => progress.push(p) });
  assert.equal(r.error, null);
  assert.equal(r.summary.requests, 120);
  assert.ok(progress.length > 0);
  assert.ok(r.generator && r.generator.cores > 0, 'CPU of the load generator was not sampled');
});

test('Stop ends k6 gracefully on every OS and keeps the partial summary', async () => {
  process.env.FAKE_K6_SECONDS = '60';
  const dir = workDir();
  const control = {};
  const t0 = Date.now();
  const done = runK6({ plan, k6Path: process.execPath, workDir: dir, control });
  await sleep(1500);
  control.kill();
  const r = await done;
  assert.ok(Date.now() - t0 < 10000, 'stop took too long');
  assert.equal(r.error, 'Stopped by user');
  assert.ok(fs.existsSync(path.join(dir, 'stopped-via-api')), 'k6 was not asked to stop through its API');
  assert.ok(r.summary, 'partial results were lost');
  assert.equal(r.summary.requests, 120);
});

test('killing PerfWatch during a load test does not leave k6 running', async (t) => {
  const site = await startSite();
  let srv = await startServer({ env: { NODE_OPTIONS: FAKE, FAKE_K6_SECONDS: '120' } });
  let k6Pid = null;
  try {
    fs.writeFileSync(path.join(srv.dataDir, 'local-config.json'), JSON.stringify({ k6Path: process.execPath }));
    const prof = await srv.api('POST', '/api/k6profiles', { name: 'L', profile: { type: 'smoke', permission: true, journey: [{ name: 'Home', url: site.origin }] } });
    assert.equal(prof.status, 200, prof.text);
    const { batchId } = (await srv.api('POST', `/api/k6profiles/${prof.json.id}/run`, {})).json;
    const pidFile = path.join(srv.dataDir, 'tmp', `k6-${batchId}`, 'fake-k6.pid');
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await sleep(100);
    assert.ok(fs.existsSync(pidFile), 'the load test never started');
    k6Pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await srv.stop('SIGKILL');
    await sleep(1000);
    // Windows puts child processes in a job object that dies with the parent, so k6 cannot outlive
    // PerfWatch there. Linux and macOS have no such link: that is the case this test guards.
    if (!isAlive(k6Pid)) { t.skip('the OS ended k6 together with PerfWatch (Windows job object)'); return; }

    srv = await startServer({ dataDir: srv.dataDir, env: { NODE_OPTIONS: FAKE } });
    for (let i = 0; i < 30 && isAlive(k6Pid); i++) await sleep(200);
    assert.equal(isAlive(k6Pid), false, 'k6 kept loading the site after PerfWatch was killed');
    assert.equal((await srv.api('GET', `/api/batches/${batchId}`)).json.batch.status, 'interrupted');
  } finally {
    if (k6Pid) killTree(k6Pid);
    await srv.stop();
    await site.close();
  }
});

test('Stop pressed the moment a load test starts is not lost', async () => {
  process.env.FAKE_K6_SECONDS = '60';
  const control = {};
  const t0 = Date.now();
  const done = runK6({ plan, k6Path: process.execPath, workDir: workDir(), control });
  control.kill(); // before k6 has even been started
  const r = await done;
  assert.equal(r.error, 'Stopped by user');
  assert.ok(Date.now() - t0 < 25000, `load test kept running for ${Date.now() - t0} ms after Stop`);
});

test('a failing site cannot flood the log: k6 warnings are capped and summarised', async () => {
  process.env.FAKE_K6_SECONDS = '1';
  process.env.FAKE_K6_WARN_LINES = '5000';
  const lines = [];
  try {
    await runK6({ plan, k6Path: process.execPath, workDir: workDir(), onLine: (l) => lines.push(l) });
  } finally { delete process.env.FAKE_K6_WARN_LINES; }
  assert.ok(lines.length <= 21, `${lines.length} warning lines reached PerfWatch`);
  assert.match(lines.at(-1), /^4,980 more k6 warnings were not logged/);
});
