import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { Launcher } from 'chrome-launcher';
import { all, get, run, tx, now, parse, log, getSettings, usage, freeDiskMB, DATA_DIR, DIRS, SCHEMA_VERSION } from './db.js';
import { DEVICES, NETWORKS } from './presets.js';
import { runLighthouse } from './tools/lighthouse.js';
import { cleanupOrphans } from './tools/procs.js';
import { runPsi, getCrux } from './tools/google.js';
import { normalizeProfile, buildPlan, runK6, k6Version, breakpointResult, loadTestValidity } from './tools/k6.js';
import { connectRegion, disconnectRegion, exitInfo, checkReachable } from './tools/region.js';
import { safeRmSync, fetchWithTimeout, shortUrl, originOf } from './util.js';
import { crawl } from './tools/crawl.js';
import { probeUrl } from './tools/probe.js';

const require = createRequire(import.meta.url);
export const LH_VERSION = require('lighthouse/package.json').version;

let busy = false;
let ctx = null; // the running batch: { batchId, cancelled, control }

// ---------- queueing ----------
export function queuePlan(planId, trigger = 'manual', slotId = null) {
  const plan = get('SELECT * FROM plans WHERE id = ?', planId);
  if (!plan) throw new Error('Plan not found');
  const cfg = parse(plan.config);
  let k6 = null;
  if (cfg.k6ProfileId) {
    const p = get('SELECT * FROM k6_profiles WHERE id = ?', cfg.k6ProfileId);
    if (p) k6 = { id: p.id, name: p.name, profile: parse(p.config) };
  }
  const s = getSettings();
  const regions = (s.regions || []).filter((r) => cfg.regions.includes(r.id)).map(({ id, label, country }) => ({ id, label, country }));
  const r = run(`INSERT OR IGNORE INTO batches(plan_id, profile_id, name, kind, trigger, slot_id, status, config, created_at)
    VALUES (?, ?, ?, 'audit', ?, ?, 'queued', ?, ?)`, plan.id, k6?.id ?? null, plan.name, trigger, slotId,
  // A load test that no longer exists is remembered by id, so the batch shows a skipped step instead of silently dropping it.
  JSON.stringify({ plan: cfg, k6, regions, k6Missing: cfg.k6ProfileId && !k6 ? cfg.k6ProfileId : null }), now());
  return r.changes ? Number(r.lastInsertRowid) : null;
}

/** Queues a load test on its own. With a slot id (scheduled runs) a slot that already exists is ignored and null is returned. */
export function queueLoad(profileId, trigger = 'manual', slotId = null) {
  const p = get('SELECT * FROM k6_profiles WHERE id = ?', profileId);
  if (!p) throw new Error('Load test profile not found');
  const r = run(`INSERT OR IGNORE INTO batches(profile_id, name, kind, trigger, slot_id, status, config, created_at) VALUES (?, ?, 'load', ?, ?, 'queued', ?, ?)`,
    p.id, p.name, trigger, slotId, JSON.stringify({ k6: { id: p.id, name: p.name, profile: parse(p.config) } }), now());
  return r.changes ? Number(r.lastInsertRowid) : null;
}

/** The queued or running batch of a plan, or of a load test run on its own (an audit batch that ends with that load test does not count). */
export function activeBatchFor({ planId, profileId }) {
  return planId
    ? get("SELECT id, status FROM batches WHERE plan_id = ? AND status IN ('queued', 'running') LIMIT 1", planId)
    : get("SELECT id, status FROM batches WHERE kind = 'load' AND profile_id = ? AND status IN ('queued', 'running') LIMIT 1", profileId);
}

export function cancelBatch(id) {
  const b = get('SELECT status FROM batches WHERE id = ?', id);
  if (!b) return { ok: false, error: 'Batch not found' };
  if (b.status === 'queued') {
    run("UPDATE batches SET status = 'cancelled', finished_at = ?, error = 'Cancelled before start' WHERE id = ?", now(), id);
    return { ok: true };
  }
  if (ctx && ctx.batchId === id) {
    ctx.cancelled = true;
    ctx.control.kill?.();
    log(id, 'warn', 'Stop requested by user');
    return { ok: true };
  }
  return { ok: false, error: `Batch is ${b.status}; nothing to stop` };
}

export function runnerState() { return { busy, batchId: ctx?.batchId ?? null }; }

/**
 * How many seconds a running batch is overdue for its next progress update (0 = fine).
 * Progress is written at every step, run attempt and k6 progress line, so silence longer
 * than the slowest legitimate gap for that kind of step means the runner is stuck.
 */
export function stallSeconds(progress, tool, settings, nowMs = Date.now()) {
  if (!progress?.at) return 0;
  const age = (nowMs - Date.parse(progress.at)) / 1000;
  const limit = {
    lighthouse: (settings.lighthouseTimeoutSec || 150) + 60, // one attempt, with its own time limit
    k6: (progress.k6?.plannedSec || 0) + 360, // progress lines stop only after the planned duration + 5 min hard limit
    psi: 3 * 120 + 20 + 60, // three 120 s attempts plus retry waits
    probe: 60 + 60, // the probe's own 60 s budget (src/tools/probe.js) plus a minute
    crux: 3 * 2 * 30 + 20 + 60,
    region: 600 + 120 + 120, // connect timeout + settle + reachability checks
    crawl: 30 * 60, // discovery reports once; big crawls take minutes
  }[tool] ?? 600; // pre-flight: reachability checks of up to 20 pages
  return Math.max(0, Math.round(age - limit));
}

// ---------- free disk space ----------
const diskProblem = (freeMB, minMB) => (freeMB !== null && freeMB < minMB ? `Only ${Math.round(freeMB)} MB of disk space left (minimum ${minMB} MB)` : null);

// ---------- startup ----------
/** Ends a batch that can no longer continue, closing its open steps so nothing looks like it is still running. */
function abandonBatch(id, status, error) {
  tx(() => {
    run('UPDATE batches SET status = ?, finished_at = ?, error = ?, progress = NULL WHERE id = ?', status, now(), error, id);
    run("UPDATE steps SET status = 'interrupted', finished_at = ? WHERE batch_id = ? AND status = 'running'", now(), id);
    run("UPDATE steps SET status = 'skipped', reason = ? WHERE batch_id = ? AND status = 'pending'", status === 'interrupted' ? 'Batch was interrupted' : 'Batch stopped by an internal error', id);
  });
}

export function recoverOnStartup() {
  const stuck = all("SELECT id FROM batches WHERE status = 'running'");
  for (const b of stuck) {
    abandonBatch(b.id, 'interrupted', 'The app stopped while this batch was running. Results up to that point are kept.');
    log(b.id, 'warn', 'Marked as interrupted after restart');
  }
  cleanupOrphans((m) => log(null, 'warn', m));
}

export function startRunner() {
  setInterval(tick, 2000);
}

/**
 * A batch still marked running while the runner is idle can only be one whose close failed (the database could not be
 * written): it would show as live for ever and make the scheduler skip its plan at every slot. Close it now.
 */
export function healStuckBatches() {
  if (busy) return 0;
  const stuck = all("SELECT id FROM batches WHERE status = 'running'");
  for (const b of stuck) {
    try {
      abandonBatch(b.id, 'interrupted', 'This batch could not be closed when it stopped, so it was closed afterwards. Results up to that point are kept.');
      log(b.id, 'warn', 'Closed a batch that was left running');
    } catch { /* still cannot write: the next tick tries again */ }
  }
  return stuck.length;
}

/** The batch to run next: the most important waiting one (critical, normal, low), oldest first within a priority. A running batch is never interrupted. */
export function nextQueuedBatch() {
  return get(`SELECT * FROM batches WHERE status = 'queued'
    ORDER BY CASE WHEN json_valid(config) THEN CASE json_extract(config, '$.plan.priority') WHEN 'critical' THEN 0 WHEN 'low' THEN 2 ELSE 1 END ELSE 1 END, id LIMIT 1`);
}

async function tick() {
  if (busy) return;
  healStuckBatches();
  const b = nextQueuedBatch();
  if (b) await execute(b);
}

async function execute(b) {
  busy = true;
  try { await runBatch(b); } catch (e) {
    log(b.id, 'error', `Batch crashed: ${e.stack || e.message}`);
    try { ctx?.control.kill?.(); } catch { /* best effort */ }
    try { abandonBatch(b.id, 'failed', String(e.message).slice(0, 500)); } catch (e2) { console.error(`Could not close batch #${b.id} (${e2.message}); it is closed on a later tick`); }
  } finally { busy = false; ctx = null; }
}

/** Runs one queued batch to completion without the timer loop (CLI agent and tests). */
export async function runBatchById(id) {
  const b = get('SELECT * FROM batches WHERE id = ?', id);
  if (!b) throw new Error(`Batch #${id} not found`);
  if (b.status !== 'queued') throw new Error(`Batch #${id} is ${b.status}, not queued`);
  if (busy) throw new Error('A batch is already running; only one runs at a time'); // the same rule as the timer's tick, for every caller
  await execute(b);
}

// ---------- helpers ----------
const setProgress = (id, p) => run('UPDATE batches SET progress = ? WHERE id = ?', JSON.stringify({ ...p, at: now() }), id);
function markStep(id, status, extra = {}) {
  const sets = ['status = ?'], vals = [status];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); vals.push(v); }
  if (status === 'running') { sets.push('started_at = ?'); vals.push(now()); }
  if (!['running', 'pending'].includes(status)) { sets.push('finished_at = ?'); vals.push(now()); }
  run(`UPDATE steps SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}
function addStep(batchId, seq, tool, label, f = {}) {
  const r = run(`INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`, batchId, seq, tool, label, f.url ?? null, f.device ?? null, f.network ?? null, f.region ?? null, f.runs ?? 0);
  return { id: Number(r.lastInsertRowid), tool, label, ...f };
}
function saveMeasurement(m) {
  run(`INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, artifact, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.batchId, m.stepId, m.tool, m.url ?? null, m.device ?? null, m.network ?? null, m.region ?? null,
  m.runIndex ?? 0, m.warmup ? 1 : 0, m.ok ? 1 : 0, JSON.stringify(m.metrics ?? null), JSON.stringify(m.env ?? null), m.artifact ?? null, m.error ?? null, now());
}
function writeArtifact(batchId, name, data) {
  const dir = path.join(DIRS.artifacts, String(batchId));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json.gz`);
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(data)));
  return path.relative(DATA_DIR, file);
}

// ---------- the batch ----------
async function runBatch(b) {
  const cfgAll = parse(b.config, {});
  const s = getSettings();
  ctx = { batchId: b.id, cancelled: false, control: {} };
  const id = b.id;
  const L = (msg, level = 'info') => log(id, level, msg);

  const env = {
    schemaVersion: SCHEMA_VERSION, node: process.version, os: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model?.trim(), cpuCount: os.cpus().length, memoryGB: Math.round(os.totalmem() / 1073741824),
    lighthouse: LH_VERSION, host: os.hostname(),
  };
  run("UPDATE batches SET status = 'running', started_at = ?, env = ? WHERE id = ?", now(), JSON.stringify(env), id);
  L(`Started ${b.kind === 'load' ? 'load test' : 'audit batch'} "${b.name}" (${b.trigger})`);

  // Build the full step list first, so progress shows everything that will happen.
  const plan = cfgAll.plan;
  const k6cfg = cfgAll.k6;
  let seq = 0;
  // Page discovery runs first, so the step list below covers every page that will be tested.
  let pages = plan ? plan.urls : [];
  if (b.kind === 'audit' && plan.crawl?.enabled) {
    const c = plan.crawl;
    const st = addStep(id, seq++, 'crawl', `Discover pages: ${c.depth} link level${c.depth > 1 ? 's' : ''} deep, up to ${c.maxPages} pages, ${c.scope === 'site' ? 'whole site' : 'inside the start folder'}`);
    markStep(st.id, 'running');
    setProgress(id, { stepId: st.id, label: 'Discovering pages' });
    try {
      const r = await crawl(plan.urls, c, { log: (m) => L(m, 'warn'), isCancelled: () => ctx.cancelled });
      pages = r.urls;
      env.crawl = { depth: c.depth, maxPages: c.maxPages, scope: c.scope, found: r.urls.length, fetched: r.fetched, truncated: r.truncated, maxDepthReached: r.maxDepthReached, skipped: r.skipped, urls: r.urls };
      const sk = Object.entries(r.skipped).filter(([, v]) => v).map(([k, v]) => `${v} ${{ outOfScope: 'outside scope', robots: 'blocked by robots.txt', excluded: 'excluded', notHtml: 'not web pages', failed: 'failed to load' }[k]}`);
      markStep(st.id, 'done', { runs_total: r.urls.length, runs_done: r.urls.length,
        reason: `Found ${r.urls.length} page${r.urls.length === 1 ? '' : 's'}, reached depth ${r.maxDepthReached}${r.truncated ? `, stopped at the ${c.maxPages}-page limit` : ''}${sk.length ? `. Skipped: ${sk.join(', ')}` : ''}` });
      L(`Discovered ${r.urls.length} pages (depth ${r.maxDepthReached} of ${c.depth})`);
    } catch (e) {
      markStep(st.id, 'failed', { reason: `Discovery failed, testing the start pages only: ${e.message}` });
      L(`Discovery failed: ${e.message}`, 'warn');
    }
    run('UPDATE batches SET env = ? WHERE id = ?', JSON.stringify(env), id);
  }
  const steps = { preflight: addStep(id, seq++, 'preflight', 'Pre-flight checks'), probe: [], crux: [], psi: [], regions: [], k6: null };
  const regionLabel = (r) => (r === 'local' ? (plan?.regionLabel || 'local') : r);
  if (b.kind === 'audit') {
    const formFactors = [...new Set(plan.devices.map((d) => DEVICES[d].cruxFormFactor))];
    // Older plans have no probe setting: treat as on.
    if (plan.probe?.enabled !== false) for (const url of plan.urls) steps.probe.push(addStep(id, seq++, 'probe', `Network path: ${shortUrl(url)}`, { url, device: '-', network: 'probe', region: regionLabel('local') }));
    if (plan.crux.enabled) for (const url of plan.urls) for (const ff of formFactors) steps.crux.push(addStep(id, seq++, 'crux', `Real-user data (CrUX): ${shortUrl(url)}, ${ff.toLowerCase()}`, { url, device: ff, network: 'field', region: 'google' }));
    if (plan.psi.enabled) for (const url of plan.urls) for (const st of plan.psi.strategies) steps.psi.push(addStep(id, seq++, 'psi', `PageSpeed Insights: ${shortUrl(url)}, ${st}`, { url, device: `psi-${st}`, network: 'psi', region: 'google' }));
    for (const r of plan.regions) {
      const region = r === 'local' ? null : (s.regions || []).find((x) => x.id === r) || { id: r, missing: true };
      const entry = { region, label: regionLabel(r), connect: region ? addStep(id, seq++, 'region', `Switch region to ${r}`, { region: r }) : null, lh: [] };
      for (const url of pages) for (const d of plan.devices) for (const n of plan.networks) {
        entry.lh.push(addStep(id, seq++, 'lighthouse', `Lighthouse: ${shortUrl(url)}, ${DEVICES[d].label}, ${NETWORKS[n].label}${r === 'local' ? '' : `, ${r}`}`,
          { url, device: d, network: n, region: entry.label, runs: plan.runs + (plan.warmup ? 1 : 0) }));
      }
      steps.regions.push(entry);
    }
  }
  if (k6cfg || cfgAll.k6Missing) steps.k6 = addStep(id, seq++, 'k6', `Load test (k6): ${k6cfg ? k6cfg.name : `#${cfgAll.k6Missing}`}`, { region: 'local' });

  const skip = (st, reason) => markStep(st.id, 'skipped', { reason });
  const down = new Map(); // origin -> why: hosts that stopped answering during this batch (circuit breaker)
  // Audits that failed in a row while their page answered: when it happens across two pages, Chrome, not the page, is the likely cause.
  const streak = { n: 0, steps: new Set(), lastError: null };
  let tripped = null;
  const allSteps = () => [...steps.probe, ...steps.crux, ...steps.psi, ...steps.regions.flatMap((r) => [r.connect, ...r.lh].filter(Boolean)), steps.k6].filter(Boolean);

  // ---------- pre-flight ----------
  markStep(steps.preflight.id, 'running');
  setProgress(id, { label: 'Pre-flight checks' });
  const notes = [];
  let fatal = null;
  const freeMB = freeDiskMB();
  if (freeMB === null) notes.push('Could not read free disk space');
  else fatal = diskProblem(freeMB, s.minFreeDiskMB);

  const lhSteps = steps.regions.flatMap((r) => r.lh);
  if (!fatal && lhSteps.length) {
    const chromeOk = s.chromePath ? fs.existsSync(s.chromePath) : Launcher.getInstallations().length > 0;
    if (!chromeOk) { for (const x of lhSteps) skip(x, 'Chrome was not found. Install Chrome, or set chromePath in local-config.json.'); notes.push('Chrome not found: Lighthouse skipped'); }
  }
  const urls = plan ? plan.urls : [];
  for (const url of urls) {
    if (fatal) break;
    const reach = await checkReachable(url);
    if (!reach.ok) {
      const localLh = steps.regions.filter((r) => !r.region).flatMap((r) => r.lh);
      for (const x of [...steps.psi, ...localLh].filter((x) => x.url === url)) skip(x, `Page not reachable from this machine: ${reach.reason}`);
      notes.push(`${shortUrl(url)} unreachable (${reach.reason})`);
    }
  }
  if (!fatal && steps.psi.length) {
    // A step is skipped when a fresh result for that page already exists (from this plan or any other), then by budget.
    // Only steps that will really be asked use up the budget: one already skipped as unreachable does not.
    let left = s.psiDailyBudget - usage('psi'), wanted = 0, allowed = 0;
    const hours = plan.psi?.everyHours || 0;
    for (const x of steps.psi) {
      if (get('SELECT status FROM steps WHERE id = ?', x.id)?.status !== 'pending') continue;
      if (hours) {
        const last = get("SELECT MAX(created_at) AS at FROM measurements WHERE tool = 'psi' AND ok = 1 AND url = ? AND device = ?", x.url, x.device)?.at;
        const age = last ? (Date.now() - Date.parse(last)) / 3600e3 : Infinity;
        if (age < hours) { skip(x, `PSI ran ${age < 1 ? 'less than an hour' : `${Math.floor(age)} h`} ago (this plan asks for it every ${hours} h)`); continue; }
      }
      wanted++;
      if (left > 0) { left--; allowed++; } else skip(x, `Daily PSI budget used (${s.psiDailyBudget}/day)`);
    }
    if (allowed < wanted) notes.push(`PSI budget allows ${allowed} of ${wanted} calls`);
    if (!s.googleApiKey) notes.push('No Google API key: PSI uses the small shared quota and may be refused');
  }
  if (!fatal && steps.crux.length && !s.googleApiKey) { for (const x of steps.crux) skip(x, 'CrUX needs a Google API key (Settings)'); notes.push('CrUX skipped: no API key'); }
  let k6Plan = null;
  if (!fatal && steps.k6 && cfgAll.k6Missing) { skip(steps.k6, `Load test #${cfgAll.k6Missing} no longer exists; edit the plan and choose another.`); notes.push('Load test missing'); }
  else if (!fatal && steps.k6) {
    const ver = await k6Version(s.k6Path);
    if (!ver) { skip(steps.k6, 'k6 was not found. Install k6, or set k6Path in local-config.json.'); notes.push('k6 not found'); }
    else {
      env.k6 = ver;
      const built = buildPlan(normalizeProfile(k6cfg.profile), s);
      if (built.errors.length) { skip(steps.k6, built.errors.join(' ')); notes.push('Load test blocked by safety limits'); }
      else {
        // A load test against a host that is not answering only burns CPU (measured: 13,000 failed requests a second
        // for the whole test). Any HTTP answer counts, even a 404 a step expects; only "nothing answers" is refused.
        const dead = [];
        for (const u of [...new Set(k6cfg.profile.journey.map((x) => x.url))].slice(0, 10)) {
          try { await fetchWithTimeout(u, { method: 'GET', redirect: 'manual', headers: { 'user-agent': 'PerfWatch-preflight' } }, 10000); } catch (e) { dead.push(`${shortUrl(u)} (${e.cause?.code || e.message})`); }
        }
        if (dead.length) { skip(steps.k6, `Nothing answers at ${dead.join(', ')}, so the load test was not started.`); notes.push('Load test target not reachable'); }
        else k6Plan = built.plan;
      }
    }
  }
  if (plan?.regions.some((r) => r !== 'local')) {
    const info = await exitInfo();
    env.localExit = info;
    if (!info) notes.push('Could not read the local exit IP; region checks are weaker');
  }
  run('UPDATE batches SET env = ? WHERE id = ?', JSON.stringify(env), id);
  if (fatal) {
    markStep(steps.preflight.id, 'failed', { reason: fatal });
    for (const x of allSteps()) skip(x, 'Pre-flight check failed');
    L(fatal, 'error');
    return finishBatch(id, fatal);
  }
  markStep(steps.preflight.id, notes.length ? 'partial' : 'done', { reason: notes.join('; ') || null });
  if (notes.length) L(`Pre-flight notes: ${notes.join('; ')}`, 'warn');

  const pending = (st) => get('SELECT status FROM steps WHERE id = ?', st.id)?.status === 'pending';
  const stopIfCancelled = () => {
    if (!ctx.cancelled) return false;
    for (const x of allSteps()) if (pending(x)) skip(x, 'Batch stopped by user');
    return true;
  };
  // Free space is checked again before every step that writes, not only in pre-flight: a batch can run for hours, and once
  // the database cannot be written the batch could not even be closed. The limit is read afresh, so raising it takes effect at once.
  let diskMsg = null;
  const lowDisk = () => {
    diskMsg = diskProblem(freeDiskMB(), getSettings().minFreeDiskMB);
    if (!diskMsg) return false;
    for (const x of allSteps()) if (pending(x)) skip(x, diskMsg);
    L(`${diskMsg}; the remaining steps of this batch are skipped`, 'error');
    return true;
  };

  // ---------- network path (DNS, TLS, redirects, CDN; 3 small requests per page) ----------
  for (const st of steps.probe) {
    if (stopIfCancelled()) return finishBatch(id);
    if (!pending(st)) continue;
    markStep(st.id, 'running', { runs_total: 1 });
    setProgress(id, { stepId: st.id, label: st.label });
    const p = await probeUrl(st.url);
    saveMeasurement({ batchId: id, stepId: st.id, tool: 'probe', url: st.url, device: '-', network: 'probe', region: st.region, ok: p.ok, metrics: p, error: p.error });
    markStep(st.id, p.ok ? 'done' : 'failed', { runs_done: p.ok ? 1 : 0, runs_failed: p.ok ? 0 : 1, reason: p.error });
  }

  // ---------- CrUX (cached, no load on your site) ----------
  for (const st of steps.crux) {
    if (stopIfCancelled()) return finishBatch(id);
    if (!pending(st)) continue;
    markStep(st.id, 'running');
    setProgress(id, { stepId: st.id, label: st.label });
    try {
      const r = await getCrux(st.url, st.device, s.googleApiKey, s.cruxCacheHours, () => {
        if (usage('crux') >= s.cruxDailyBudget) throw new Error(`Daily CrUX budget used (${s.cruxDailyBudget}/day)`);
      });
      if (!r.data) {
        saveMeasurement({ batchId: id, stepId: st.id, tool: 'crux', url: st.url, device: st.device, network: 'field', region: 'google', ok: false, error: 'No real-user data for this page or its origin' });
        markStep(st.id, 'done', { reason: 'Google has no real-user data for this page or its origin (not enough traffic)', runs_total: 1, runs_done: 1 });
      } else {
        saveMeasurement({ batchId: id, stepId: st.id, tool: 'crux', url: st.url, device: st.device, network: 'field', region: 'google', ok: true,
          metrics: { ...r.data, cached: r.cached, fetchedAt: r.fetchedAt } });
        markStep(st.id, 'done', { reason: r.cached ? `Cached copy from ${r.fetchedAt.slice(0, 16).replace('T', ' ')} UTC` : null, runs_total: 1, runs_done: 1 });
      }
    } catch (e) {
      saveMeasurement({ batchId: id, stepId: st.id, tool: 'crux', url: st.url, device: st.device, network: 'field', region: 'google', ok: false, error: e.message });
      markStep(st.id, 'failed', { reason: e.message, runs_total: 1, runs_failed: 1 });
      L(`CrUX failed: ${e.message}`, 'warn');
    }
  }

  // ---------- PSI (Google's servers load your page) ----------
  for (const st of steps.psi) {
    if (stopIfCancelled()) return finishBatch(id);
    if (!pending(st)) continue;
    if (lowDisk()) return finishBatch(id, diskMsg);
    markStep(st.id, 'running', { runs_total: 1 });
    setProgress(id, { stepId: st.id, label: st.label });
    try {
      const r = await runPsi(st.url, st.device.replace('psi-', ''), s.googleApiKey, s.psiDailyBudget);
      const artifact = writeArtifact(id, `psi-${st.id}`, { metrics: r.metrics, env: r.env, issues: r.issues, profile: r.profile });
      saveMeasurement({ batchId: id, stepId: st.id, tool: 'psi', url: st.url, device: st.device, network: 'psi', region: 'google', ok: r.ok, metrics: r.metrics, env: r.env, artifact, error: r.error });
      markStep(st.id, r.ok ? 'done' : 'failed', { runs_done: r.ok ? 1 : 0, runs_failed: r.ok ? 0 : 1, reason: r.error });
    } catch (e) {
      saveMeasurement({ batchId: id, stepId: st.id, tool: 'psi', url: st.url, device: st.device, network: 'psi', region: 'google', ok: false, error: e.message });
      markStep(st.id, 'failed', { reason: e.message, runs_failed: 1 });
      L(`PSI failed: ${e.message}`, 'warn');
    }
  }

  // ---------- Lighthouse, region by region ----------
  for (const reg of steps.regions) {
    if (stopIfCancelled()) return finishBatch(id);
    if (reg.region) {
      const st = reg.connect;
      markStep(st.id, 'running');
      setProgress(id, { stepId: st.id, label: st.label });
      try {
        if (reg.region.missing) throw new Error('Region is no longer configured in Settings');
        const info = await connectRegion(reg.region, env.localExit?.ip, L);
        const blocked = [];
        for (const url of plan.urls) {
          const reach = await checkReachable(url);
          if (!reach.ok) { blocked.push(url); for (const x of reg.lh.filter((l) => l.url === url)) skip(x, `Not reachable through ${reg.region.id}: ${reach.reason}`); }
        }
        markStep(st.id, blocked.length ? 'partial' : 'done', { reason: `Exit ${info.country || '?'} ${info.city || ''} ${info.ip}`.trim() + (blocked.length ? `; ${blocked.length} page(s) blocked or unreachable` : '') });
        run('INSERT INTO logs(batch_id, ts, level, msg) VALUES (?, ?, ?, ?)', id, now(), 'info', `Region ${reg.region.id} exit: ${JSON.stringify(info)}`);
      } catch (e) {
        markStep(st.id, 'failed', { reason: e.message });
        for (const x of reg.lh) if (pending(x)) skip(x, `Region switch failed: ${e.message}`);
        L(`Region ${reg.region.id} failed: ${e.message}`, 'warn');
      }
    }
    try {
      for (const st of reg.lh) {
        if (stopIfCancelled()) break;
        if (!pending(st)) continue;
        if (lowDisk()) break;
        const origin = originOf(st.url) ?? st.url;
        if (down.has(origin)) { skip(st, down.get(origin)); continue; }
        if (tripped) { skip(st, tripped); continue; }
        const r = await runLighthouseStep(id, st, plan, s, L, streak);
        if (r.down) { down.set(origin, r.down); L(`${origin} stopped answering; its remaining pages in this batch are skipped`, 'warn'); }
        if (r.tripped) { tripped = r.tripped; L(`${tripped}; the remaining Lighthouse steps of this batch are skipped`, 'warn'); }
      }
    } finally {
      if (reg.region && !reg.region.missing) {
        try { await disconnectRegion(reg.region, env.localExit?.ip, L); } catch (e) {
          L(e.message, 'error');
          for (const x of allSteps()) if (pending(x)) skip(x, 'Could not return to the local connection');
          return finishBatch(id, e.message);
        }
      }
    }
    if (ctx.cancelled) return finishBatch(id);
    if (diskMsg) return finishBatch(id, diskMsg);
  }

  // ---------- k6 (always last, always alone) ----------
  if (steps.k6 && pending(steps.k6) && k6Plan) {
    if (stopIfCancelled()) return finishBatch(id);
    if (lowDisk()) return finishBatch(id, diskMsg);
    const st = steps.k6;
    markStep(st.id, 'running', { runs_total: 1 });
    L(`Load test starting: ${k6cfg.profile.type}, peak ${k6Plan.peakVUs} users, about ${Math.ceil(k6Plan.seconds / 60)} min`);
    const started = Date.now();
    const r = await runK6({
      plan: k6Plan, k6Path: s.k6Path, workDir: path.join(DIRS.tmp, `k6-${id}`), control: ctx.control,
      onProgress: (p) => setProgress(id, { stepId: st.id, label: st.label, k6: { ...p, plannedSec: k6Plan.seconds } }),
      onLine: (l) => L(`k6: ${l}`, 'warn'),
    });
    const metrics = r.summary ? { ...r.summary, type: k6cfg.profile.type, peakVUs: k6Plan.peakVUs, plannedSec: k6Plan.seconds, exitCode: r.exitCode, profile: k6cfg.profile, generator: r.generator, peakJourneysPerSec: r.peakThroughput, breakpoint: breakpointResult(normalizeProfile(k6cfg.profile), r.summary) } : null;
    if (metrics) metrics.validity = loadTestValidity(metrics);
    const artifact = metrics ? writeArtifact(id, `k6-${st.id}`, metrics) : null;
    saveMeasurement({ batchId: id, stepId: st.id, tool: 'k6', url: k6cfg.profile.journey?.[0]?.url, device: k6cfg.profile.type, network: '-', region: 'local',
      ok: !!r.summary && !r.error, metrics, env: { k6: env.k6, durationSec: (Date.now() - started) / 1000 }, artifact, error: r.error });
    if (!r.summary) markStep(st.id, ctx.cancelled ? 'cancelled' : 'failed', { reason: r.error || 'No summary produced', runs_failed: 1 });
    else if (r.error) markStep(st.id, ctx.cancelled ? 'cancelled' : 'partial', { reason: r.error, runs_done: 1 });
    else if (metrics.validity.status === 'inconclusive') markStep(st.id, 'partial', { reason: `Inconclusive: ${metrics.validity.reasons[0]}`, runs_done: 1 });
    else markStep(st.id, r.summary.thresholdsPassed ? 'done' : 'partial', { reason: r.summary.thresholdsPassed ? null : 'One or more thresholds failed', runs_done: 1 });
    safeRmSync(path.join(DIRS.tmp, `k6-${id}`));
  }
  return finishBatch(id);
}


/**
 * Runs every run of one test. Resolves { down } when the host stopped answering, so the caller can skip its other pages,
 * or { tripped } when Lighthouse itself keeps failing: 4 failures in a row (the retry policy exhausted twice) while the
 * page answered, spread over at least 2 pages, so one page Lighthouse cannot audit never costs its neighbours.
 */
async function runLighthouseStep(id, st, plan, s, L, streak) {
  const total = plan.runs + (plan.warmup ? 1 : 0);
  markStep(st.id, 'running', { runs_total: total });
  let okRuns = 0, failedRuns = 0, down = null, tripped = null;
  for (let i = 0; i < total && !down && !tripped; i++) {
    if (ctx.cancelled) break;
    const warm = plan.warmup && i === 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      setProgress(id, { stepId: st.id, label: st.label, run: i + 1, of: total, warmup: warm, warmupPlan: !!plan.warmup, attempt });
      const name = `lh-${st.id}-${i}${attempt ? `-retry${attempt}` : ''}`;
      const outPath = path.join(DIRS.artifacts, String(id), `${name}.json.gz`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const r = await runLighthouse({ url: st.url, deviceId: st.device, networkId: st.network, method: plan.method, outPath, chromePath: s.chromePath || undefined, timeoutSec: s.lighthouseTimeoutSec, control: ctx.control });
      saveMeasurement({ batchId: id, stepId: st.id, tool: 'lighthouse', url: st.url, device: st.device, network: st.network, region: st.region,
        runIndex: i, warmup: warm, ok: r.ok, metrics: r.metrics, env: r.env, artifact: fs.existsSync(outPath) ? path.relative(DATA_DIR, outPath) : null, error: r.error });
      if (r.ok) { streak.n = 0; streak.steps.clear(); if (!warm) okRuns++; break; }
      L(`Run ${i + 1}/${total} failed${attempt ? ' again' : ', retrying once'}: ${r.error}`, 'warn');
      if (ctx.cancelled) break;
      // Each failed audit of a dead host costs 20 s or more (150 s if it black-holes), and every page, run and retry
      // would repeat it. Check whether the host still answers before spending more.
      const reach = await checkReachable(st.url);
      if (!reach.ok) { down = `Page stopped answering during the batch (${reach.reason}); remaining runs skipped`; break; }
      if (attempt === 1 && !warm) failedRuns++;
      streak.n++; streak.steps.add(st.id); streak.lastError = r.error;
      if (streak.n >= 4 && streak.steps.size >= 2) { tripped = `Lighthouse failed ${streak.n} times in a row while the page was reachable; check Chrome (${r.error})`; break; }
    }
    run('UPDATE steps SET runs_done = ?, runs_failed = ? WHERE id = ?', okRuns, failedRuns, st.id);
  }
  const status = ctx.cancelled ? 'cancelled' : okRuns === plan.runs ? 'done' : okRuns > 0 ? 'partial' : 'failed';
  markStep(st.id, status, { runs_done: okRuns, runs_failed: failedRuns, reason: down || tripped || (failedRuns ? `${failedRuns} run(s) failed after a retry` : null) });
  return { down, tripped };
}

function finishBatch(id, error = null) {
  // Status reflects the measurements asked for; pre-flight and the network path check are supporting steps. A PSI or CrUX
  // step that was skipped (daily budget used, no API key) is a quota decision, not a failure: with the default budget a
  // frequent plan would otherwise end almost every batch of the day as partial.
  const st = all("SELECT status FROM steps WHERE batch_id = ? AND tool NOT IN ('preflight', 'probe') AND NOT (tool IN ('psi', 'crux') AND status = 'skipped')", id).map((r) => r.status);
  let status;
  if (ctx?.cancelled) status = 'cancelled';
  else if (error && !st.some((x) => x === 'done' || x === 'partial')) status = 'failed';
  else if (st.length && st.every((x) => x === 'done')) status = 'done';
  else if (st.some((x) => x === 'done' || x === 'partial')) status = 'partial';
  else status = 'failed';
  run('UPDATE batches SET status = ?, finished_at = ?, error = COALESCE(?, error), progress = NULL WHERE id = ?', status, now(), error, id);
  log(id, status === 'done' ? 'info' : status === 'failed' ? 'error' : 'warn', `Finished: ${status}`); // a failed batch counts as an error, so it is noticed
  return status;
}
