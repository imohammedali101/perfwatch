import { all, get, run, tx, now, parse, log, getSettings, getMeta } from './db.js';
import { queuePlan, queueLoad, activeBatchFor } from './runner.js';
import { partsIn } from './util.js';

/** Returns a slot ID if this plan should run in the minute starting at `ts`, else null. */
export function slotFor(planId, sched, ts) {
  const p = partsIn(ts, sched.timezone);
  if (sched.days?.length && !sched.days.includes(p.dow)) return null;
  const hit = sched.mode === 'times'
    ? sched.times.includes(`${p.hh}:${p.mm}`)
    : p.minuteOfDay % sched.intervalMin === 0;
  // Wall-clock slot ID: a repeated hour at a DST change maps to the same ID, so it never runs twice.
  return hit ? `${planId}@${p.date}T${p.hh}:${p.mm}` : null;
}

/** Reference implementation: checks every minute of the next 8 days. Used as a fallback and in tests. */
export function nextRunScan(planId, sched, from = Date.now()) {
  if (!sched?.enabled) return null;
  let t = Math.floor(from / 60000) * 60000 + 60000;
  for (let i = 0; i < 8 * 1440; i++, t += 60000) if (slotFor(planId, sched, t)) return new Date(t).toISOString();
  return null;
}

// Every UTC offset in use is a whole number of quarter hours, so a slot at local minute MM
// falls on a UTC minute with the same remainder modulo 15. Checking only those minutes is
// about 15 times cheaper than checking every minute, with the same answer.
function nextRunFast(planId, sched, from) {
  const residues = new Set(sched.mode === 'times' ? sched.times.map((t) => Number(t.slice(3)) % 15) : [0]);
  let t = Math.floor(from / 60000) * 60000 + 60000;
  for (let i = 0; i < 8 * 1440; i++, t += 60000) {
    if (!residues.has((t / 60000) % 15)) continue;
    if (slotFor(planId, sched, t)) return new Date(t).toISOString();
  }
  return undefined; // not found: let the full scan decide
}

// The answer only changes once a minute, but the dashboard asks every few seconds.
const memo = { minute: -1, map: new Map() };
export function nextRun(planId, sched, from = Date.now()) {
  if (!sched?.enabled) return null;
  const minute = Math.floor(from / 60000);
  if (memo.minute !== minute) { memo.minute = minute; memo.map.clear(); }
  const key = `${planId}|${JSON.stringify(sched)}`;
  if (!memo.map.has(key)) {
    const fast = nextRunFast(planId, sched, from);
    memo.map.set(key, fast !== undefined ? fast : nextRunScan(planId, sched, from));
  }
  return memo.map.get(key);
}

/**
 * Everything that runs on a schedule: enabled plans, and load tests with a schedule of their own.
 * A load test's slot key is prefixed ("k6:5"), so its slot ids can never collide with a plan's.
 */
export function scheduledJobs() {
  const jobs = [];
  for (const p of all('SELECT id, name, schedule FROM plans WHERE enabled = 1')) jobs.push({ kind: 'audit', planId: p.id, profileId: null, name: p.name, slotKey: p.id, sched: parse(p.schedule) });
  for (const p of all('SELECT id, name, schedule FROM k6_profiles WHERE schedule IS NOT NULL')) jobs.push({ kind: 'load', planId: null, profileId: p.id, name: p.name, slotKey: `k6:${p.id}`, sched: parse(p.schedule) });
  return jobs.filter((j) => j.sched?.enabled);
}

/** Queues one slot of a job, or records it as skipped when the job's previous batch is still queued or running. */
export function enqueue(job, slotId, trigger) {
  if (get('SELECT 1 FROM batches WHERE slot_id = ?', slotId)) return;
  const busy = activeBatchFor(job);
  if (busy) {
    // Record the skip so reports can show planned versus completed batches honestly.
    run(`INSERT OR IGNORE INTO batches(plan_id, profile_id, name, kind, trigger, slot_id, status, config, error, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, 'skipped', '{}', ?, ?, ?)`, job.planId ?? null, job.profileId ?? null, job.name, job.kind, trigger, slotId,
    `Skipped: batch #${busy.id} for this ${job.kind === 'load' ? 'load test' : 'plan'} was still queued or running`, now(), now());
    log(busy.id, 'warn', `Scheduled slot ${slotId} skipped because this ${job.kind === 'load' ? 'load test' : 'plan'} was still busy`);
    return;
  }
  const id = job.kind === 'load' ? queueLoad(job.profileId, trigger, slotId) : queuePlan(job.planId, trigger, slotId);
  if (id) log(id, 'info', `Queued by schedule (${slotId})`);
}

/** Stores the slots between two moments that nothing ran, as skipped batches with the reason, so coverage is honest. */
const MISSED_DAYS = 7; // the most that is looked back over, to bound the work after a very long gap
export function recordMissed(fromMs, toMs, reason, { cap = 500 } = {}) {
  let recorded = 0, dropped = 0;
  if (toMs <= fromMs) return { recorded, dropped };
  const startMin = Math.floor(Math.max(fromMs, toMs - MISSED_DAYS * 86400e3) / 60000) + 1, endMin = Math.floor(toMs / 60000);
  for (const job of scheduledJobs()) {
    const slots = new Map(); // wall-clock slot id -> when it fell; a repeated hour at a daylight-saving change is one slot
    for (let m = startMin; m <= endMin; m++) { const slot = slotFor(job.slotKey, job.sched, m * 60000); if (slot && !slots.has(slot)) slots.set(slot, m * 60000); }
    const list = [...slots];
    dropped += Math.max(0, list.length - cap);
    tx(() => {
      for (const [slot, ms] of list.slice(-cap)) { // the most recent ones if there are more than the cap
        if (get('SELECT 1 FROM batches WHERE slot_id = ?', slot)) continue; // e.g. the catch-up run
        const at = new Date(ms).toISOString();
        run(`INSERT OR IGNORE INTO batches(plan_id, profile_id, name, kind, trigger, slot_id, status, config, error, created_at, finished_at)
          VALUES (?, ?, ?, ?, 'schedule', ?, 'skipped', '{}', ?, ?, ?)`, job.planId ?? null, job.profileId ?? null, job.name, job.kind, slot, `Not run: ${reason}`, at, at);
        recorded++;
      }
    });
  }
  if (recorded || dropped) log(null, 'info', `Recorded ${recorded} scheduled run${recorded === 1 ? '' : 's'} that did not happen (${reason})${dropped ? `; ${dropped} older ones were not recorded` : ''}`);
  return { recorded, dropped };
}

// The last moment PerfWatch was seen running, written at most once a minute: after a stop, a crash or a power cut it tells
// the next start how long nothing was scheduled.
let lastBeat = 0;
export function beat(nowMs) {
  if (nowMs - lastBeat < 60000) return;
  lastBeat = nowMs;
  run("INSERT INTO meta(key, value) VALUES ('scheduler_heartbeat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(nowMs));
}
export function recordMissedSinceHeartbeat(nowMs) {
  const last = Number(getMeta('scheduler_heartbeat'));
  if (!Number.isFinite(last) || last <= 0 || nowMs - last < 120000) return null; // a restart within two minutes is not a gap
  return recordMissed(last, nowMs, 'PerfWatch was not running');
}

export const clock = { last: Date.now() }; // when the last tick ran
export function tick(nowMs = Date.now()) {
  const prev = clock.last;
  const from = Math.floor(prev / 60000) + 1;
  const to = Math.floor(nowMs / 60000);
  clock.last = nowMs;
  beat(nowMs);
  if (getSettings().paused) { recordMissed(prev, nowMs, 'Scheduling was paused'); return; }
  const jobs = scheduledJobs();
  // Look back at most 10 minutes, so a sleeping laptop does not trigger a burst of runs; older slots are recorded, not run.
  const first = Math.max(from, to - 9);
  if (first > from) recordMissed(prev, (first - 1) * 60000, 'The computer was asleep or PerfWatch was busy');
  for (let m = first; m <= to; m++) {
    for (const job of jobs) {
      const slot = slotFor(job.slotKey, job.sched, m * 60000);
      if (slot) enqueue(job, slot, 'schedule');
    }
  }
}

/** Plans and load tests set to "catch up" get one run for the most recent missed slot in the last 24 hours. */
function catchUp() {
  if (getSettings().paused) return;
  for (const job of scheduledJobs()) {
    if (job.sched.missed !== 'catch-up') continue;
    const nowMin = Math.floor(Date.now() / 60000);
    for (let m = nowMin; m > nowMin - 1440; m--) {
      const slot = slotFor(job.slotKey, job.sched, m * 60000);
      if (!slot) continue;
      if (!get('SELECT 1 FROM batches WHERE slot_id = ?', slot)) {
        log(null, 'info', `Catching up missed slot ${slot} for "${job.name}"`);
        enqueue(job, slot, 'catch-up');
      }
      break;
    }
  }
}

export function startScheduler() {
  clock.last = Date.now();
  catchUp();                                   // first, so its slot is not recorded as missed
  recordMissedSinceHeartbeat(clock.last);
  beat(clock.last);
  setInterval(tick, 15000);
}
