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

test('fast nextRun matches the minute-by-minute scan (randomised, many time zones)', async () => {
  const { nextRunScan } = await import('../../src/scheduler.js');
  const zones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'Australia/Eucla', 'Pacific/Chatham', 'America/St_Johns', 'Pacific/Kiritimati'];
  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pad = (x) => String(x).padStart(2, '0');
  for (let i = 0; i < 120; i++) {
    const s = rnd(2)
      ? sched({ mode: 'times', times: [`${pad(rnd(24))}:${pad(rnd(60))}`, `${pad(rnd(24))}:${pad(rnd(60))}`].sort(), days: rnd(3) ? [] : [rnd(7)], timezone: zones[rnd(zones.length)] })
      : sched({ mode: 'interval', intervalMin: [15, 30, 60, 120, 180, 240, 360, 720, 1440][rnd(9)], days: rnd(3) ? [] : [rnd(7)], timezone: zones[rnd(zones.length)] });
    // Start times around the 2026 DST changes and at random points in the year.
    const from = [Date.parse('2026-03-08T06:59:00Z'), Date.parse('2026-11-01T05:31:00Z'), Date.parse('2026-10-03T15:10:00Z'), Date.parse('2026-01-01T00:00:00Z') + rnd(365) * 86400e3 + rnd(1440) * 60e3][rnd(4)];
    assert.equal(nextRun(i, s, from), nextRunScan(i, s, from), JSON.stringify({ s, from: new Date(from).toISOString() }));
  }
});

test('nextRun is memoised within a minute', () => {
  const s = sched({ times: ['09:00'], days: [3] });
  const t = Date.parse('2026-01-05T10:00:10Z');
  const a = nextRun(1, s, t);
  assert.equal(nextRun(1, s, t + 20000), a);
  assert.equal(nextRun(1, { ...s, times: ['10:30'] }, t + 20000) === a, false); // a changed schedule is not served from the memo
});

test('a load test slot key carries a prefix, so it can never collide with a plan slot, and nextRun accepts it', () => {
  const s = sched({ times: ['09:00'] });
  const t = Date.parse('2026-01-10T09:00:00Z');
  assert.equal(slotFor('k6:1', s, t), 'k6:1@2026-01-10T09:00');
  assert.notEqual(slotFor('k6:1', s, t), slotFor(1, s, t));
  assert.equal(nextRun('k6:1', s, t), nextRun(1, s, t));
});
