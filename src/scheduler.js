import { all, get, run, now, parse, log, getSettings } from './db.js';
import { queuePlan, queueLoad, activeBatchFor } from './runner.js';

const fmtCache = new Map();
function partsIn(ts, timeZone) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    fmtCache.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, hh: p.hour, mm: p.minute, dow, minuteOfDay: Number(p.hour) * 60 + Number(p.minute) };
}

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

let lastTick = Date.now();

function tick() {
  const nowMs = Date.now();
  const from = Math.floor(lastTick / 60000) + 1;
  const to = Math.floor(nowMs / 60000);
  lastTick = nowMs;
  if (getSettings().paused) return;
  const jobs = scheduledJobs();
  // Look back at most 10 minutes, so a sleeping laptop does not trigger a burst of runs.
  for (let m = Math.max(from, to - 9); m <= to; m++) {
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
  lastTick = Date.now();
  catchUp();
  setInterval(tick, 15000);
}
