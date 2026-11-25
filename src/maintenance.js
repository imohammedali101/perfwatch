import fs from 'node:fs';
import path from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import { db, all, get, run, tx, now, log, getSettings, freeDiskMB, DIRS, DATA_DIR, DB_PATH } from './db.js';
import { safeRmSync } from './util.js';
import { FINAL_STATUSES } from './presets.js';

const yieldToServer = () => new Promise((r) => setImmediate(r));

let backupRunning = null;
/**
 * Writes today's backup with SQLite's incremental backup API: it copies a few hundred pages at a time and lets the
 * server answer requests in between. (VACUUM INTO froze the whole server while it ran: 1.6 s at a year of history.)
 * The copy is written under a temporary name and moved into place only when complete, so an interrupted backup
 * never replaces a good one. A second request while one is running shares it.
 */
export function backupNow() {
  backupRunning ??= (async () => {
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(DIRS.backups, `perfwatch-${day}.db`), part = `${file}.part`;
    try {
      safeRmSync(part);
      await sqliteBackup(db, part, { rate: 256 });
      fs.renameSync(part, file); // replaces yesterday's copy of the same day in one step: no moment without a backup
    } catch (e) { safeRmSync(part); throw e; } finally { backupRunning = null; }
    const keep = getSettings().backupKeep;
    const files = fs.readdirSync(DIRS.backups).filter((f) => /^perfwatch-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) safeRmSync(path.join(DIRS.backups, f));
    return file;
  })();
  return backupRunning;
}

async function backupIfDue() {
  const day = new Date().toISOString().slice(0, 10);
  if (!fs.existsSync(path.join(DIRS.backups, `perfwatch-${day}.db`))) {
    try { log(null, 'info', `Daily backup written: ${await backupNow()}`); } catch (e) { log(null, 'error', `Backup failed: ${e.message}`); }
  }
}

// Metrics stay forever. Only bulky raw files and old logs expire.
// Looks only at batch folders that still exist (not at every batch in history) and yields to the server regularly,
// so a long history cannot freeze it (the old version checked 26,000 folders in one go).
export async function retention() {
  const s = getSettings();
  const cutoff = new Date(Date.now() - s.retentionDays * 86400e3).toISOString();
  const dirs = (await fs.promises.readdir(DIRS.artifacts)).filter((n) => /^\d+$/.test(n));
  const finishedAt = db.prepare('SELECT finished_at FROM batches WHERE id = ?');
  // The raw files of batches that belong to a phase are the evidence behind a baseline: they are not expired with the rest.
  const inPhase = new Set(all('SELECT DISTINCT batch_id FROM phase_batches').map((r) => r.batch_id));
  let removed = 0, sliceStart = performance.now();
  for (let i = 0; i < dirs.length; i++) {
    // Yield by time, not by count, and remove folders asynchronously: on a slow disk (or with a virus scanner watching the
    // folder) a synchronous removal can block for hundreds of milliseconds, and the whole server waits with it.
    if (performance.now() - sliceStart > 15) { await yieldToServer(); sliceStart = performance.now(); }
    const b = finishedAt.get(Number(dirs[i]));
    if (b?.finished_at && b.finished_at < cutoff && !inPhase.has(Number(dirs[i]))
      && await fs.promises.rm(path.join(DIRS.artifacts, dirs[i]), { recursive: true, force: true }).then(() => true, () => false)) removed++;
  }
  if (removed) log(null, 'info', `Retention: removed raw files for ${removed} batches older than ${s.retentionDays} days (metrics kept; batches in a phase keep theirs)`);
  run('DELETE FROM logs WHERE ts < ?', new Date(Date.now() - s.logRetentionDays * 86400e3).toISOString());
  for (const name of fs.readdirSync(DIRS.tmp)) {
    const p = path.join(DIRS.tmp, name);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 6 * 3600e3 && name !== 'chrome-pids.json') safeRmSync(p); } catch { /* ignore */ }
  }
}

export function startMaintenance() {
  const job = async () => { try { await backupIfDue(); await retention(); } catch (e) { log(null, 'error', `Maintenance failed: ${e.message}`); } };
  setTimeout(job, 10000);
  setTimeout(artifactsMB, 3000);
  setInterval(job, 6 * 3600e3);
}

// Size of the raw-file folder: tens of thousands of files after a few months (3.4 s to count 26,000). It is measured in
// the background with asynchronous file calls, and the Settings page shows the last measurement at once instead of
// waiting: null until the first measurement finishes.
let sizeCache = { at: 0, mb: null }, sizeScan = null;
function artifactsMB() {
  if (Date.now() - sizeCache.at > 5 * 60000) {
    sizeScan ??= (async () => {
      let bytes = 0;
      const walk = async (d) => {
        let entries; try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
        const sizes = await Promise.all(entries.filter((e) => !e.isDirectory()).map((e) => fs.promises.stat(path.join(d, e.name)).then((st) => st.size, () => 0)));
        bytes += sizes.reduce((x, y) => x + y, 0);
        for (const e of entries) if (e.isDirectory()) await walk(path.join(d, e.name));
      };
      try { await walk(DIRS.artifacts); sizeCache = { at: Date.now(), mb: bytes / 1048576 }; } catch { /* keep the last value */ } finally { sizeScan = null; }
    })();
  }
  return sizeCache.mb;
}

export function storageInfo() {
  const size = (f) => (fs.existsSync(f) ? fs.statSync(f).size / 1048576 : 0);
  const dbMB = size(DB_PATH) + size(`${DB_PATH}-wal`);
  const freeMB = freeDiskMB();
  const backups = fs.readdirSync(DIRS.backups).filter((f) => f.endsWith('.db')).sort();
  return { dataDir: DATA_DIR, dbMB, artifactsMB: artifactsMB(), freeMB, backups };
}

// An imported batch is a finished record. It must never land in a state the runner acts on
// ('queued' would be executed, 'running' would show as live), so statuses are whitelisted.
const MAX_ROWS = 100000;
const str = (v, max = 2000) => (v == null ? null : String(v).slice(0, max));
const intOr = (v, d = 0) => (Number.isInteger(v) ? v : d);
const ts = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

/** Imports a bundle from a remote agent. Duplicate bundles are ignored. A bad bundle is a 400; any other error is a real failure. */
export function importBundle(bundle) {
  const invalid = (message) => Object.assign(new Error(message), { status: 400, expected: true });
  if (bundle?.format !== 'perfwatch-bundle' || bundle.version !== 1) throw invalid('This file is not a PerfWatch result bundle (version 1).');
  const b = bundle.batch;
  if (!b || typeof b !== 'object' || !Array.isArray(bundle.measurements) || !Array.isArray(bundle.steps)) throw invalid('Bundle is missing its batch, steps or measurements.');
  if (bundle.measurements.length > MAX_ROWS || bundle.steps.length > MAX_ROWS) throw invalid(`Bundle is too large (more than ${MAX_ROWS} rows).`);
  if (!['audit', 'load'].includes(b.kind ?? 'audit')) throw invalid('Bundle has an unknown batch kind.');
  // Without an id every such bundle would share the slot "import:undefined", and all but the first would be dropped as duplicates.
  if (typeof bundle.bundleId !== 'string' || !bundle.bundleId.trim()) throw invalid('Bundle has no id (bundleId), so it could not be told apart from another one.');
  const slot = `import:${String(bundle.bundleId).slice(0, 180)}`;
  return tx(() => {
    const exists = get('SELECT id FROM batches WHERE slot_id = ?', slot);
    if (exists) return { id: exists.id, duplicate: true };
    const r = run(`INSERT INTO batches(name, kind, trigger, slot_id, status, config, env, error, source, created_at, started_at, finished_at)
      VALUES (?, ?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?)`, `${str(b.name, 80) || 'Remote agent'} (imported)`, b.kind || 'audit', slot, FINAL_STATUSES.includes(b.status) ? b.status : 'failed',
      JSON.stringify(b.config || {}), JSON.stringify(b.env || {}), str(b.error, 500), str(bundle.bundleId, 200), ts(b.created_at) || now(), ts(b.started_at), ts(b.finished_at) || now());
    const batchId = Number(r.lastInsertRowid);
    const stepMap = new Map();
    for (const st of bundle.steps) {
      const sr = run(`INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done, runs_failed, reason, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, batchId, intOr(st.seq), str(st.tool, 20) || 'unknown', str(st.label, 300) || '', str(st.url), str(st.device, 60), str(st.network, 60), str(st.region, 60),
        FINAL_STATUSES.includes(st.status) ? st.status : 'failed', intOr(st.runs_total), intOr(st.runs_done), intOr(st.runs_failed), str(st.reason, 500), ts(st.started_at), ts(st.finished_at));
      stepMap.set(st.id, Number(sr.lastInsertRowid));
    }
    for (const m of bundle.measurements) {
      run(`INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, artifact, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`, batchId, stepMap.get(m.step_id) ?? null, str(m.tool, 20) || 'unknown', str(m.url), str(m.device, 60), str(m.network, 60), str(m.region, 60),
        intOr(m.run_index), m.warmup ? 1 : 0, m.ok ? 1 : 0, JSON.stringify(m.metrics ?? null), JSON.stringify(m.env ?? null), str(m.error, 500), ts(m.created_at) || now());
    }
    return { id: batchId, duplicate: false, measurements: bundle.measurements.length };
  });
}
