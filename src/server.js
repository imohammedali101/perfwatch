import './instance-lock.js'; // must stay first: refuses to start before the database is touched
import http from 'node:http';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { all, get, run, tx, now, parse, log, getSettings, saveSettings, usage, errorStats, sqlStats, DATA_DIR, DIRS, DB_PATH, DEFAULT_SETTINGS, LOCAL_KEYS, LOCAL_CONFIG_PATH } from './db.js';
import { DEVICES, NETWORKS, METRICS, FIELD_METRICS, K6_TYPES, CORE_METRICS, PROBLEM_STEPS } from './presets.js';
import { normalizePlan, normalizeSchedule, describeSchedule, scheduleFit, capacityWarnings, busyMinutesPerDay, INTERVALS, validTimezone } from './plans.js';
import { normalizeProfile, buildPlan } from './tools/k6.js';
import { queuePlan, queueLoad, activeBatchFor, cancelBatch, runnerState, stallSeconds, recoverOnStartup, startRunner, LH_VERSION } from './runner.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { startScheduler, scheduledJobs, nextRun } from './scheduler.js';
import { reportRuns, assertReportSize } from './reports.js';
import { reportTask } from './report-task.js';
import { pipeline } from 'node:stream';
import { startMaintenance, backupNow, storageInfo, importBundle } from './maintenance.js';
import { safeRmSync } from './util.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const EXTRA_HOSTNAMES = (process.env.PERFWATCH_ALLOWED_HOSTNAMES || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

// ---------- process lifecycle (the single-instance lock is in instance-lock.js) ----------
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log(null, 'info', 'Shutting down'); process.exit(0); });
// Last line of defence for a long-running service: log unexpected errors and keep running.
process.on('uncaughtException', (e) => log(null, 'error', `Unexpected error, PerfWatch kept running: ${e?.stack || e}`));
process.on('unhandledRejection', (e) => log(null, 'error', `Unexpected async error, PerfWatch kept running: ${e?.stack || e}`));

// ---------- access token ----------
const TOKEN_FILE = path.join(DATA_DIR, 'access-token');
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const SESSION_COOKIE = `pw_token=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
const tokenOk = (t) => { if (!t) return false; const a = Buffer.from(String(t)), b = Buffer.from(TOKEN); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const cookieToken = (req) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === 'pw_token')?.[1];

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg, details) { super(msg); this.status = status; this.details = details; } }
const bad = (msg, details) => new HttpError(400, msg, details);
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  sendRaw(res, status, type.startsWith('application/json') ? JSON.stringify(body) : body, type, extra);
}
/** A body that is already text (a downloaded JSON report): sent as it is, not encoded a second time. */
function sendRaw(res, status, text, type, extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra });
  res.end(text);
}
function readBody(req, limit = 25 * 1048576) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(bad('Body is not valid JSON')); } });
    req.on('error', reject);
  });
}
const int = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw bad('Invalid id'); return n; };

/** Seconds the plan's attached load test takes, so estimates cover the whole batch. */
function k6SecondsFor(cfg, s) {
  if (!cfg?.k6ProfileId) return 0;
  const p = get('SELECT config FROM k6_profiles WHERE id = ?', Number(cfg.k6ProfileId));
  return p ? buildPlan(normalizeProfile(parse(p.config)), s).plan.seconds : 0;
}
function planOut(p, s) {
  const config = parse(p.config), schedule = parse(p.schedule);
  const est = normalizePlan(config, s, k6SecondsFor(config, s));
  return { id: p.id, name: p.name, enabled: !!p.enabled, config, schedule, scheduleText: describeSchedule(schedule),
    nextRun: p.enabled ? nextRun(p.id, schedule) : null, totalRuns: est.totalRuns, estMin: est.estMin, upTo: est.upTo, created_at: p.created_at, updated_at: p.updated_at };
}
function profileOut(p, s) {
  const profile = parse(p.config), schedule = parse(p.schedule) || normalizeSchedule({}, s).schedule;
  const { errors, plan } = buildPlan(normalizeProfile(profile), s);
  return { id: p.id, name: p.name, profile, errors, summary: { seconds: plan.seconds, peakVUs: plan.peakVUs, peakRps: plan.peakRps },
    schedule, enabled: !!schedule.enabled, scheduleText: describeSchedule(schedule), nextRun: schedule.enabled ? nextRun(`k6:${p.id}`, schedule) : null };
}
// A batch row without its large JSON columns (config, env, progress): lists and the status poll never show them.
const BATCH_COLS = 'id, plan_id, profile_id, name, kind, trigger, status, error, source, created_at, started_at, finished_at';
/** Summaries of several batches with two queries in total (steps and phases), not two per batch. */
function batchSummaries(rows) {
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map((r) => r.id)); // one constant statement text, whatever the number of batches
  const steps = Map.groupBy(all('SELECT batch_id, tool, status, runs_done, runs_failed FROM steps WHERE batch_id IN (SELECT value FROM json_each(?))', ids), (s) => s.batch_id);
  const phases = Map.groupBy(all('SELECT pb.batch_id, p.id, p.name FROM phases p JOIN phase_batches pb ON pb.phase_id = p.id WHERE pb.batch_id IN (SELECT value FROM json_each(?))', ids), (p) => p.batch_id);
  return rows.map((b) => {
    const st = steps.get(b.id) || [];
    const runs = st.filter((x) => x.tool === 'lighthouse');
    return {
      id: b.id, name: b.name, kind: b.kind, trigger: b.trigger, status: b.status, error: b.error, plan_id: b.plan_id, profile_id: b.profile_id,
      created_at: b.created_at, started_at: b.started_at, finished_at: b.finished_at, source: b.source,
      steps: { total: st.length, done: st.filter((x) => x.status === 'done').length, problems: st.filter((x) => PROBLEM_STEPS.includes(x.status)).length },
      runs: { ok: runs.reduce((a, x) => a + (x.runs_done || 0), 0), failed: runs.reduce((a, x) => a + (x.runs_failed || 0), 0) },
      phases: (phases.get(b.id) || []).map(({ id, name }) => ({ id, name })),
    };
  });
}
const batchSummary = (b) => batchSummaries([b])[0];

function settingsOut() {
  const s = getSettings();
  const { googleApiKey, ...rest } = s;
  return { ...rest, googleApiKeySet: !!googleApiKey, googleApiKeyFromEnv: !!process.env.GOOGLE_API_KEY, usageToday: { psi: usage('psi'), crux: usage('crux') }, localConfigPath: LOCAL_CONFIG_PATH };
}

// The labels the Settings page shows, so an error names the field the way the user sees it.
const SETTING_LABELS = {
  psiDailyBudget: 'PSI calls per day', cruxDailyBudget: 'CrUX calls per day', cruxCacheHours: 'Reuse CrUX data for (hours)', lighthouseTimeoutSec: 'Time limit per run (seconds)',
  unstableCvPct: 'Unstable when runs vary more than (%)', k6MaxVUs: 'Most virtual users', k6MaxDurationMin: 'Longest test (minutes)', k6MaxRps: 'Most requests per second',
  retentionDays: 'Keep raw run files for (days)', logRetentionDays: 'Keep logs for (days)', backupKeep: 'Daily backups to keep', minFreeDiskMB: 'Stop when free disk falls below (MB)',
};
function cleanSettings(body) {
  const out = {};
  const numKeys = { psiDailyBudget: [0, 25000], cruxDailyBudget: [0, 100000], cruxCacheHours: [1, 168], lighthouseTimeoutSec: [30, 600], k6MaxVUs: [1, 100000],
    k6MaxDurationMin: [1, 1440], k6MaxRps: [1, 1000000], retentionDays: [7, 3650], logRetentionDays: [1, 365], backupKeep: [1, 60], minFreeDiskMB: [50, 100000], unstableCvPct: [1, 100] };
  for (const [k, [lo, hi]] of Object.entries(numKeys)) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw bad(`${SETTING_LABELS[k] || k} must be between ${lo} and ${hi}.`);
    out[k] = n;
  }
  // Settings that start programs on this machine are file-only (see db.js LOCAL_KEYS).
  const locked = LOCAL_KEYS.filter((k) => body[k] !== undefined && JSON.stringify(body[k]) !== JSON.stringify(getSettings()[k]));
  if (locked.length) throw bad(`${locked.join(', ')} can only be changed in ${LOCAL_CONFIG_PATH}, not from the browser.`);
  if (body.defaultTimezone !== undefined) { if (!validTimezone(body.defaultTimezone)) throw bad('Unknown timezone'); out.defaultTimezone = body.defaultTimezone; }
  if (body.paused !== undefined) out.paused = !!body.paused;
  if (body.googleApiKey) out.googleApiKey = String(body.googleApiKey).trim();
  if (body.clearGoogleApiKey) out.googleApiKey = '';
  return out;
}

// The Results page can cover a year or more of runs (hundreds of thousands of rows). It is computed in a worker
// thread with its own read-only connection, so the server stays responsive meanwhile, and with a memory limit,
// so a request that is too big fails with a clear message instead of taking the server down.
const WORKERS = { results: new URL('./results-worker.js', import.meta.url), report: new URL('./report-worker.js', import.meta.url) };
const RESULTS_MEM_MB = Number(process.env.PERFWATCH_RESULTS_MEM_MB) || 1024;
let analysisQueue = Promise.resolve(); // one analysis (Results or a large report) at a time
const workerError = (m) => (m.status ? Object.assign(new HttpError(m.status, m.error), { expected: !!m.expected }) : new Error(m.error));
function inWorker(kind, data) {
  const job = analysisQueue.then(() => new Promise((resolve, reject) => {
    const worker = new Worker(WORKERS[kind], {
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: RESULTS_MEM_MB, maxYoungGenerationSizeMb: 64 },
    });
    const timer = setTimeout(() => { worker.terminate(); reject(new HttpError(504, 'This period took too long to analyse. Choose a shorter period.')); }, 120000);
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    worker.once('message', (m) => done(m.ok ? resolve : reject, m.ok ? m.result : workerError(m)));
    worker.once('error', (e) => done(reject, e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new HttpError(507, 'This period holds too many runs to analyse at once. Choose a shorter period.') : e));
    worker.once('exit', (code) => done(reject, new Error(`Analysis worker stopped unexpectedly (code ${code})`)));
  }));
  analysisQueue = job.catch(() => {}); // a failed analysis must not block the next one
  return job;
}
const results = (q) => inWorker('results', { dbPath: DB_PATH, query: q, settings: getSettings() });

// A report is built on the main thread while it is small (building costs about 45 ms per 1,000 runs: 534 ms measured for
// 12,000), and in a worker thread above that, so no report freezes the server (the main thread was blocked 0.6 s for a
// 30-day overall report and 1.5 s for 75 days, and its heap grew to 345 MB). PERFWATCH_REPORT_INLINE_RUNS=0 sends all of them.
const REPORT_INLINE_RUNS = process.env.PERFWATCH_REPORT_INLINE_RUNS === undefined ? 1000 : Number(process.env.PERFWATCH_REPORT_INLINE_RUNS);
function reportJob(task) {
  const runs = reportRuns(task.scope, task.id, task.query);
  if (Number.isFinite(runs)) assertReportSize(task.scope, runs); // refused here, without starting a worker (a comparison is sized by its columns instead)
  return runs < REPORT_INLINE_RUNS ? Promise.resolve().then(() => reportTask(task)) : inWorker('report', { task });
}
const reportOf = ({ markdown, verdict, reportId }) => ({ markdown, verdict, reportId });
function status() {
  const st = runnerState();
  const settings = getSettings();
  const running = get("SELECT * FROM batches WHERE status = 'running' ORDER BY id LIMIT 1");
  const progress = running ? parse(running.progress) : null;
  const stepTool = progress?.stepId ? get('SELECT tool FROM steps WHERE id = ?', progress.stepId)?.tool : null;
  let current = null;
  if (running) {
    current = {
      ...batchSummary(running), progress, cancelRequested: false,
      stepList: all('SELECT id, seq, tool, label, status, runs_total, runs_done, runs_failed, reason, started_at, finished_at FROM steps WHERE batch_id = ? ORDER BY seq', running.id),
      logs: all('SELECT ts, level, msg FROM logs WHERE batch_id = ? ORDER BY id DESC LIMIT 14', running.id).reverse(),
      // Only the step being run is drawn run by run, so only its attempts are sent (a big batch has thousands in all).
      // batch_id stays in the filter: it is the indexed column (step_id alone scans every measurement ever stored: 63 ms at 240,000 rows).
      attempts: progress?.stepId ? all("SELECT step_id, run_index, warmup, ok FROM measurements WHERE batch_id = ? AND step_id = ? AND tool = 'lighthouse' ORDER BY id", running.id, progress.stepId) : [],
    };
  }
  const nextRuns = scheduledJobs().map((j) => ({ planId: j.planId, profileId: j.profileId, name: j.name, at: nextRun(j.slotKey, j.sched) })).filter((x) => x.at).sort((a, b) => a.at.localeCompare(b.at)).slice(0, 5);
  // Slots skipped because the previous batch was still busy: shown on Overview, so a plan that cannot keep up is noticed.
  const since = new Date(Date.now() - 86400e3).toISOString();
  const byName = all("SELECT name, COUNT(*) AS n FROM batches WHERE status = 'skipped' AND error LIKE 'Skipped: batch #%' AND created_at >= ? GROUP BY plan_id, profile_id, name ORDER BY n DESC LIMIT 5", since);
  return {
    now: now(), lighthouse: LH_VERSION, paused: settings.paused, timezone: settings.defaultTimezone, errors: errorStats(),
    runner: { busy: st.busy, stalledSec: running ? stallSeconds(progress, stepTool, settings) : 0 },
    current,
    queue: all("SELECT id, name, kind, trigger, created_at FROM batches WHERE status = 'queued' ORDER BY id"),
    nextRuns,
    skipped: { total: get("SELECT COUNT(*) AS n FROM batches WHERE status = 'skipped' AND error LIKE 'Skipped: batch #%' AND created_at >= ?", since).n, byName: byName.map((r) => ({ name: r.name, n: r.n })) },
    // Skipped slots are counted above, not listed here, so they cannot push the real batches off the page.
    recent: batchSummaries(all(`SELECT ${BATCH_COLS} FROM batches WHERE status NOT IN ('queued', 'running', 'skipped') ORDER BY id DESC LIMIT 12`)),
  };
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

route('GET', '/api/status', () => status());
route('GET', '/api/presets', () => ({
  devices: DEVICES, networks: NETWORKS, metrics: METRICS, fieldMetrics: FIELD_METRICS, k6Types: K6_TYPES, intervals: INTERVALS, coreMetrics: CORE_METRICS,
  timezones: Intl.supportedValuesOf('timeZone'), defaults: DEFAULT_SETTINGS,
}));
route('POST', '/api/scheduler', async ({ body }) => { saveSettings({ paused: !!body.paused }); log(null, 'info', body.paused ? 'Scheduling paused' : 'Scheduling resumed'); return { paused: !!body.paused }; });

route('GET', '/api/settings', async () => ({ settings: settingsOut(), storage: await storageInfo() }));
route('PUT', '/api/settings', ({ body }) => { saveSettings(cleanSettings(body)); return { settings: settingsOut() }; });
route('POST', '/api/backup', async () => ({ file: await backupNow(), storage: storageInfo() }));

route('GET', '/api/plans', () => { const s = getSettings(); return all('SELECT * FROM plans ORDER BY id').map((p) => planOut(p, s)); });
/** Normalises a plan and its schedule: the same errors and warnings whether it is being checked or saved. */
function checkPlan(body, s) {
  const p = normalizePlan(body.config || {}, s, k6SecondsFor(body.config, s));
  const sc = normalizeSchedule(body.schedule || {}, s);
  return { p, sc, errors: [...p.errors, ...sc.errors], warnings: [...p.warnings, scheduleFit(p.estMin, sc.schedule)].filter(Boolean) };
}
/** The same for a load test. */
function checkProfile(body, s) {
  const profile = normalizeProfile(body.profile || {});
  const { errors, plan } = buildPlan(profile, s);
  const sc = normalizeSchedule(body.schedule || {}, s);
  return { profile, plan, sc, errors: [...errors, ...sc.errors], warnings: [scheduleFit(Math.ceil(plan.seconds / 60), sc.schedule)].filter(Boolean) };
}
/** Every plan and load test that runs on a schedule, with how long one run takes, for the capacity check. */
function capacityJobs(s, skipPlanId = null) {
  const jobs = [];
  for (const p of all('SELECT id, name, config, schedule FROM plans WHERE enabled = 1')) {
    const schedule = parse(p.schedule);
    if (!schedule?.enabled || p.id === skipPlanId) continue;
    const config = parse(p.config);
    jobs.push({ name: p.name, estMin: normalizePlan(config, s, k6SecondsFor(config, s)).estMin, schedule });
  }
  for (const p of all('SELECT name, config, schedule FROM k6_profiles WHERE schedule IS NOT NULL')) {
    const schedule = parse(p.schedule);
    if (schedule?.enabled) jobs.push({ name: p.name, estMin: Math.ceil(buildPlan(normalizeProfile(parse(p.config)), s).plan.seconds / 60), schedule });
  }
  return jobs;
}
/** The capacity warnings that concern the plan being checked or saved (another plan's problem is not repeated on every edit). */
function capacityNotes(body, estMin, schedule, s, id = null) {
  if (!schedule.enabled) return [];
  const name = String(body.name || '').trim() || 'This plan';
  return capacityWarnings([...capacityJobs(s, id), { name, estMin, schedule }]).filter((w) => w.includes(`"${name}"`) || /of every 24 h/.test(w));
}
route('GET', '/api/capacity', () => { const jobs = capacityJobs(getSettings()); return { warnings: capacityWarnings(jobs), busyPercent: Math.round((busyMinutesPerDay(jobs) / 1440) * 100) }; });
const savePlan = (body, id) => {
  const s = getSettings();
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw bad('Give the plan a name.');
  const { p, sc, errors, warnings: checked } = checkPlan(body, s);
  const warnings = [...checked, ...capacityNotes(body, p.estMin, sc.schedule, s, id)];
  if (p.config.k6ProfileId && !get('SELECT 1 FROM k6_profiles WHERE id = ?', p.config.k6ProfileId)) errors.push('The selected load test profile no longer exists.');
  if (errors.length) throw bad(errors[0], errors);
  if (id) run('UPDATE plans SET name = ?, config = ?, schedule = ?, enabled = ?, updated_at = ? WHERE id = ?', name, JSON.stringify(p.config), JSON.stringify(sc.schedule), body.enabled === false ? 0 : 1, now(), id);
  else id = Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', name, JSON.stringify(p.config), JSON.stringify(sc.schedule), body.enabled === false ? 0 : 1, now(), now()).lastInsertRowid);
  return { plan: planOut(get('SELECT * FROM plans WHERE id = ?', id), s), warnings };
};
route('POST', '/api/plans/validate', ({ body }) => {
  const s = getSettings();
  const { p, sc, errors, warnings } = checkPlan(body, s);
  return { errors, warnings: [...warnings, ...capacityNotes(body, p.estMin, sc.schedule, s, Number(body.id) || null)], totalRuns: p.totalRuns, estMin: p.estMin, upTo: p.upTo, pages: p.pages, scheduleText: describeSchedule(sc.schedule), nextRun: nextRun(0, sc.schedule) };
});
route('POST', '/api/plans', ({ body }) => savePlan(body));
route('PUT', '/api/plans/:id', ({ params, body }) => { const id = int(params.id); if (!get('SELECT 1 FROM plans WHERE id = ?', id)) throw new HttpError(404, 'Plan not found'); return savePlan(body, id); });
route('PATCH', '/api/plans/:id', ({ params, body }) => { const id = int(params.id); if (!get('SELECT 1 FROM plans WHERE id = ?', id)) throw new HttpError(404, 'Plan not found'); run('UPDATE plans SET enabled = ?, updated_at = ? WHERE id = ?', body.enabled ? 1 : 0, now(), id); return planOut(get('SELECT * FROM plans WHERE id = ?', id), getSettings()); });
route('DELETE', '/api/plans/:id', ({ params }) => { run('DELETE FROM plans WHERE id = ?', int(params.id)); return { ok: true }; });
// A second Run now while the first batch is still waiting or running reports that batch instead of stacking another.
route('POST', '/api/plans/:id/run', ({ params }) => { const id = int(params.id); const busy = activeBatchFor({ planId: id }); return busy ? { batchId: busy.id, alreadyQueued: true } : { batchId: queuePlan(id, 'manual') }; });

route('GET', '/api/k6profiles', () => { const s = getSettings(); return all('SELECT * FROM k6_profiles ORDER BY id').map((p) => profileOut(p, s)); });
const saveProfile = (body, id) => {
  const s = getSettings();
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw bad('Give the load test a name.');
  const { profile, sc, errors } = checkProfile(body, s);
  if (errors.length) throw bad(errors[0], errors);
  if (id) run('UPDATE k6_profiles SET name = ?, config = ?, schedule = ?, updated_at = ? WHERE id = ?', name, JSON.stringify(profile), JSON.stringify(sc.schedule), now(), id);
  else id = Number(run('INSERT INTO k6_profiles(name, config, schedule, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', name, JSON.stringify(profile), JSON.stringify(sc.schedule), now(), now()).lastInsertRowid);
  return profileOut(get('SELECT * FROM k6_profiles WHERE id = ?', id), s);
};
route('POST', '/api/k6profiles/validate', ({ body }) => {
  const { plan, sc, errors, warnings } = checkProfile(body, getSettings());
  return { errors, warnings, summary: { seconds: plan.seconds, peakVUs: plan.peakVUs, peakRps: plan.peakRps }, scheduleText: describeSchedule(sc.schedule), nextRun: nextRun('k6:0', sc.schedule) };
});
route('POST', '/api/k6profiles', ({ body }) => saveProfile(body));
route('PUT', '/api/k6profiles/:id', ({ params, body }) => { const id = int(params.id); if (!get('SELECT 1 FROM k6_profiles WHERE id = ?', id)) throw new HttpError(404, 'Load test profile not found'); return saveProfile(body, id); });
route('DELETE', '/api/k6profiles/:id', ({ params }) => {
  const id = int(params.id);
  const used = get("SELECT name FROM plans WHERE CASE WHEN json_valid(config) THEN json_extract(config, '$.k6ProfileId') END = ?", id);
  if (used) throw bad(`Used by plan "${used.name}". Remove it from the plan first.`);
  run('DELETE FROM k6_profiles WHERE id = ?', id); return { ok: true };
});
route('POST', '/api/k6profiles/:id/run', ({ params }) => { const id = int(params.id); const busy = activeBatchFor({ profileId: id }); return busy ? { batchId: busy.id, alreadyQueued: true } : { batchId: queueLoad(id, 'manual') }; });

route('GET', '/api/batches', ({ query }) => {
  const where = [], args = [];
  if (query.status) { where.push('status = ?'); args.push(query.status); }
  if (query.kind) { where.push('kind = ?'); args.push(query.kind); }
  if (query.plan) { where.push('plan_id = ?'); args.push(Number(query.plan)); }
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(query.limit)) || 100));
  return batchSummaries(all(`SELECT ${BATCH_COLS} FROM batches ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit}`, ...args));
});
route('GET', '/api/batches/:id', async ({ params }) => {
  const id = int(params.id);
  const b = get('SELECT * FROM batches WHERE id = ?', id);
  if (!b) throw new HttpError(404, 'Batch not found');
  const finished = !['queued', 'running'].includes(b.status);
  return {
    batch: { ...batchSummary(b), config: parse(b.config), env: parse(b.env), progress: parse(b.progress) },
    stepList: all('SELECT * FROM steps WHERE batch_id = ? ORDER BY seq', id),
    logs: all('SELECT ts, level, msg FROM logs WHERE batch_id = ? ORDER BY id DESC LIMIT 300', id).reverse(),
    attempts: b.status === 'running' ? all("SELECT step_id, run_index, warmup, ok FROM measurements WHERE batch_id = ? AND tool = 'lighthouse' ORDER BY id", id) : [],
    report: finished ? reportOf(await reportJob({ scope: 'batch', id, query: {}, format: 'md' })) : null,
  };
});
route('POST', '/api/batches/:id/cancel', ({ params }) => { const r = cancelBatch(int(params.id)); if (!r.ok) throw bad(r.error); return r; });
route('DELETE', '/api/batches/:id', ({ params }) => {
  const id = int(params.id);
  const b = get('SELECT status FROM batches WHERE id = ?', id);
  if (!b) throw new HttpError(404, 'Batch not found');
  if (['running', 'queued'].includes(b.status)) throw bad('Stop or cancel this batch before deleting it.');
  run('DELETE FROM batches WHERE id = ?', id);
  safeRmSync(path.join(DATA_DIR, 'artifacts', String(id)));
  log(null, 'warn', `Batch #${id} deleted by user`);
  return { ok: true };
});

route('GET', '/api/results', ({ query }) => results(query));

route('GET', '/api/phases', () => {
  const batches = Map.groupBy(all('SELECT pb.phase_id, b.id, b.created_at FROM phase_batches pb JOIN batches b ON b.id = pb.batch_id ORDER BY b.created_at'), (r) => r.phase_id);
  return all('SELECT * FROM phases ORDER BY id').map((p) => {
    const b = batches.get(p.id) || [];
    return { ...p, batchIds: b.map((x) => x.id), from: b[0]?.created_at ?? null, to: b.at(-1)?.created_at ?? null };
  });
});
const savePhase = (body, id) => {
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw bad('Give the phase a name.');
  const ids = [...new Set((body.batchIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  return tx(() => {
    if (id) run('UPDATE phases SET name = ?, description = ? WHERE id = ?', name, String(body.description || '').slice(0, 500), id);
    else id = Number(run('INSERT INTO phases(name, description, created_at) VALUES (?, ?, ?)', name, String(body.description || '').slice(0, 500), now()).lastInsertRowid);
    // One baseline at most: marking a phase clears the mark on the others. Saving without the field leaves the mark as it was.
    if (body.isBaseline !== undefined) { if (body.isBaseline) run('UPDATE phases SET is_baseline = 0'); run('UPDATE phases SET is_baseline = ? WHERE id = ?', body.isBaseline ? 1 : 0, id); }
    run('DELETE FROM phase_batches WHERE phase_id = ?', id);
    for (const b of ids) if (get('SELECT 1 FROM batches WHERE id = ?', b)) run('INSERT INTO phase_batches(phase_id, batch_id) VALUES (?, ?)', id, b);
    return { id };
  });
};
route('POST', '/api/phases', ({ body }) => savePhase(body));
route('PUT', '/api/phases/:id', ({ params, body }) => { const id = int(params.id); if (!get('SELECT 1 FROM phases WHERE id = ?', id)) throw new HttpError(404, 'Phase not found'); return savePhase(body, id); });
route('POST', '/api/phases/:id/add', ({ params, body }) => {
  const id = int(params.id), batchId = int(body.batchId);
  if (!get('SELECT 1 FROM phases WHERE id = ?', id)) throw new HttpError(404, 'Phase not found');
  if (!get('SELECT 1 FROM batches WHERE id = ?', batchId)) throw new HttpError(404, 'Batch not found');
  run('INSERT OR IGNORE INTO phase_batches(phase_id, batch_id) VALUES (?, ?)', id, batchId); return { ok: true };
});
route('DELETE', '/api/phases/:id', ({ params }) => { run('DELETE FROM phases WHERE id = ?', int(params.id)); return { ok: true }; });

route('GET', '/api/reports/:scope/:id', async ({ params, query, res }) => {
  const scope = params.scope;
  if (!['batch', 'phase', 'overall', 'compare'].includes(scope)) throw bad('Unknown report scope');
  const id = ['overall', 'compare'].includes(scope) ? null : int(params.id);
  const format = query.format || 'md';
  const base = `perfwatch-${scope}${id ? `-${id}` : ''}-${new Date().toISOString().slice(0, 10)}`;
  const dl = (ext) => (query.download ? { 'Content-Disposition': `attachment; filename="${base}.${ext}"` } : {});
  const r = await reportJob({ scope, id, query, format });
  if (r.kind === 'csv') return send(res, 200, r.text, 'text/csv; charset=utf-8', dl('csv'));
  if (r.kind === 'json') return sendRaw(res, 200, r.text, 'application/json; charset=utf-8', dl('json'));
  if (query.download) return send(res, 200, r.markdown, 'text/markdown; charset=utf-8', dl('md'));
  return reportOf(r);
});
route('POST', '/api/import', ({ body }) => importBundle(body)); // a bad bundle is a 400 (importBundle says so); a database failure is a logged 500

// Event-loop delay: how long requests and timers wait behind synchronous work (reports, backups).
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

// Resource use over time, for long-running (soak) checks. Authenticated, unlike /api/health.
route('GET', '/api/diagnostics', ({ query }) => {
  // ?gc=1 (only when started with --expose-gc, as the soak test does) collects garbage first, so the
  // reading shows what is really retained rather than what is waiting to be freed.
  const collected = query.gc === '1' && typeof globalThis.gc === 'function' ? (globalThis.gc(), true) : false;
  const dirSize = (d) => { let n = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); try { n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } catch { /* vanished */ } } } catch { /* none */ } return n; };
  const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  return {
    at: now(), uptimeSec: Math.round(process.uptime()), memory: process.memoryUsage(), collected, activeResources: process.getActiveResourcesInfo().length, sqlCalls: sqlStats.calls,
    // Since the previous call, so repeated sampling shows a trend rather than a lifetime total.
    eventLoopDelayMs: (() => { const v = { p50: +(loopDelay.percentile(50) / 1e6).toFixed(1), p99: +(loopDelay.percentile(99) / 1e6).toFixed(1), max: +(loopDelay.max / 1e6).toFixed(1) }; loopDelay.reset(); return v; })(),
    tmpBytes: dirSize(DIRS.tmp), tmpEntries: fs.readdirSync(DIRS.tmp).length, dbBytes: size(DB_PATH) + size(`${DB_PATH}-wal`), ...errorStats(),
  };
});

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
function serveStatic(res, file) {
  const p = path.join(PUBLIC, file);
  if (!p.startsWith(PUBLIC) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC_HEADERS });
  pipeline(fs.createReadStream(p), res, () => {}); // a file that vanishes mid-read closes the response instead of raising an uncaught error
}

// ---------- request handling ----------
const server = http.createServer(async (req, res) => {
  try {
    const hostname = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!['localhost', '127.0.0.1', '::1', ...EXTRA_HOSTNAMES].includes(hostname)) return send(res, 421, 'Unknown host. Add it to PERFWATCH_ALLOWED_HOSTNAMES to allow it.', 'text/plain');
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'Bad request', 'text/plain'); } // anonymous junk is not a fault
    const p = url.pathname;
    if (p === '/api/health') return send(res, 200, { ok: true, ...errorStats() });
    if (p.startsWith('/assets/')) return serveStatic(res, p.slice(1));
    if (p === '/login') return serveStatic(res, 'login.html');
    if (p === '/api/login' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      if (!tokenOk(body.token)) { await new Promise((r) => setTimeout(r, 600)); return send(res, 401, { error: 'That access token is not correct.' }); }
      return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': SESSION_COOKIE });
    }
    const authed = tokenOk(cookieToken(req)) || tokenOk((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!authed) {
      if (p.startsWith('/api/')) return send(res, 401, { error: 'Sign in required' });
      if (url.searchParams.get('token') && tokenOk(url.searchParams.get('token'))) {
        res.writeHead(302, { Location: '/', 'Set-Cookie': SESSION_COOKIE });
        return res.end();
      }
      res.writeHead(302, { Location: '/login' }); return res.end();
    }
    if (p === '/api/logout' && req.method === 'POST') return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': 'pw_token=; Path=/; Max-Age=0' });
    if (!p.startsWith('/api/')) return serveStatic(res, 'index.html');
    if (req.method !== 'GET' && req.headers['x-perfwatch'] !== '1') return send(res, 403, { error: 'Missing request header' });

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = p.match(r.re);
      if (!m) continue;
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const out = await r.handler({ params: m.groups || {}, query: Object.fromEntries(url.searchParams), body, req, res });
      if (out !== undefined && !res.headersSent) send(res, 200, out);
      return;
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!(e instanceof HttpError) && !e.expected) log(null, 'error', `${req.method} ${req.url}: ${e.stack || e.message}`); // e.expected: a request problem, not a fault
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : `Unexpected error: ${e.message}`, details: e.details });
  }
});

recoverOnStartup();
startRunner();
startScheduler();
startMaintenance();
server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`\nPerfWatch is running.\n  Open:  http://${shown}:${PORT}/?token=${TOKEN}\n  Data:  ${DATA_DIR}\n  Lighthouse ${LH_VERSION}\n`);
});
