// Raw run files expire (90 days by default) but the metrics stay. The raw files of batches that belong to a phase (the
// baselines people compare against) must not expire with them.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, get, now, DIRS } from '../../src/db.js';
import { retention } from '../../src/maintenance.js';

const OLD = new Date(Date.now() - 200 * 86400e3).toISOString();
function batchWithFiles(finishedAt) {
  const id = Number(run("INSERT INTO batches(name, kind, trigger, status, config, created_at, finished_at) VALUES ('t', 'audit', 'manual', 'done', '{}', ?, ?)", finishedAt, finishedAt).lastInsertRowid);
  fs.mkdirSync(path.join(DIRS.artifacts, String(id)), { recursive: true });
  fs.writeFileSync(path.join(DIRS.artifacts, String(id), 'lh-1-0.json.gz'), 'x');
  return id;
}
const hasFiles = (id) => fs.existsSync(path.join(DIRS.artifacts, String(id)));

test('retention removes the raw files of old batches, but keeps those of phase batches and of recent batches', async () => {
  const oldPlain = batchWithFiles(OLD), oldInPhase = batchWithFiles(OLD), oldOther = batchWithFiles(OLD), recent = batchWithFiles(now());
  const phase = Number(run("INSERT INTO phases(name, created_at) VALUES ('Baseline', ?)", now()).lastInsertRowid);
  run('INSERT INTO phase_batches VALUES (?, ?)', phase, oldInPhase);
  await retention();
  assert.deepEqual([oldPlain, oldInPhase, oldOther, recent].map(hasFiles), [false, true, false, true]);
  for (const id of [oldPlain, oldInPhase, oldOther, recent]) assert.ok(get('SELECT 1 FROM batches WHERE id = ?', id), 'the batch and its metrics stay');
});
