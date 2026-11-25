// SQLite storage using Node's built-in driver (no native build step).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { parse } from './util.js';
export { parse };

// A worker thread (large reports) only reads: it opens its own read-only connection and leaves the folders, the schema and
// the migrations to the main thread, which has always run before it.
const READ_ONLY = !isMainThread;

export const DATA_DIR = path.resolve(process.env.PERFWATCH_DATA || 'data');
export const DIRS = {
  artifacts: path.join(DATA_DIR, 'artifacts'),
  backups: path.join(DATA_DIR, 'backups'),
  tmp: path.join(DATA_DIR, 'tmp'),
};
if (!READ_ONLY) for (const d of [DATA_DIR, ...Object.values(DIRS)]) fs.mkdirSync(d, { recursive: true });

export const DB_PATH = path.join(DATA_DIR, 'perfwatch.db');
export const db = new DatabaseSync(DB_PATH, READ_ONLY ? { readOnly: true } : {});
db.exec(READ_ONLY ? 'PRAGMA busy_timeout = 5000;' : `PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;`);

// The CREATE statements below are the version 1 schema and never change. Later versions are
// reached through MIGRATIONS, so new and old databases end up identical.
export const SCHEMA_VERSION = 5;

if (!READ_ONLY) db.exec(`
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, schedule TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS k6_profiles (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY, plan_id INTEGER, profile_id INTEGER, name TEXT, kind TEXT NOT NULL,
  trigger TEXT NOT NULL, slot_id TEXT UNIQUE, status TEXT NOT NULL, config TEXT NOT NULL,
  env TEXT, progress TEXT, error TEXT, source TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
CREATE INDEX IF NOT EXISTS idx_batches_status ON batches(status);
CREATE INDEX IF NOT EXISTS idx_batches_plan ON batches(plan_id);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, tool TEXT NOT NULL, label TEXT NOT NULL, url TEXT, device TEXT, network TEXT,
  region TEXT, status TEXT NOT NULL, runs_total INTEGER DEFAULT 0, runs_done INTEGER DEFAULT 0,
  runs_failed INTEGER DEFAULT 0, reason TEXT, started_at TEXT, finished_at TEXT);
CREATE INDEX IF NOT EXISTS idx_steps_batch ON steps(batch_id);
CREATE TABLE IF NOT EXISTS measurements (
  id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  step_id INTEGER, tool TEXT NOT NULL, url TEXT, device TEXT, network TEXT, region TEXT,
  run_index INTEGER, warmup INTEGER DEFAULT 0, ok INTEGER NOT NULL, metrics TEXT, env TEXT,
  artifact TEXT, error TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_meas_batch ON measurements(batch_id);
CREATE INDEX IF NOT EXISTS idx_meas_group ON measurements(tool, url, device, network, region);
CREATE TABLE IF NOT EXISTS phases (id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS phase_batches (
  phase_id INTEGER NOT NULL REFERENCES phases(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  PRIMARY KEY (phase_id, batch_id));
CREATE TABLE IF NOT EXISTS api_usage (day TEXT NOT NULL, api TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, api));
CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, batch_id INTEGER, ts TEXT NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_logs_batch ON logs(batch_id);
`);
if (!READ_ONLY) db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('schema_version', '1');

// ---------- local config (executables; never editable from the browser) ----------
// Anything that makes PerfWatch start a program lives in this file, so a browser session
// (even one with the access token) cannot make the machine run arbitrary commands.
export const LOCAL_CONFIG_PATH = path.join(DATA_DIR, 'local-config.json');
export const LOCAL_KEYS = ['chromePath', 'k6Path', 'regions'];
let localCache = { mtime: -1, value: {} };
export function getLocalConfig() {
  let st = null;
  try { st = fs.statSync(LOCAL_CONFIG_PATH); } catch { /* no file */ }
  if (!st) return {};
  if (st.mtimeMs !== localCache.mtime) {
    let value = {};
    try { value = JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8')); } catch (e) { console.error(`Ignoring ${LOCAL_CONFIG_PATH}: ${e.message}`); }
    localCache = { mtime: st.mtimeMs, value: value && typeof value === 'object' ? value : {} };
  }
  return localCache.value;
}
export function writeLocalConfig(patch) {
  const next = { ...getLocalConfig(), ...patch };
  const tmp = `${LOCAL_CONFIG_PATH}.tmp`; // written whole, then renamed over the old file: a crash cannot leave half a config
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, LOCAL_CONFIG_PATH);
  localCache = { mtime: -1, value: {} };
  return next;
}

// ---------- migrations ----------
const MIGRATIONS = [
  {
    version: 2,
    name: 'Move Chrome/k6 paths and VPN commands from the settings table to local-config.json',
    up() {
      const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN ('chromePath', 'k6Path', 'regions')`).all();
      const moved = {};
      for (const r of rows) { try { moved[r.key] = JSON.parse(r.value); } catch { /* skip */ } }
      if (Object.keys(moved).length && !fs.existsSync(LOCAL_CONFIG_PATH)) writeLocalConfig(moved);
      db.exec(`DELETE FROM settings WHERE key IN ('chromePath', 'k6Path', 'regions')`);
    },
  },
  {
    version: 3,
    name: 'Index measurements by tool and time, so a period is a range scan instead of a scan of all history',
    up() {
      // Covering for the Results page filters and its option list. Measured on a year of 15-minute batches (280,000 rows).
      db.exec('CREATE INDEX IF NOT EXISTS idx_meas_tool_time ON measurements(tool, created_at, url, device, network, region)');
    },
  },
  {
    version: 4,
    name: 'Load tests can run on their own schedule',
    up() { db.exec('ALTER TABLE k6_profiles ADD COLUMN schedule TEXT'); }, // NULL = manual only
  },
  {
    version: 5,
    name: 'A phase can be marked as the known-good baseline that batch reports are also judged against',
    up() { db.exec('ALTER TABLE phases ADD COLUMN is_baseline INTEGER NOT NULL DEFAULT 0'); },
  },
];

function migrate() {
  const current = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value || 1);
  if (current > SCHEMA_VERSION) {
    throw new Error(`This database is schema version ${current}, but this copy of PerfWatch only knows version ${SCHEMA_VERSION}. Update PerfWatch, or restore a backup from ${DIRS.backups}.`);
  }
  const pending = MIGRATIONS.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  if (!pending.length) return;
  const hasData = db.prepare('SELECT 1 FROM batches LIMIT 1').get() || db.prepare('SELECT 1 FROM settings LIMIT 1').get();
  if (hasData) {
    const file = path.join(DIRS.backups, `pre-migration-v${current}-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    console.log(`Database backed up to ${file} before upgrading.`);
  }
  for (const m of pending) {
    try {
      tx(() => { m.up(); db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(m.version)); });
      if (hasData) console.log(`Database upgraded to version ${m.version}: ${m.name}`);
    } catch (e) {
      throw new Error(`Database upgrade to version ${m.version} failed and was rolled back: ${e.message}`);
    }
  }
}
if (!READ_ONLY) migrate();

/** Free space in the data folder in MB, or null when the platform cannot say. */
export function freeDiskMB() {
  try { const st = fs.statfsSync(DATA_DIR); return (st.bavail * st.bsize) / 1048576; } catch { return null; }
}

// ---------- query helpers ----------
// Prepared statements are reused. Some SQL text varies (IN lists sized by batch count, LIMIT n),
// so the cache is capped to keep memory bounded on long-running installs; least recently used go first.
const cache = new Map();
const CACHE_MAX = 200;
export const stmt = (sql) => {
  let s = cache.get(sql);
  if (s) { cache.delete(sql); cache.set(sql, s); return s; }
  s = db.prepare(sql);
  cache.set(sql, s);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return s;
};
export const stmtCacheSize = () => cache.size;
// Statements executed so far; /api/diagnostics shows it, so the cost of a request can be measured as a difference.
export const sqlStats = { calls: 0 };
export const all = (sql, ...p) => { sqlStats.calls++; return stmt(sql).all(...p); };
export const get = (sql, ...p) => { sqlStats.calls++; return stmt(sql).get(...p); };
export const run = (sql, ...p) => { sqlStats.calls++; return stmt(sql).run(...p); };

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const now = () => new Date().toISOString();

export function getMeta(key) { return get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null; }

// ---------- settings ----------
export const DEFAULT_SETTINGS = {
  googleApiKey: '',
  psiDailyBudget: 20,
  cruxDailyBudget: 200,
  cruxCacheHours: 24,
  chromePath: '',
  lighthouseTimeoutSec: 150,
  k6Path: 'k6',
  k6MaxVUs: 200,
  k6MaxDurationMin: 30,
  k6MaxRps: 500,
  regions: [],
  retentionDays: 90,
  logRetentionDays: 30,
  backupKeep: 7,
  minFreeDiskMB: 500,
  unstableCvPct: 10,
  defaultTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  paused: false,
};

export function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of all('SELECT key, value FROM settings')) {
    if (r.key in DEFAULT_SETTINGS) out[r.key] = parse(r.value, DEFAULT_SETTINGS[r.key]);
  }
  if (process.env.GOOGLE_API_KEY) out.googleApiKey = process.env.GOOGLE_API_KEY;
  const local = getLocalConfig();
  for (const k of LOCAL_KEYS) if (local[k] !== undefined) out[k] = local[k];
  out.regions = normalizeRegions(out.regions);
  if (process.env.PERFWATCH_CHROME_PATH) out.chromePath = process.env.PERFWATCH_CHROME_PATH;
  if (process.env.PERFWATCH_K6_PATH) out.k6Path = process.env.PERFWATCH_K6_PATH;
  return out;
}

/** Validates regions from local-config.json; invalid entries are dropped with a console warning. */
function normalizeRegions(list) {
  if (!Array.isArray(list)) return [];
  const ids = new Set();
  return list.flatMap((r) => {
    const id = String(r?.id || '').trim().toLowerCase();
    const why = !/^[a-z0-9-]{2,30}$/.test(id) || ['local', 'google'].includes(id) ? 'id must be 2–30 lowercase letters, digits or dashes, and not "local" or "google"'
      : ids.has(id) ? 'id is used twice' : !String(r.connect || '').trim() ? 'it needs a connect command' : null;
    if (why) { console.error(`Ignoring region "${id}" in ${LOCAL_CONFIG_PATH}: ${why}`); return []; }
    ids.add(id);
    return [{ id, label: String(r.label || id).slice(0, 60), country: String(r.country || '').trim().toUpperCase().slice(0, 2), connect: String(r.connect).trim(),
      disconnect: String(r.disconnect || '').trim(), settleSec: Math.min(120, Math.max(0, Number(r.settleSec ?? 8) || 0)), timeoutSec: Math.min(600, Math.max(10, Number(r.timeoutSec ?? 90) || 90)) }];
  });
}

/** Saves settings. Executable settings (LOCAL_KEYS) are ignored here; they live in local-config.json. */
export function saveSettings(patch) {
  tx(() => {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_SETTINGS) || LOCAL_KEYS.includes(k)) continue;
      run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
    }
  });
}

// ---------- logs & quota ----------
// Error timestamps from the last 24 hours, so the dashboard and /api/health can show that errors happened.
const errorTimes = [];
export function errorStats() {
  const cutoff = Date.now() - 86400e3;
  while (errorTimes.length && errorTimes[0] < cutoff) errorTimes.shift();
  return { errors24h: errorTimes.length, lastErrorAt: errorTimes.length ? new Date(errorTimes[errorTimes.length - 1]).toISOString() : null };
}

export function log(batchId, level, msg) {
  if (level === 'error') { errorTimes.push(Date.now()); if (errorTimes.length > 10000) errorTimes.shift(); }
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${batchId ? `#${batchId} ` : ''}${msg}`;
  if (level === 'error') console.error(line); else console.log(line);
  try { run('INSERT INTO logs(batch_id, ts, level, msg) VALUES (?, ?, ?, ?)', batchId ?? null, now(), level, String(msg).slice(0, 2000)); } catch { /* logging must never break a run */ }
}

const today = () => new Date().toISOString().slice(0, 10);
export function usage(api) { return get('SELECT count FROM api_usage WHERE day = ? AND api = ?', today(), api)?.count ?? 0; }
export function addUsage(api) {
  run('INSERT INTO api_usage(day, api, count) VALUES (?, ?, 1) ON CONFLICT(day, api) DO UPDATE SET count = count + 1', today(), api);
}
