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
  assert.equal(out.v, '2');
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
  assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).v, '2');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), []);
});

test('a database from a newer PerfWatch is refused', () => {
  const r = open(oldDb(99));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /schema version 99/);
});
