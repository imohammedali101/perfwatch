// Runs the real k6 binary (pinned in CI) so a change in its summary format is caught.
import '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DIRS } from '../../src/db.js';
import { normalizeProfile, buildPlan, runK6, k6Version } from '../../src/tools/k6.js';
import { startSite } from '../helpers/site.js';

const K6 = process.env.PERFWATCH_K6_PATH || 'k6';
const version = await k6Version(K6);
let site;
before(async () => { site = await startSite(); });
after(async () => { await site?.close(); });

test('a k6 smoke test produces a complete summary', { skip: !version && 'k6 is not installed', timeout: 180000 }, async () => {
  const profile = normalizeProfile({ type: 'smoke', permission: true, p95Ms: 5000, journey: [{ name: 'Home', url: `${site.origin}/cdn` }, { name: 'Missing', url: `${site.origin}/nope`, expectStatus: 404 }] });
  const { errors, plan } = buildPlan(profile, { k6MaxVUs: 10, k6MaxDurationMin: 5, k6MaxRps: 100 });
  assert.deepEqual(errors, []);
  const progress = [];
  const r = await runK6({ plan, k6Path: K6, workDir: path.join(DIRS.tmp, 'k6-contract'), onProgress: (p) => progress.push(p) });
  assert.equal(r.error, null, r.error);
  const s = r.summary;
  assert.ok(s.requests > 0);
  assert.ok(s.rps > 0);
  assert.equal(typeof s.latency.p95, 'number');
  assert.equal(typeof s.latency.med, 'number');
  assert.equal(s.errorRate, 0); // the 404 step expects 404
  assert.equal(s.checks.rate, 1);
  assert.equal(s.thresholdsPassed, true);
  assert.deepEqual(s.steps.map((x) => x.name).sort(), ['Home', 'Missing']);
  assert.ok(s.steps.every((x) => typeof x.p95 === 'number' && x.errorRate === 0));
  assert.equal(typeof s.phases.waiting.avg, 'number');
  assert.ok(progress.length > 0, 'no progress lines parsed from k6 output');
  // The fixture's /cdn page answers MISS once, then HIT; /nope sends no cache header.
  assert.ok(s.cache.hit > 0 && s.cache.miss === 1 && s.cache.unknown > 0, JSON.stringify(s.cache));
  assert.ok(s.statuses.ok > 0 && s.statuses.client > 0 && s.statuses.limited === 0, JSON.stringify(s.statuses));
  assert.equal(s.droppedIterations, 0);
  assert.ok(r.generator.cpuAvg != null, 'generator CPU missing');
  console.log(`k6 ${version}: ${s.requests} requests`);
});

test('Stop through the k6 REST API ends the test early and keeps a summary', { skip: !version && 'k6 is not installed', timeout: 120000 }, async () => {
  const profile = normalizeProfile({ type: 'smoke', permission: true, p95Ms: 5000, journey: [{ name: 'Home', url: `${site.origin}/` }] });
  const { plan } = buildPlan(profile, { k6MaxVUs: 10, k6MaxDurationMin: 5, k6MaxRps: 100 });
  const control = {};
  const t0 = Date.now();
  const done = runK6({ plan, k6Path: K6, workDir: path.join(DIRS.tmp, 'k6-stop'), control });
  await new Promise((r) => setTimeout(r, 8000));
  control.kill();
  const r = await done;
  assert.ok(Date.now() - t0 < 40000, `stop took ${Date.now() - t0} ms`);
  assert.equal(r.error, 'Stopped by user');
  assert.ok(r.summary, 'partial results were lost');
  assert.ok(r.summary.requests > 0);
});
