// One verdict for a load test: valid, failed, or inconclusive when the generator, CDN or host shaped the result.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadTestValidity, normalizeProfile } from '../../src/tools/k6.js';
import { breakpointText } from '../../src/reports.js';

const ok = { generator: { cpuAvg: 30, cpuMax: 50 }, droppedIterations: 0, statuses: { forbidden: 0, limited: 0 }, cache: { hit: 0, miss: 5, unknown: 5 }, thresholdsPassed: true, durationSec: 100, iterations: 1000, profile: { type: 'load' } };
const v = (o) => loadTestValidity({ ...ok, ...o });

test('a healthy generator and passing limits read as valid; a failing limit on a healthy generator reads as failed', () => {
  assert.deepEqual(v({}), { status: 'valid', reasons: [] });
  assert.equal(v({ thresholdsPassed: false }).status, 'failed');
});

test('each sign that this computer, the host or a CDN shaped the result makes it inconclusive, even when a limit failed', () => {
  assert.equal(v({ generator: { cpuAvg: 85, cpuMax: 90 }, thresholdsPassed: false }).status, 'inconclusive');
  assert.equal(v({ generator: { cpuAvg: 40, cpuMax: 97 } }).status, 'inconclusive');
  assert.match(v({ droppedIterations: 12 }).reasons[0], /12 journeys could not be started/);
  assert.equal(v({ statuses: { forbidden: 0, limited: 3 } }).status, 'inconclusive');
  assert.equal(v({ cache: { hit: 80, miss: 10, unknown: 10 } }).status, 'inconclusive');
  assert.equal(v({ generator: null }).status, 'valid', 'no generator sample is not evidence of saturation');
});

test('dropped iterations at a breakpoint that stopped the ramp are expected, not a validity failure', () => {
  const r = v({ droppedIterations: 40, breakpoint: { stopped: true }, thresholdsPassed: false });
  assert.equal(r.status, 'failed');
  assert.equal(v({ droppedIterations: 40, breakpoint: { stopped: false } }).status, 'inconclusive');
});

test('constant-rate must reach its target rate (95% by default, configurable)', () => {
  const rate = (iterations, extra = {}) => v({ iterations, profile: { type: 'constant-rate', targetRps: 10, ...extra } });
  assert.equal(rate(960).status, 'valid'); // 9.6/s of 10
  const low = rate(900); // 9.0/s
  assert.equal(low.status, 'inconclusive');
  assert.match(low.reasons[0], /9\.0 journeys\/s were completed against a target of 10\/s/);
  assert.equal(rate(900, { minRpsPct: 90 }).status, 'valid');
  assert.equal(normalizeProfile({}).minRpsPct, 95);
  assert.equal(normalizeProfile({ minRpsPct: 5 }).minRpsPct, 50);
  assert.equal(v({ iterations: 10, profile: { type: 'load' } }).status, 'valid', 'closed-model tests have no target rate');
});

test('an inconclusive result prints no capacity figure', () => {
  const text = breakpointText({ stopped: true, atSec: 26, journeysPerSec: 92, failed: ['x'] }, null, 73.4, { status: 'inconclusive', reasons: ['this computer\'s CPU was 91% on average'] });
  assert.match(text, /No capacity figure.*inconclusive.*91%/);
  assert.doesNotMatch(text, /Capacity about/);
  assert.match(breakpointText({ stopped: true, atSec: 26, journeysPerSec: 92, failed: ['x'] }, null, 73.4, { status: 'failed', reasons: [] }), /Capacity about 73\.4/);
});
