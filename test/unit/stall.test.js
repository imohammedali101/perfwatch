import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stallSeconds } from '../../src/runner.js';

const at = (secAgo, extra = {}) => ({ at: new Date(Date.parse('2026-01-01T00:10:00Z') - secAgo * 1000).toISOString(), ...extra });
const NOW = Date.parse('2026-01-01T00:10:00Z');
const S = { lighthouseTimeoutSec: 150 };

test('a Lighthouse step is stalled only after its time limit plus a margin', () => {
  assert.equal(stallSeconds(at(200), 'lighthouse', S, NOW), 0);
  assert.equal(stallSeconds(at(210), 'lighthouse', S, NOW), 0);
  assert.equal(stallSeconds(at(300), 'lighthouse', S, NOW), 90);
});

test('a load test may be silent for its planned duration plus the hard limit', () => {
  const p = (ago) => at(ago, { k6: { plannedSec: 1800 } });
  assert.equal(stallSeconds(p(1800), 'k6', S, NOW), 0);
  assert.equal(stallSeconds(p(2200), 'k6', S, NOW), 40);
});

test('discovery, pre-flight and missing progress', () => {
  assert.equal(stallSeconds(at(20 * 60), 'crawl', S, NOW), 0);
  assert.equal(stallSeconds(at(700), null, S, NOW), 100);
  assert.equal(stallSeconds(null, 'lighthouse', S, NOW), 0);
});
