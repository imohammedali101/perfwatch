import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeProfile, buildPlan, parseSummary } from '../../src/tools/k6.js';
import { K6_TYPES } from '../../src/presets.js';

const CAPS = { k6MaxVUs: 200, k6MaxDurationMin: 30, k6MaxRps: 500 };
const prof = (o = {}) => normalizeProfile({ permission: true, vus: 10, durationMin: 5, rampUpMin: 1, targetRps: 10, maxRps: 100, journey: [{ url: 'https://a.test/' }, { url: 'https://a.test/b' }], ...o });

test('buildPlan: duration, peak users and peak rate for every test type', () => {
  const expected = {
    smoke: { seconds: 60, peakVUs: 2, peakRps: null },
    load: { seconds: 60 + 300 + 30, peakVUs: 10, peakRps: null },
    stress: { seconds: 120 + 300 + 60, peakVUs: 20, peakRps: null },
    spike: { seconds: 60 + 10 + 300 + 10 + 60 + 30, peakVUs: 10, peakRps: null },
    soak: { seconds: 120 + 300 + 120, peakVUs: 10, peakRps: null },
    'constant-rate': { seconds: 300, peakVUs: 10, peakRps: 20 },
    breakpoint: { seconds: 300, peakVUs: 10, peakRps: 200 },
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(K6_TYPES).sort());
  for (const [type, exp] of Object.entries(expected)) {
    const { errors, plan } = buildPlan(prof({ type }), CAPS);
    assert.deepEqual(errors, [], type);
    assert.deepEqual({ seconds: plan.seconds, peakVUs: plan.peakVUs, peakRps: plan.peakRps }, exp, type);
    assert.ok(plan.options.scenarios.main.executor, type);
  }
  // breakpoint always aborts on threshold failure
  assert.equal(buildPlan(prof({ type: 'breakpoint' }), CAPS).plan.options.thresholds.http_req_failed[0].abortOnFail, true);
});

test('buildPlan: safety caps and required fields', () => {
  assert.match(buildPlan(prof({ type: 'stress', vus: 150 }), CAPS).errors.join(), /peaks at 300 virtual users/);
  assert.match(buildPlan(prof({ type: 'soak', durationMin: 60 }), CAPS).errors.join(), /above your limit of 30/);
  assert.match(buildPlan(prof({ type: 'constant-rate', targetRps: 300 }), CAPS).errors.join(), /600 requests per second/);
  assert.match(buildPlan(prof({ permission: false }), CAPS).errors.join(), /permission/);
  assert.match(buildPlan(prof({ journey: [] }), CAPS).errors.join(), /at least one request/);
  assert.match(buildPlan(prof({ journey: [{ url: 'file:///x' }] }), CAPS).errors.join(), /full http/);
  assert.match(buildPlan(prof({ thinkMin: 5, thinkMax: 1 }), CAPS).errors.join(), /think time/);
});

test('normalizeProfile: sanitises names, methods and numbers', () => {
  const p = normalizeProfile({ type: 'weird', vus: -5, journey: [{ name: '<script>x</script>', method: 'delete', url: ' https://a.test/ ' }, { name: 'A' }, { name: 'A', method: 'TRACE' }] });
  assert.equal(p.type, 'load');
  assert.equal(p.vus, 1);
  assert.equal(p.journey[0].name, 'scriptxscript');
  assert.equal(p.journey[0].method, 'DELETE');
  assert.equal(p.journey[0].url, 'https://a.test/');
  assert.equal(p.journey[2].name, 'A 2');
  assert.equal(p.journey[2].method, 'GET');
  assert.equal(p.permission, false);
});

test('parseSummary: k6 JSON summary fixture', () => {
  const s = parseSummary(JSON.parse(fs.readFileSync(new URL('../fixtures/k6-summary.json', import.meta.url))));
  assert.equal(s.requests, 120);
  assert.equal(s.latency.p95, 210.5);
  assert.equal(s.errorRate, 0.01);
  assert.equal(s.thresholdsPassed, false);
  assert.deepEqual(s.thresholds.map((t) => t.expr).sort(), ['p(95)<200', 'p(99)<1500', 'rate<0.01', 'rate>=0.99']);
  assert.equal(s.steps.length, 1);
  assert.equal(s.steps[0].name, 'Home');
  assert.equal(s.steps[0].errorRate, 0.02);
  assert.equal(s.phases.waiting.avg, 90);
  assert.equal(s.droppedIterations, 4);
  assert.deepEqual(s.cache, { hit: 90, miss: 10, unknown: 20 });
  assert.deepEqual(s.statuses, { ok: 110, redirect: 0, forbidden: 0, limited: 8, client: 0, server: 2, network: 0 });
  assert.equal(parseSummary(null).requests, 0);
  assert.equal(parseSummary(null).droppedIterations, 0);
});

test('load-test caveats say when a result measured the wrong thing', async () => {
  const { loadTestCaveats } = await import('../../src/reports.js');
  const s = parseSummary(JSON.parse(fs.readFileSync(new URL('../fixtures/k6-summary.json', import.meta.url))));
  const text = loadTestCaveats({ ...s, generator: { cpuAvg: 91, cpuMax: 100, cores: 8 } }).join(' ');
  assert.match(text, /CPU averaged 91%/);
  assert.match(text, /4 journeys could not be started/);
  assert.match(text, /rate-limited 8 requests/);
  assert.match(text, /75% of responses came from a CDN cache/);
  assert.deepEqual(loadTestCaveats({ generator: { cpuAvg: 30 }, droppedIterations: 0, statuses: { forbidden: 0, limited: 0 }, cache: { hit: 0, miss: 5, unknown: 5 } }), []);
});

test('rate-paced tests send no think time (the arrival rate is the pacing)', () => {
  for (const type of ['constant-rate', 'breakpoint']) {
    const { plan } = buildPlan(prof({ type, thinkMin: 1, thinkMax: 3 }), CAPS);
    assert.deepEqual([plan.thinkMin, plan.thinkMax], [0, 0], type);
  }
  const { plan } = buildPlan(prof({ type: 'load', thinkMin: 1, thinkMax: 3 }), CAPS);
  assert.deepEqual([plan.thinkMin, plan.thinkMax], [1, 3]);
});

test('breakpoint result: the rate reached when the limits failed', async () => {
  const { breakpointResult } = await import('../../src/tools/k6.js');
  const p = prof({ type: 'breakpoint', startRps: 10, maxRps: 200, durationMin: 1 });
  // Same numbers as the measured run: aborted after 26 s of a 60 s ramp from 10 to 200 journeys/s.
  const r = breakpointResult(p, { durationSec: 26, thresholds: [{ metric: 'http_req_duration', expr: 'p(95)<300', ok: false }] });
  assert.equal(r.stopped, true);
  assert.equal(Math.round(r.journeysPerSec), 92);
  assert.equal(r.requestsPerSec, r.journeysPerSec * p.journey.length);
  assert.deepEqual(r.failed, ['http_req_duration p(95)<300']);
  assert.equal(breakpointResult(p, { durationSec: 61, thresholds: [] }).stopped, false); // ran the whole ramp
  assert.equal(breakpointResult(prof({ type: 'load' }), { durationSec: 5, thresholds: [] }), null);
});

test('peak sustained throughput comes from the best 5-second window of completed journeys', async () => {
  const { peakThroughput } = await import('../../src/tools/k6.js');
  // Ramp, then a plateau at 80/s (the site's capacity), then a burst too short to count.
  const s = []; let it = 0;
  for (let t = 0; t <= 30; t++) { it += t < 10 ? t * 8 : 80; s.push({ t, it }); }
  s.push({ t: 31, it: it + 500 });
  assert.equal(Math.round(peakThroughput(s.slice(0, -1))), 80);
  assert.equal(peakThroughput([{ t: 0, it: 0 }, { t: 2, it: 50 }]), null); // shorter than the window
});

test('breakpoint text leads with the sustained capacity', async () => {
  const { breakpointText } = await import('../../src/reports.js');
  const txt = breakpointText({ stopped: true, atSec: 26, journeysPerSec: 92.3, failed: ['http_req_duration p(95)<300'] }, null, 73.4);
  assert.match(txt, /^Capacity about 73\.4 journeys\/s.*offering about 92 journeys\/s, 26 s into the ramp/);
  assert.match(breakpointText({ stopped: false }, { maxRps: 200 }, 150), /Not reached.*200 journeys\/s.*150\.0/);
});
