// The daily backup of a large database must not freeze the server, must be a complete valid copy even while
// the database is being written, and must never replace a good backup with a partial one.
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, run, now } from '../../src/db.js';
import { startServer } from '../helpers/server.js';
import { seedYear } from '../helpers/year-db.js';

let srv, batches, backupFile;
before(async () => {
  seedYear({ db, run, now }, 12000); // about 110 MB
  batches = db.prepare('SELECT COUNT(*) n FROM batches').get().n;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.mkdirSync(path.join(TEST_DATA, 'artifacts', '9999'), { recursive: true });
  for (const n of ['a', 'b']) fs.writeFileSync(path.join(TEST_DATA, 'artifacts', '9999', `${n}.json.gz`), Buffer.alloc(1048576, 1));
  srv = await startServer({ dataDir: TEST_DATA });
});
after(async () => { await srv?.stop(); });

test('backup keeps the server responsive, even with writes during it, and produces a valid complete copy', async () => {
  let stop = false, stall = 0, writes = 0, answered = 0;
  const poll = (async () => { while (!stop) { const t = performance.now(); await srv.api('GET', '/api/health', undefined, { auth: false }); answered++; stall = Math.max(stall, performance.now() - t); await new Promise((r) => setTimeout(r, 10)); } })();
  const writer = (async () => { while (!stop) { await srv.api('PUT', '/api/settings', { psiDailyBudget: 10 + (writes++ % 5) }); } })();
  const t0 = performance.now();
  const r = await srv.api('POST', '/api/backup', {});
  const ms = performance.now() - t0;
  stop = true; await Promise.all([poll, writer]);
  assert.equal(r.status, 200, r.text);
  backupFile = r.json.file;
  console.log(`backup of ${(fs.statSync(path.join(TEST_DATA, 'perfwatch.db')).size / 1048576).toFixed(0)} MB: ${Math.round(ms)} ms, longest freeze ${Math.round(stall)} ms, ${answered} answers and ${writes} writes during it`);
  // A blocking backup (VACUUM INTO) answers about once; an incremental one answers dozens of times. The strict freeze budget
  // lives in test/perf/scale.test.js, which runs alone: this file shares the machine with process-spawning tests, and a
  // wall-clock limit here failed once at 438 ms on contention while the same code measures 75-98 ms alone.
  assert.ok(answered >= 8, `the server answered only ${answered} time(s) during a ${Math.round(ms)} ms backup, so the backup blocked it`);
  assert.ok(stall < 1000, `the server froze for ${Math.round(stall)} ms during the backup`);
  const copy = new DatabaseSync(r.json.file, { readOnly: true });
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(copy.prepare('SELECT COUNT(*) n FROM batches').get().n, batches);
  assert.equal(copy.prepare('SELECT COUNT(*) n FROM measurements').get().n, batches * 8);
  copy.close();
  assert.deepEqual(fs.readdirSync(path.join(TEST_DATA, 'backups')).filter((f) => f.endsWith('.part')), [], 'no temporary file is left behind');
});

test('two requests at once share one backup, and a second backup replaces the first atomically', async () => {
  const [a, b] = await Promise.all([srv.api('POST', '/api/backup', {}), srv.api('POST', '/api/backup', {})]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(a.json.file, b.json.file);
  const files = fs.readdirSync(path.join(TEST_DATA, 'backups'));
  assert.equal(files.filter((f) => /^perfwatch-\d{4}-\d{2}-\d{2}\.db$/.test(f)).length, 1);
  assert.deepEqual(files.filter((f) => f.endsWith('.part')), []);
});

test('the Settings page answers at once; the raw-file size appears when its background measurement finishes', async () => {
  const t0 = performance.now();
  const first = await srv.api('GET', '/api/settings');
  assert.ok(performance.now() - t0 < 500, 'the page must not wait for a scan of the raw files');
  assert.ok(first.json.storage.artifactsMB === null || first.json.storage.artifactsMB >= 1.9);
  let mb = first.json.storage.artifactsMB;
  for (let i = 0; i < 50 && mb == null; i++) { await new Promise((r) => setTimeout(r, 200)); mb = (await srv.api('GET', '/api/settings')).json.storage.artifactsMB; }
  assert.ok(Math.abs(mb - 2) < 0.05, `measured ${mb} MB for two 1 MB files`);
});

test('a restored backup starts a server that serves its history (a backup nobody has restored is only a hope)', async () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(TEST_DATA), 'perfwatch-restore-'));
  fs.copyFileSync(backupFile, path.join(dir, 'perfwatch.db'));
  const restored = await startServer({ dataDir: dir });
  try {
    assert.equal((await restored.api('GET', '/api/status')).status, 200);
    const list = (await restored.api('GET', '/api/batches?limit=3')).json;
    assert.equal(list.length, 3);
    const one = await restored.api('GET', `/api/batches/${list[0].id}`);
    assert.equal(one.status, 200);
    assert.match(one.json.report.markdown, /Performance report|Load test report/, 'a report builds from the restored database');
    assert.equal((await restored.api('GET', '/api/results?days=3650&tool=lighthouse')).status, 200);
  } finally { await restored.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
