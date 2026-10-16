#!/usr/bin/env node
// Fault injection against the REAL stack (real Chrome, real k6): what happens when things go wrong
// while work is in flight, and whether anything is left running afterwards.
//
//   A  the server is killed (kill -9) in the middle of a Lighthouse audit
//   B  the server is killed in the middle of a k6 load test
//   C  Stop is pressed in the middle of a Lighthouse audit
//   D  the site goes down in the middle of a batch, then comes back
//   E  a second server is started on the same data folder
//
// Usage: npm run faults:real -- [--json out.json]     (about 8 minutes; needs Chrome and k6)
// Exit codes: 0 all checks pass, 1 a check failed.
import fs from 'node:fs';
import path from 'node:path';
import { Launcher } from 'chrome-launcher';
import { startServer } from '../test/helpers/server.js';
import { startSite } from '../test/helpers/site.js';
import { chromeProcs, k6Procs, sleep, waitFor } from './proc-util.js';

const JSON_OUT = process.argv.includes('--json') ? path.resolve(process.argv[process.argv.indexOf('--json') + 1]) : null;
if (!Launcher.getInstallations().length) { console.error('Chrome is not installed.'); process.exit(1); }

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].toUpperCase().split(',') : null;
const want = (k) => !only || only.includes(k);
const checks = [], timings = {};
const check = (name, pass, detail) => { checks.push({ name, pass, detail }); console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}: ${detail}`); };
const REAL = { PERFWATCH_LH_CHILD: '' };
const lhPlan = (srv, urls, extra = {}) => srv.api('POST', '/api/plans', { name: 'f', config: { urls, devices: ['desktop-1350'], networks: ['none'], runs: 2, warmup: true, probe: { enabled: false }, ...extra }, schedule: {} });
const status = async (srv, id) => (await srv.api('GET', `/api/batches/${id}`)).json;
const runPlan = async (srv, planId) => (await srv.api('POST', `/api/plans/${planId}/run`, {})).json.batchId;
const finished = (srv, id, ms = 240000) => waitFor(async () => !['queued', 'running'].includes((await status(srv, id)).batch.status), ms, 500);

console.log('\n== A. server killed (kill -9) in the middle of a Lighthouse audit');
if (want('A')) {
  const site = await startSite(); let srv = await startServer({ env: REAL });
  try {
    const id = await runPlan(srv, (await lhPlan(srv, [`${site.origin}/docs/a`])).json.plan.id);
    const started = await waitFor(() => chromeProcs() > 0, 90000);
    check('an audit was running (Chrome alive)', started != null, `Chrome appeared after ${started?.toFixed(1)} s`);
    await srv.stop('SIGKILL');
    const selfClean = await waitFor(() => chromeProcs() === 0, 20000);
    timings.chromeGoneAfterKillSec = selfClean;
    console.log(`  Chrome ${selfClean != null ? `closed by itself after ${selfClean.toFixed(1)} s` : 'still running 20 s after the kill'}`);
    srv = await startServer({ dataDir: srv.dataDir, env: REAL });
    const gone = await waitFor(() => chromeProcs() === 0, 15000);
    check('no PerfWatch Chrome left after restart', gone != null, `${chromeProcs()} processes`);
    const b = await status(srv, id);
    check('the batch is marked interrupted with nothing left "running"', b.batch.status === 'interrupted' && b.stepList.every((s) => !['running', 'pending'].includes(s.status)), `${b.batch.status}; steps: ${b.stepList.map((s) => s.status).join(', ')}`);
    const left = fs.readdirSync(path.join(srv.dataDir, 'tmp')).filter((n) => n.startsWith('perfwatch-chrome-') || n.startsWith('job-'));
    check('temp folders of the killed run were cleaned up', left.length === 0, left.join(', ') || 'none');
    const next = await runPlan(srv, (await srv.api('GET', '/api/plans')).json[0].id);
    await finished(srv, next);
    check('the next batch after the crash succeeds', (await status(srv, next)).batch.status === 'done', (await status(srv, next)).batch.status);
  } finally { await srv.stop(); await site.close(); }
}

console.log('\n== B. server killed in the middle of a k6 load test');
if (want('B')) {
  const site = await startSite(); let srv = await startServer();
  try {
    const prof = await srv.api('POST', '/api/k6profiles', { name: 'L', profile: { type: 'smoke', permission: true, journey: [{ name: 'Fast', url: `${site.origin}/plain` }] } });
    const id = (await srv.api('POST', `/api/k6profiles/${prof.json.id}/run`, {})).json.batchId;
    const started = await waitFor(() => k6Procs() > 0, 30000);
    check('a load test was running (k6 alive)', started != null, `k6 appeared after ${started?.toFixed(1)} s`);
    await srv.stop('SIGKILL');
    const gone = await waitFor(() => k6Procs() === 0, 20000);
    timings.k6GoneAfterKillSec = gone;
    console.log(`  k6 ${gone != null ? `ended by itself after ${gone.toFixed(1)} s` : 'still running 20 s after the kill'}`);
    srv = await startServer({ dataDir: srv.dataDir });
    const cleaned = await waitFor(() => k6Procs() === 0, 15000);
    check('no load test left running after restart', cleaned != null, `${k6Procs()} k6 processes`);
    check('the load-test batch is marked interrupted', (await status(srv, id)).batch.status === 'interrupted', (await status(srv, id)).batch.status);
  } finally { await srv.stop(); await site.close(); }
}

console.log('\n== C. Stop pressed in the middle of a Lighthouse audit');
if (want('C')) {
  const site = await startSite(); const srv = await startServer({ env: REAL });
  try {
    const id = await runPlan(srv, (await lhPlan(srv, [`${site.origin}/docs/a`, `${site.origin}/about`])).json.plan.id);
    await waitFor(() => chromeProcs() > 0, 90000);
    await sleep(1500);
    const t0 = Date.now();
    await srv.api('POST', `/api/batches/${id}/cancel`, {});
    const done = await finished(srv, id, 30000);
    timings.stopSec = (Date.now() - t0) / 1000;
    const b = await status(srv, id);
    check('Stop ends the batch in under 5 s', done != null && timings.stopSec < 5 && b.batch.status === 'cancelled', `${b.batch.status} after ${timings.stopSec.toFixed(1)} s`);
    const gone = await waitFor(() => chromeProcs() === 0, 10000);
    check('Chrome is gone within 10 s of Stop', gone != null, `${gone?.toFixed(1)} s`);
    check('remaining steps are marked skipped, not left pending', b.stepList.every((s) => s.status !== 'pending' && s.status !== 'running'), b.stepList.map((s) => s.status).join(', '));
  } finally { await srv.stop(); await site.close(); }
}

console.log('\n== D. the site goes down in the middle of a batch, then comes back');
if (want('D')) {
  let site = await startSite(); const port = site.port; const srv = await startServer({ env: REAL });
  try {
    const planId = (await lhPlan(srv, [`${site.origin}/docs/a`, `${site.origin}/about`, `${site.origin}/docs/b`], { runs: 2 })).json.plan.id;
    const id = await runPlan(srv, planId);
    await waitFor(() => chromeProcs() > 0, 90000);
    await site.close(); // the site disappears while the first page is being audited
    await finished(srv, id);
    const b = await status(srv, id);
    const reasons = b.stepList.filter((s) => s.tool === 'lighthouse').map((s) => `${s.status}${s.reason ? ` (${s.reason.slice(0, 110)})` : ''}`);
    check('the batch ends with a clear status instead of hanging', ['partial', 'failed'].includes(b.batch.status), `${b.batch.status}; ${reasons.join('; ')}`);
    check('no PerfWatch Chrome left behind', (await waitFor(() => chromeProcs() === 0, 15000)) != null, `${chromeProcs()} processes`);
    site = await startSite({ port });
    const again = await runPlan(srv, planId);
    await finished(srv, again);
    check('the next batch succeeds once the site is back', (await status(srv, again)).batch.status === 'done', (await status(srv, again)).batch.status);
  } finally { await srv.stop(); await site.close(); }
}

console.log('\n== E. a second server on the same data folder');
if (want('E')) {
  const srv = await startServer();
  try {
    let refused = false, msg = '';
    try { await startServer({ dataDir: srv.dataDir }); } catch (e) { refused = /already running/.test(e.message); msg = e.message.split('\n')[0]; }
    check('the second server refuses to start', refused, msg);
    check('the first server is unaffected', (await srv.api('GET', '/api/status')).status === 200, 'status 200');
  } finally { await srv.stop(); }
}

const failed = checks.filter((c) => !c.pass);
console.log(`\n${failed.length ? `FAIL: ${failed.length} of ${checks.length} checks failed` : `PASS: all ${checks.length} checks passed`}`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ verdict: failed.length ? 'FAIL' : 'PASS', fails: failed.map((c) => `${c.name}: ${c.detail}`), checks, timings }, null, 2));
process.exit(failed.length ? 1 : 0);
