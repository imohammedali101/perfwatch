import { all, get, run, now, parse, log, getSettings } from './db.js';
import { queuePlan } from './runner.js';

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

function enqueue(plan, slotId, trigger) {
  if (get('SELECT 1 FROM batches WHERE slot_id = ?', slotId)) return;
  const busy = get("SELECT id FROM batches WHERE plan_id = ? AND status IN ('queued', 'running') LIMIT 1", plan.id);
  if (busy) {
    // Record the skip so reports can show planned versus completed batches honestly.
    run(`INSERT OR IGNORE INTO batches(plan_id, name, kind, trigger, slot_id, status, config, error, created_at, finished_at)
      VALUES (?, ?, 'audit', ?, ?, 'skipped', '{}', ?, ?, ?)`, plan.id, plan.name, trigger, slotId, `Skipped: batch #${busy.id} for this plan was still queued or running`, now(), now());
    log(busy.id, 'warn', `Scheduled slot ${slotId} skipped because this plan was still busy`);
    return;
  }
  const id = queuePlan(plan.id, trigger, slotId);
  if (id) log(id, 'info', `Queued by schedule (${slotId})`);
}

let lastTick = Date.now();

function tick() {
  const nowMs = Date.now();
  const from = Math.floor(lastTick / 60000) + 1;
  const to = Math.floor(nowMs / 60000);
  lastTick = nowMs;
  if (getSettings().paused) return;
  const plans = all('SELECT * FROM plans WHERE enabled = 1');
  // Look back at most 10 minutes, so a sleeping laptop does not trigger a burst of runs.
  for (let m = Math.max(from, to - 9); m <= to; m++) {
    for (const plan of plans) {
      const sched = parse(plan.schedule);
      if (!sched?.enabled) continue;
      const slot = slotFor(plan.id, sched, m * 60000);
      if (slot) enqueue(plan, slot, 'schedule');
    }
  }
}

/** Plans set to "catch up" get one run for the most recent missed slot in the last 24 hours. */
function catchUp() {
  if (getSettings().paused) return;
  for (const plan of all('SELECT * FROM plans WHERE enabled = 1')) {
    const sched = parse(plan.schedule);
    if (!sched?.enabled || sched.missed !== 'catch-up') continue;
    const nowMin = Math.floor(Date.now() / 60000);
    for (let m = nowMin; m > nowMin - 1440; m--) {
      const slot = slotFor(plan.id, sched, m * 60000);
      if (!slot) continue;
      if (!get('SELECT 1 FROM batches WHERE slot_id = ?', slot)) {
        log(null, 'info', `Catching up missed slot ${slot} for plan "${plan.name}"`);
        enqueue(plan, slot, 'catch-up');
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
