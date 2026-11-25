// The scheduler against the real database: one batch per slot, a record for every skip, load tests on their own.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all, get, run, now } from '../../src/db.js';
import { queueLoad, activeBatchFor } from '../../src/runner.js';
import { enqueue, scheduledJobs, recordMissed, recordMissedSinceHeartbeat, beat, tick, clock } from '../../src/scheduler.js';
import { getMeta, saveSettings } from '../../src/db.js';
import { normalizePlan } from '../../src/plans.js';

const sched = { enabled: true, mode: 'interval', intervalMin: 15, times: [], days: [], timezone: 'UTC', missed: 'skip' };
const profile = { type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] };
const insertProfile = (name, schedule) => Number(run('INSERT INTO k6_profiles(name, config, schedule, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', name, JSON.stringify(profile), schedule ? JSON.stringify(schedule) : null, now(), now()).lastInsertRowid);

test('a scheduled load test is listed as a job with a prefixed slot key; manual-only ones are not', () => {
  const a = insertProfile('Scheduled', sched), b = insertProfile('Manual', null), c = insertProfile('Off', { ...sched, enabled: false });
  const jobs = scheduledJobs().filter((j) => j.kind === 'load');
  assert.deepEqual(jobs.map((j) => [j.profileId, j.slotKey, j.name]), [[a, `k6:${a}`, 'Scheduled']]);
  assert.ok(!jobs.some((j) => [b, c].includes(j.profileId)));
});

test('a load test is queued once per slot; the same slot again is ignored, and a slot while it runs is recorded as skipped', () => {
  const id = insertProfile('Nightly', sched);
  const job = { kind: 'load', profileId: id, name: 'Nightly' };
  enqueue(job, `k6:${id}@2026-01-01T09:00`, 'schedule');
  enqueue(job, `k6:${id}@2026-01-01T09:00`, 'schedule');
  const queued = all("SELECT * FROM batches WHERE profile_id = ? AND status = 'queued'", id);
  assert.equal(queued.length, 1);
  assert.deepEqual([queued[0].kind, queued[0].plan_id, queued[0].trigger], ['load', null, 'schedule']);
  assert.equal(activeBatchFor({ profileId: id }).id, queued[0].id);
  assert.equal(queueLoad(id, 'schedule', `k6:${id}@2026-01-01T09:00`), null, 'the slot id is the duplicate guard');
  run("UPDATE batches SET status = 'running' WHERE id = ?", queued[0].id);
  enqueue(job, `k6:${id}@2026-01-01T09:15`, 'schedule');
  const skipped = get('SELECT * FROM batches WHERE slot_id = ?', `k6:${id}@2026-01-01T09:15`);
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual([skipped.kind, skipped.profile_id], ['load', id]);
  assert.match(skipped.error, /still queued or running/);
});

test('an audit batch that carries the same load test does not make the load test busy', () => {
  const id = insertProfile('Shared', null);
  run("INSERT INTO batches(plan_id, profile_id, name, kind, trigger, status, config, created_at) VALUES (1, ?, 'p', 'audit', 'manual', 'queued', '{}', ?)", id, now());
  assert.equal(activeBatchFor({ profileId: id }), undefined);
  assert.ok(activeBatchFor({ planId: 1 }));
});

// ---- slots that were missed (paused, asleep, not running) are recorded, so coverage is honest ----
const UTC15 = { enabled: true, mode: 'interval', intervalMin: 15, times: [], days: [], timezone: 'UTC', missed: 'skip' };
const insertPlan = (name, schedule, config = '{}') => Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)', name, config, JSON.stringify(schedule), now(), now()).lastInsertRowid);
const slotRows = (planId) => all('SELECT * FROM batches WHERE plan_id = ? AND slot_id IS NOT NULL ORDER BY slot_id', planId);
const at = (iso) => Date.parse(iso);

test('missed slots are recorded once each, in the period they belong to, with the reason', () => {
  const id = insertPlan('Gap plan', UTC15);
  recordMissed(at('2026-01-01T00:00:00Z'), at('2026-01-01T02:00:00Z'), 'PerfWatch was not running');
  const rows = slotRows(id);
  assert.equal(rows.length, 8); // 00:15 to 02:00 inclusive
  assert.ok(rows.every((r) => r.status === 'skipped' && r.trigger === 'schedule' && r.kind === 'audit' && r.error === 'Not run: PerfWatch was not running'));
  assert.deepEqual([rows[0].created_at, rows.at(-1).created_at], ['2026-01-01T00:15:00.000Z', '2026-01-01T02:00:00.000Z']);
  recordMissed(at('2026-01-01T00:00:00Z'), at('2026-01-01T02:00:00Z'), 'PerfWatch was not running');
  assert.equal(slotRows(id).length, 8, 'recording the same gap again adds nothing');
});

test('a long gap is capped at the most recent slots, and a slot that already has a batch (a catch-up run) is left alone', () => {
  const id = insertPlan('Capped plan', UTC15);
  const result = recordMissed(at('2026-01-01T00:00:00Z'), at('2026-01-01T02:00:00Z'), 'PerfWatch was not running', { cap: 3 });
  assert.deepEqual(slotRows(id).map((r) => r.slot_id.split('@')[1]), ['2026-01-01T01:30', '2026-01-01T01:45', '2026-01-01T02:00']);
  assert.ok(result.dropped >= 5);
  const withCatchUp = insertPlan('Catch-up plan', UTC15);
  run("INSERT INTO batches(plan_id, name, kind, trigger, slot_id, status, config, created_at) VALUES (?, 'c', 'audit', 'catch-up', ?, 'queued', '{}', ?)", withCatchUp, `${withCatchUp}@2026-01-01T00:15`, now());
  recordMissed(at('2026-01-01T00:00:00Z'), at('2026-01-01T01:00:00Z'), 'PerfWatch was not running');
  const rows = slotRows(withCatchUp);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].status, 'queued', 'the catch-up batch keeps its slot');
});

test('a repeated hour at a daylight-saving change is one slot, and a schedule that is off records nothing', () => {
  const ny = insertPlan('New York 01:30', { ...UTC15, mode: 'times', times: ['01:30'], timezone: 'America/New_York' });
  const off = insertPlan('Switched off', { ...UTC15, enabled: false });
  recordMissed(at('2026-11-01T04:00:00Z'), at('2026-11-02T00:00:00Z'), 'PerfWatch was not running'); // 01:30 happens twice that night
  assert.equal(slotRows(ny).length, 1);
  assert.equal(slotRows(off).length, 0);
});

test('at start-up the gap since the last heartbeat is recorded; a restart within two minutes, or no heartbeat, is not a gap', () => {
  const id = insertPlan('Heartbeat plan', UTC15);
  const setBeat = (iso) => run("INSERT INTO meta(key, value) VALUES ('scheduler_heartbeat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(at(iso)));
  const now0 = at('2026-02-01T12:00:00Z');
  setBeat('2026-02-01T11:59:00Z');
  recordMissedSinceHeartbeat(now0);
  assert.equal(slotRows(id).length, 0, 'one minute is not a gap');
  setBeat('2026-02-01T09:00:00Z');
  recordMissedSinceHeartbeat(now0);
  const rows = slotRows(id);
  assert.equal(rows.length, 12); // 09:15 to 12:00
  assert.ok(rows.every((r) => r.error === 'Not run: PerfWatch was not running'));
});

test('the heartbeat is written at most once a minute', () => {
  beat(at('2026-03-01T00:00:00Z'));
  assert.equal(getMeta('scheduler_heartbeat'), String(at('2026-03-01T00:00:00Z')));
  beat(at('2026-03-01T00:00:10Z'));
  assert.equal(getMeta('scheduler_heartbeat'), String(at('2026-03-01T00:00:00Z')));
  beat(at('2026-03-01T00:01:05Z'));
  assert.equal(getMeta('scheduler_heartbeat'), String(at('2026-03-01T00:01:05Z')));
});

test('while scheduling is paused its slots are recorded as paused; after a long sleep the old ones are recorded and only the last 10 minutes run', () => {
  const cfg = JSON.stringify(normalizePlan({ urls: ['https://t.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1 }, { regions: [] }).config);
  const paused = insertPlan('Paused plan', UTC15, cfg);
  saveSettings({ paused: true });
  clock.last = at('2026-04-01T00:10:00Z');
  tick(at('2026-04-01T00:20:00Z')); // the 00:15 slot passes while paused
  saveSettings({ paused: false });
  assert.deepEqual(slotRows(paused).map((r) => [r.slot_id.split('@')[1], r.status, r.error]), [['2026-04-01T00:15', 'skipped', 'Not run: Scheduling was paused']]);

  const slept = insertPlan('Slept plan', UTC15, cfg);
  clock.last = at('2026-05-01T00:00:00Z');
  tick(at('2026-05-01T02:00:30Z')); // two hours asleep
  const rows = slotRows(slept);
  assert.equal(rows.filter((r) => r.error === 'Not run: The computer was asleep or PerfWatch was busy').length, 7); // 00:15 to 01:45
  const ran = rows.filter((r) => r.status === 'queued');
  assert.deepEqual(ran.map((r) => r.slot_id.split('@')[1]), ['2026-05-01T02:00'], 'the slot inside the last 10 minutes still runs');
  for (const r of ran) run("UPDATE batches SET status = 'cancelled' WHERE id = ?", r.id);
});
