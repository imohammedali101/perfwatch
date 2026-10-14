import fs from 'node:fs';
import path from 'node:path';
import { db, all, run, tx, now, log, getSettings, DIRS, DATA_DIR, DB_PATH } from './db.js';
import { safeRmSync } from './util.js';

export function backupNow() {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(DIRS.backups, `perfwatch-${day}.db`);
  fs.rmSync(file, { force: true });
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const keep = getSettings().backupKeep;
  const files = fs.readdirSync(DIRS.backups).filter((f) => /^perfwatch-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) safeRmSync(path.join(DIRS.backups, f));
  return file;
}

function backupIfDue() {
  const day = new Date().toISOString().slice(0, 10);
  if (!fs.existsSync(path.join(DIRS.backups, `perfwatch-${day}.db`))) {
    try { log(null, 'info', `Daily backup written: ${backupNow()}`); } catch (e) { log(null, 'error', `Backup failed: ${e.message}`); }
  }
}

// Metrics stay forever. Only bulky raw files and old logs expire.
function retention() {
  const s = getSettings();
  const cutoff = new Date(Date.now() - s.retentionDays * 86400e3).toISOString();
  const old = all("SELECT id FROM batches WHERE finished_at IS NOT NULL AND finished_at < ?", cutoff);
  let removed = 0;
  for (const b of old) {
    const dir = path.join(DIRS.artifacts, String(b.id));
    if (fs.existsSync(dir) && safeRmSync(dir)) removed++;
  }
  if (removed) log(null, 'info', `Retention: removed raw files for ${removed} batches older than ${s.retentionDays} days (metrics kept)`);
  run('DELETE FROM logs WHERE ts < ?', new Date(Date.now() - s.logRetentionDays * 86400e3).toISOString());
  for (const name of fs.readdirSync(DIRS.tmp)) {
    const p = path.join(DIRS.tmp, name);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 6 * 3600e3 && name !== 'chrome-pids.json') safeRmSync(p); } catch { /* ignore */ }
  }
}

export function startMaintenance() {
  const job = () => { try { backupIfDue(); retention(); } catch (e) { log(null, 'error', `Maintenance failed: ${e.message}`); } };
  setTimeout(job, 10000);
  setInterval(job, 6 * 3600e3);
}

export function storageInfo() {
  let artifactsMB = 0;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else artifactsMB += fs.statSync(p).size / 1048576; } };
  try { walk(DIRS.artifacts); } catch { /* empty */ }
  const size = (f) => (fs.existsSync(f) ? fs.statSync(f).size / 1048576 : 0);
  const dbMB = size(DB_PATH) + size(`${DB_PATH}-wal`);
  let freeMB = null;
  try { const st = fs.statfsSync(DATA_DIR); freeMB = (st.bavail * st.bsize) / 1048576; } catch { /* unsupported */ }
  const backups = fs.readdirSync(DIRS.backups).filter((f) => f.endsWith('.db')).sort();
  return { dataDir: DATA_DIR, dbMB, artifactsMB, freeMB, backups };
}

// An imported batch is a finished record. It must never land in a state the runner acts on
// ('queued' would be executed, 'running' would show as live), so statuses are whitelisted.
const FINAL_BATCH = ['done', 'partial', 'failed', 'interrupted', 'cancelled', 'skipped'];
const FINAL_STEP = ['done', 'partial', 'failed', 'interrupted', 'cancelled', 'skipped'];
const MAX_ROWS = 100000;
const str = (v, max = 2000) => (v == null ? null : String(v).slice(0, max));
const intOr = (v, d = 0) => (Number.isInteger(v) ? v : d);
const ts = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

/** Imports a bundle from a remote agent. Duplicate bundles are ignored. */
export function importBundle(bundle) {
  if (bundle?.format !== 'perfwatch-bundle' || bundle.version !== 1) throw new Error('This file is not a PerfWatch result bundle (version 1).');
  const b = bundle.batch;
  if (!b || typeof b !== 'object' || !Array.isArray(bundle.measurements) || !Array.isArray(bundle.steps)) throw new Error('Bundle is missing its batch, steps or measurements.');
  if (bundle.measurements.length > MAX_ROWS || bundle.steps.length > MAX_ROWS) throw new Error(`Bundle is too large (more than ${MAX_ROWS} rows).`);
  if (!['audit', 'load'].includes(b.kind ?? 'audit')) throw new Error('Bundle has an unknown batch kind.');
  const slot = `import:${String(bundle.bundleId).slice(0, 180)}`;
  return tx(() => {
    const exists = db.prepare('SELECT id FROM batches WHERE slot_id = ?').get(slot);
    if (exists) return { id: exists.id, duplicate: true };
    const r = db.prepare(`INSERT INTO batches(name, kind, trigger, slot_id, status, config, env, error, source, created_at, started_at, finished_at)
      VALUES (?, ?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`${str(b.name, 80) || 'Remote agent'} (imported)`, b.kind || 'audit', slot, FINAL_BATCH.includes(b.status) ? b.status : 'failed',
      JSON.stringify(b.config || {}), JSON.stringify(b.env || {}), str(b.error, 500), str(bundle.bundleId, 200), ts(b.created_at) || now(), ts(b.started_at), ts(b.finished_at) || now());
    const batchId = Number(r.lastInsertRowid);
    const stepMap = new Map();
    for (const st of bundle.steps) {
      const sr = db.prepare(`INSERT INTO steps(batch_id, seq, tool, label, url, device, network, region, status, runs_total, runs_done, runs_failed, reason, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(batchId, intOr(st.seq), str(st.tool, 20) || 'unknown', str(st.label, 300) || '', str(st.url), str(st.device, 60), str(st.network, 60), str(st.region, 60),
        FINAL_STEP.includes(st.status) ? st.status : 'failed', intOr(st.runs_total), intOr(st.runs_done), intOr(st.runs_failed), str(st.reason, 500), ts(st.started_at), ts(st.finished_at));
      stepMap.set(st.id, Number(sr.lastInsertRowid));
    }
    for (const m of bundle.measurements) {
      db.prepare(`INSERT INTO measurements(batch_id, step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, artifact, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(batchId, stepMap.get(m.step_id) ?? null, str(m.tool, 20) || 'unknown', str(m.url), str(m.device, 60), str(m.network, 60), str(m.region, 60),
        intOr(m.run_index), m.warmup ? 1 : 0, m.ok ? 1 : 0, JSON.stringify(m.metrics ?? null), JSON.stringify(m.env ?? null), str(m.error, 500), ts(m.created_at) || now());
    }
    return { id: batchId, duplicate: false, measurements: bundle.measurements.length };
  });
}
