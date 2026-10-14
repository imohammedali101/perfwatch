import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotFor, nextRun } from '../../src/scheduler.js';

const sched = (o) => ({ enabled: true, mode: 'times', intervalMin: 60, times: [], days: [], timezone: 'UTC', missed: 'skip', ...o });

/** Every minute in [fromIso, fromIso + hours): returns { hits, ids } for a plan. */
function scan(s, fromIso, hours = 24) {
  const start = Date.parse(fromIso);
  const hits = [];
  for (let t = start; t < start + hours * 3600e3; t += 60000) { const id = slotFor(7, s, t); if (id) hits.push(id); }
  return { hits: hits.length, ids: new Set(hits) };
}

test('times mode fires once per listed time per day, with a wall-clock slot id', () => {
  const s = sched({ times: ['09:00', '17:30'] });
  const r = scan(s, '2026-01-10T00:00:00Z');
  assert.equal(r.hits, 2);
  assert.deepEqual([...r.ids], ['7@2026-01-10T09:00', '7@2026-01-10T17:30']);
});

test('DST spring forward (New York): a time inside the missing hour is skipped that day', () => {
  const s = sched({ times: ['02:30'], timezone: 'America/New_York' });
  assert.equal(scan(s, '2026-03-08T05:00:00Z').hits, 0); // 2026-03-08 local day
  assert.equal(scan(s, '2026-03-09T04:00:00Z').hits, 1);
  assert.equal(nextRun(1, s, Date.parse('2026-03-08T05:00:00Z')), '2026-03-09T06:30:00.000Z');
});

test('DST fall back (New York): the repeated hour maps to one slot id, so it runs once', () => {
  const s = sched({ times: ['01:30'], timezone: 'America/New_York' });
  const r = scan(s, '2026-11-01T04:00:00Z');
  assert.equal(r.hits, 2); // 01:30 EDT and 01:30 EST
  assert.equal(r.ids.size, 1); // same id → slot_id UNIQUE keeps one batch
  assert.equal(slotFor(1, s, Date.parse('2026-11-01T05:30:00Z')), slotFor(1, s, Date.parse('2026-11-01T06:30:00Z')));
});

test('DST in London and Lord Howe (30-minute shift)', () => {
  assert.equal(scan(sched({ times: ['01:30'], timezone: 'Europe/London' }), '2026-03-29T00:00:00Z').hits, 0);
  // Lord Howe jumps 02:00 → 02:30 on 2026-10-04; 02:15 does not exist that day.
  const lh = sched({ times: ['02:15'], timezone: 'Australia/Lord_Howe' });
  assert.equal(scan(lh, '2026-10-03T13:30:00Z').hits, 0);
  assert.equal(scan(lh, '2026-10-04T13:00:00Z').hits, 1);
});

test('interval mode: 96 slots on a normal day, 92 on spring-forward, 96 distinct on fall-back', () => {
  const s = sched({ mode: 'interval', intervalMin: 15, timezone: 'America/New_York' });
  assert.equal(scan(s, '2026-01-10T05:00:00Z').ids.size, 96);
  assert.equal(scan(s, '2026-03-08T05:00:00Z', 23).ids.size, 92);
  const fall = scan(s, '2026-11-01T04:00:00Z', 25);
  assert.equal(fall.hits, 100);
  assert.equal(fall.ids.size, 96);
});

test('weekday filter and disabled schedules', () => {
  const s = sched({ times: ['08:00'], days: [1] }); // Mondays
  assert.equal(nextRun(1, s, Date.parse('2026-01-03T10:00:00Z')), '2026-01-05T08:00:00.000Z'); // Sat → Mon
  assert.equal(scan(s, '2026-01-04T00:00:00Z').hits, 0); // Sunday
  assert.equal(nextRun(1, { ...s, enabled: false }), null);
  assert.equal(nextRun(1, null), null);
});

test('slot ids differ per plan', () => {
  const s = sched({ times: ['09:00'] });
  const t = Date.parse('2026-01-10T09:00:00Z');
  assert.notEqual(slotFor(1, s, t), slotFor(2, s, t));
});
