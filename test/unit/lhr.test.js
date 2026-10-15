import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractMetrics, extractEnv, extractIssues, extractProfile, runFailed } from '../../src/tools/lhr.js';

const lhr = JSON.parse(fs.readFileSync(new URL('../fixtures/lhr-min.json', import.meta.url)));

test('extractMetrics reads the performance audits', () => {
  const m = extractMetrics(lhr);
  assert.equal(m.score, 87);
  assert.equal(m.lcp, 2345.6);
  assert.equal(m.tbt, 0);
  assert.equal(m.cls, 0.012);
  assert.equal(m.bytes, 1000);
  assert.equal(m.requests, 42);
  assert.equal(extractMetrics(null).score, null);
});

test('extractEnv reads versions, Chrome and machine speed', () => {
  const e = extractEnv(lhr);
  assert.equal(e.lighthouseVersion, '13.5.0');
  assert.equal(e.chromeVersion, '141.0.7390.55');
  assert.equal(e.benchmarkIndex, 2100);
  assert.equal(e.formFactor, 'mobile');
});

test('extractIssues ranks opportunities by savings and skips metric audits', () => {
  const issues = extractIssues(lhr);
  assert.deepEqual(issues.map((i) => i.id), ['render-blocking-resources', 'unused-javascript']);
});

test('runFailed detects runtime errors and missing metrics', () => {
  assert.equal(runFailed(lhr), null);
  assert.equal(runFailed(null), 'No result returned');
  assert.match(runFailed({ ...lhr, runtimeError: { code: 'NO_FCP', message: 'no paint' } }), /^NO_FCP/);
  assert.match(runFailed({ ...lhr, categories: {} }), /missing/);
});

test('extractProfile: main-thread time, costliest scripts and long tasks, largest first', () => {
  const p = extractProfile(lhr);
  assert.deepEqual(p.mainThread, [{ label: 'Script Evaluation', ms: 1221 }, { label: 'Style & Layout', ms: 80 }]);
  assert.deepEqual(p.scripts[0], { url: 'https://a.test/app.js', totalMs: 1262, scriptingMs: 1208 });
  assert.deepEqual(p.longTasks, [{ url: 'https://a.test/app.js', ms: 1205 }]);
  assert.deepEqual(extractProfile(null), { mainThread: [], scripts: [], longTasks: [] });
});
