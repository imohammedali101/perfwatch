// The scheduler against the real database: one batch per slot, a record for every skip, load tests on their own.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all, get, run, now } from '../../src/db.js';
import { queueLoad, activeBatchFor } from '../../src/runner.js';
import { enqueue, scheduledJobs } from '../../src/scheduler.js';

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
