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
  assert.equal(parseSummary(null).requests, 0);
});
