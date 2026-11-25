// Schema upgrades. Each case builds an old database first, then opens it with the current code
// in a separate process (db.js migrates at import time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DB_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'db.js');

function oldDb(version, setup = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-mig-'));
  const db = new DatabaseSync(path.join(dir, 'perfwatch.db'));
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '${version}');`);
  setup(db);
  db.close();
  return dir;
}
function open(dir) {
  const code = `const m = await import(${JSON.stringify(new URL(`file:///${DB_JS.replace(/\\/g, '/')}`).href)});
    console.log(JSON.stringify({ v: m.getMeta('schema_version'), s: m.getSettings(), raw: m.all('SELECT key FROM settings').map((r) => r.key) }));`;
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { env: { ...process.env, PERFWATCH_DATA: dir }, encoding: 'utf8' });
}

test('v1 → v2 moves executables to local-config.json, keeps other settings, backs up first', () => {
  const dir = oldDb(1, (db) => {
    const ins = db.prepare('INSERT INTO settings VALUES (?, ?)');
    ins.run('k6Path', JSON.stringify('/opt/k6'));
    ins.run('regions', JSON.stringify([{ id: 'vpn-nl', connect: 'vpn up', country: 'NL' }]));
    ins.run('psiDailyBudget', '7');
  });
  const r = open(dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.v, '5');
  assert.equal(out.s.k6Path, '/opt/k6');
  assert.equal(out.s.regions[0].id, 'vpn-nl');
  assert.equal(out.s.psiDailyBudget, 7);
  assert.deepEqual(out.raw, ['psiDailyBudget']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'local-config.json'), 'utf8')).k6Path, '/opt/k6');
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('pre-migration-v1-')));
  // Opening again is a no-op.
  const again = open(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /upgraded/);
});

test('a fresh database ends up at the current version without a backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-mig-'));
  const r = open(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).v, '5');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), []);
});

test('a database from a newer PerfWatch is refused', () => {
  const r = open(oldDb(99));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /schema version 99/);
});

test('v2 → v3 adds the time index to a database that already holds data, and keeps the data', () => {
  const dir = oldDb(2, (db) => {
    db.exec("CREATE TABLE batches (id INTEGER PRIMARY KEY, plan_id INTEGER, profile_id INTEGER, name TEXT, kind TEXT NOT NULL, trigger TEXT NOT NULL, slot_id TEXT UNIQUE, status TEXT NOT NULL, config TEXT NOT NULL, env TEXT, progress TEXT, error TEXT, source TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT)");
    db.exec("CREATE TABLE measurements (id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL, step_id INTEGER, tool TEXT NOT NULL, url TEXT, device TEXT, network TEXT, region TEXT, run_index INTEGER, warmup INTEGER DEFAULT 0, ok INTEGER NOT NULL, metrics TEXT, env TEXT, artifact TEXT, error TEXT, created_at TEXT NOT NULL)");
    db.exec("INSERT INTO batches(kind, trigger, status, config, created_at) VALUES ('audit', 'manual', 'done', '{}', '2026-01-01T00:00:00Z')");
    db.exec("INSERT INTO measurements(batch_id, tool, ok, created_at) VALUES (1, 'lighthouse', 1, '2026-01-01T00:00:00Z')");
  });
  const r = open(dir);
  assert.equal(r.status, 0, r.stderr);
  const check = new DatabaseSync(path.join(dir, 'perfwatch.db'));
  assert.ok(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_meas_tool_time'").get());
  assert.equal(check.prepare('SELECT COUNT(*) n FROM measurements').get().n, 1);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('pre-migration-v2-')), 'a backup is taken before upgrading data');
  const plan = check.prepare("EXPLAIN QUERY PLAN SELECT m.id FROM measurements m WHERE m.tool = 'lighthouse' AND m.created_at >= '2026-01-01'").all().map((x) => x.detail).join(' ');
  assert.match(plan, /idx_meas_tool_time/);
});

test('v3 → v4 gives load tests a schedule column and keeps the saved load tests', () => {
  const dir = oldDb(3, (db) => {
    db.exec('CREATE TABLE k6_profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, created_at TEXT, updated_at TEXT)');
    db.exec("INSERT INTO k6_profiles(name, config) VALUES ('Smoke', '{\"type\":\"smoke\"}'); INSERT INTO settings VALUES ('psiDailyBudget', '7')");
  });
  const r = open(dir);
  assert.equal(r.status, 0, r.stderr);
  const check = new DatabaseSync(path.join(dir, 'perfwatch.db'));
  assert.ok(check.prepare('PRAGMA table_info(k6_profiles)').all().some((c) => c.name === 'schedule'));
  assert.deepEqual(check.prepare('SELECT name, schedule FROM k6_profiles').all().map((r) => [r.name, r.schedule]), [['Smoke', null]]);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('pre-migration-v3-')));
});

test('v4 → v5 adds the baseline mark to phases; existing phases are not baselines', () => {
  const dir = oldDb(4, (db) => {
    db.exec('CREATE TABLE phases (id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT, created_at TEXT)');
    db.exec("INSERT INTO phases(name) VALUES ('Before the redesign'); INSERT INTO settings VALUES ('psiDailyBudget', '7')");
  });
  const r = open(dir);
  assert.equal(r.status, 0, r.stderr);
  const check = new DatabaseSync(path.join(dir, 'perfwatch.db'));
  assert.deepEqual(check.prepare('SELECT name, is_baseline FROM phases').all().map((x) => [x.name, x.is_baseline]), [['Before the redesign', 0]]);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('pre-migration-v4-')));
});
