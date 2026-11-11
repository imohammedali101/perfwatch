import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { theilSenPerHour, judgeMemory, judgeDashboard } from '../../scripts/soak-judge.js';

// A real 6-hour run (5,212 batches): memory stepped up 6.9 MB at minute 197 and was flat before and after.
const [head, ...lines] = fs.readFileSync(new URL('../fixtures/soak-6h.csv', import.meta.url), 'utf8').trim().split('\n');
const cols = head.split(',');
const real = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], Number(v)])));

test('the real run, with its one-off step, passes and the step is reported as a note', () => {
  const r = judgeMemory(real);
  assert.deepEqual(r.fails, []);
  assert.match(r.notes[0], /stepped up 6\.\d MB at minute 197, then stayed level/);
});

test('the same run with a steady 1.5%/h leak added is caught', () => {
  const leaky = real.map((r) => ({ ...r, rss_mb: r.rss_mb + (r.minute / 60) * 3 })); // 3 MB/h on ~85 MB: 9 MB over the judged half
  assert.match(judgeMemory(leaky).fails.join(), /RSS\) keeps climbing: 3\.\d+%\/h \(3\.00 MB\/h, 9\.0 MB in total\)/);
});

test('a leak is caught even when it only starts late in the run', () => {
  const late = real.map((r) => ({ ...r, rss_mb: r.rss_mb + Math.max(0, r.minute - 180) / 60 * 2 })); // starts at 3 h, 2 MB/h
  assert.ok(judgeMemory(late).fails.length > 0);
});

test('a staircase that keeps stepping up (a slow leak in chunks) is caught', () => {
  const stairs = real.map((r) => ({ ...r, rss_mb: 80 + Math.floor(r.minute / 20) * 1 })); // +1 MB every 20 min = 3 MB/h
  assert.ok(judgeMemory(stairs).fails.length > 0);
});

test('retained memory after garbage collection is the authoritative leak signal', () => {
  const flatRss = real.map((r) => ({ ...r, rss_mb: 85, retained_mb: 12 + (r.minute / 60) * 0.5 })); // RSS flat, retained +0.5 MB/h on 12 MB
  assert.match(judgeMemory(flatRss).fails.join(), /retained memory after garbage collection/);
  assert.deepEqual(judgeMemory(real.map((r) => ({ ...r, retained_mb: 12 }))).fails, []);
});

test('Theil–Sen follows a trend', () => {
  const rows = (f) => Array.from({ length: 120 }, (_, i) => ({ minute: i, v: f(i) }));
  assert.equal(Math.round(theilSenPerHour(rows((i) => 80 + i / 6), 'v').abs), 10); // 10 per hour
});

test('a step in the middle of the window is not growth, but a leak after the step is', () => {
  const series = (f) => Array.from({ length: 360 }, (_, i) => ({ minute: i, rss_mb: f(i) }));
  assert.deepEqual(judgeMemory(series((i) => (i < 270 ? 80 : 90))).fails, []); // 270 = middle of the second half
  assert.deepEqual(judgeMemory(series((i) => (i < 180 ? 80 : 90) + (i % 7) * 0.1)).fails, []);
  assert.ok(judgeMemory(series((i) => (i < 270 ? 80 : 90 + (i - 270) / 10))).fails.length > 0); // +6 MB/h after the step
});

// The real 1-hour endurance run from the campaign (real Chrome): retained memory drifted +0.38 MB/h on a 16 MB base.
// A heap-snapshot comparison of 30 minutes of real audits showed the heap shrinking, so this is not a leak.
const [eh, ...el] = fs.readFileSync(new URL('../fixtures/endurance-1h.csv', import.meta.url), 'utf8').trim().split('\n');
const ecols = eh.split(',');
const endurance = el.map((l) => Object.fromEntries(l.split(',').map((v, i) => [ecols[i], Number(v)])));

test('a sub-megabyte drift in a one-hour real run is noted, not failed', () => {
  const r = judgeMemory(endurance);
  assert.deepEqual(r.fails, []);
  assert.match(r.notes.join(' '), /below the 1 MB noise floor/);
});

test('the same real run with a genuine leak added is still caught', () => {
  const leaky = endurance.map((r) => ({ ...r, retained_mb: r.retained_mb + (r.minute / 60) * 4 })); // +4 MB/h
  assert.match(judgeMemory(leaky).fails.join(), /retained memory after garbage collection keeps climbing/);
  // A slow leak is caught once the run is long enough for it to add up: 0.4 MB/h over 12 hours.
  const slow = Array.from({ length: 720 }, (_, i) => ({ minute: i, rss_mb: 80, retained_mb: 16 + (i / 60) * 0.4 }));
  assert.match(judgeMemory(slow).fails.join(), /retained memory/);
});

const csv = (name) => { const [h, ...l] = fs.readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8').trim().split(String.fromCharCode(10)); const c = h.split(','); return l.map((x) => Object.fromEntries(x.split(',').map((v, i) => [c[i], Number(v)]))); };

test('the real 2-hour run on a busy laptop: process memory moved 1.1 MB while retained memory was flat, which is not growth', () => {
  assert.deepEqual(judgeMemory(csv('endurance-2h.csv')).fails, []);
});

test('process memory needs a larger rise than retained memory before it counts (the operating system moves it by several MB)', () => {
  const series = (slope, key) => Array.from({ length: 240 }, (_, i) => ({ minute: i, rss_mb: 80, retained_mb: 16, heap_mb: 12, [key]: (key === 'rss_mb' ? 80 : 16) + (i / 60) * slope }));
  assert.deepEqual(judgeMemory(series(1.2, 'rss_mb')).fails, []); // 2.4 MB over the judged 2 hours
  assert.ok(judgeMemory(series(3, 'rss_mb')).fails.length > 0); // 6 MB
  assert.ok(judgeMemory(series(0.6, 'retained_mb')).fails.length > 0); // 1.2 MB of retained memory counts
});

test('the real hour with the dashboard open: its size swings from 170 to 3,000 nodes with no growth, so it passes', () => {
  const rows = csv('soak-dashboard-1h.csv');
  assert.ok(Math.min(...rows.map((r) => r.dash_nodes)) < 600 && Math.max(...rows.map((r) => r.dash_nodes)) > 2500, 'the recording really swings');
  assert.deepEqual(judgeDashboard(rows).fails, []);
});

test('a dashboard that really leaks (growing ceiling, listeners or heap) is caught', () => {
  const rows = csv('soak-dashboard-1h.csv');
  const grow = (f) => rows.map((r, i) => f({ ...r }, i / rows.length));
  assert.match(judgeDashboard(grow((r, x) => ({ ...r, dash_nodes: r.dash_nodes + x * 4000 }))).fails.join(), /DOM keeps growing/);
  assert.match(judgeDashboard(grow((r, x) => ({ ...r, dash_listeners: r.dash_listeners + Math.round(x * 40) }))).fails.join(), /event listeners/);
  assert.match(judgeDashboard(grow((r, x) => ({ ...r, dash_heap_mb: r.dash_heap_mb + x * 20 }))).fails.join(), /JS heap keeps growing/);
  assert.match(judgeDashboard(rows.map((r, i) => (i === rows.length - 1 ? { ...r, dash_errors: 2 } : r))).fails.join(), /2 console error/);
});

// The real verification hour: process memory read 93 MB, then 114 MB for one sample, then 95 MB again (retained memory flat at 18 MB).
// That is a short-lived allocation, not a step up, and the note must not say the memory stepped up and stayed there.
test('a one-sample spike that returns to its level is reported as a spike, not as a step up', () => {
  const r = judgeMemory(csv('soak-spike-1h.csv'));
  assert.deepEqual(r.fails, []);
  assert.match(r.notes.join(' '), /process memory spiked 2\d\.\d MB at minute 50 and returned to its earlier level/);
  assert.doesNotMatch(r.notes.join(' '), /stepped up/);
});

test('a step that stays is still reported as a step, and the real 6-hour run keeps its wording', () => {
  const series = Array.from({ length: 240 }, (_, i) => ({ minute: i, rss_mb: i < 150 ? 80 : 90 }));
  assert.match(judgeMemory(series).notes.join(' '), /stepped up 10\.0 MB at minute 150, then stayed level/);
  assert.match(judgeMemory(real).notes[0], /stepped up 6\.\d MB at minute 197, then stayed level/);
});
