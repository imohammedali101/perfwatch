// A batch judged against the known-good baseline phase as well as the rolling reference.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, now, get, all } from '../../src/db.js';
import { buildReport, reportRuns } from '../../src/reports.js';
import { seedBatch } from '../helpers/seed.js';

const lcps = (centre, shift = 0) => [0, 10, -10, 5, -5].map((v) => centre + v + shift);
const phaseOf = (name, ids, baseline = true) => {
  const id = Number(run('INSERT INTO phases(name, description, created_at, is_baseline) VALUES (?, ?, ?, ?)', name, '', now(), baseline ? 1 : 0).lastInsertRowid);
  for (const b of ids) run('INSERT INTO phase_batches(phase_id, batch_id) VALUES (?, ?)', id, b);
  return id;
};
const lcpRow = (b) => b.tests[0].rows.find((r) => r.id === 'lcp');

test('without a baseline the report has none', () => {
  const b = seedBatch(lcps(2000));
  assert.equal(buildReport('batch', b).json.baseline, null);
  assert.doesNotMatch(buildReport('batch', b).markdown, /Against the baseline/);
});

test('a baseline of fewer than 4 batches is reported as unusable, with no verdict', () => {
  const base = [0, 30, -20].map((o) => seedBatch(lcps(2000, o)));
  const pid = phaseOf('Thin', base);
  const r = buildReport('batch', seedBatch(lcps(2600)));
  assert.match(r.json.baseline.note, /has 3 batches; at least 4 are needed/);
  assert.equal(r.json.baseline.tests.length, 0);
  run('DELETE FROM phases WHERE id = ?', pid);
});

test('a slow decline that the rolling reference accepts is caught against the baseline', () => {
  const base = [0, 30, -20, 15, -35].map((o) => seedBatch(lcps(2000, o)));
  const pid = phaseOf('Known good', base);
  const drifted = Array.from({ length: 12 }, (_, i) => seedBatch(lcps(2400, [0, 10, -10, 5, -5, 8, -8, 3, -3, 6, -6, 2][i])));
  const latest = seedBatch(lcps(2400, 4));
  const r = buildReport('batch', latest);
  assert.equal(lcpRow(r.json.comparison).assessment, 'Within noise', 'against its neighbours the batch looks normal');
  const bl = r.json.baseline;
  assert.equal(bl.phase.name, 'Known good');
  assert.equal(lcpRow(bl).assessment, 'Worse');
  assert.equal(lcpRow(bl).k, 5);
  assert.ok(lcpRow(bl).drift > 300 && lcpRow(bl).driftPct > 15, JSON.stringify(lcpRow(bl)));
  assert.equal(bl.label, 'Worse than baseline');
  assert.match(r.markdown, /#### Against the baseline "Known good"/);
  assert.match(r.markdown, /\*\*Gradual decline:\*\*/);
  // a batch that matches the baseline reads as close to it
  const fine = buildReport('batch', seedBatch(lcps(2005))).json.baseline;
  assert.equal(lcpRow(fine).assessment, 'Within noise');
  assert.equal(fine.label, 'Close to baseline');
  // the run count the server uses to pick inline or worker includes the baseline
  assert.ok(reportRuns('batch', latest) >= 5 * (1 + 12) + 5 * 5, `${reportRuns('batch', latest)}`);
  run('DELETE FROM phases WHERE id = ?', pid);
});

test('a batch inside the baseline is not compared with it; baseline batches measured differently are left out', () => {
  const base = [0, 30, -20, 15, -35].map((o) => seedBatch(lcps(2000, o)));
  const pid = phaseOf('Edge', base);
  assert.match(buildReport('batch', base[2]).json.baseline.note, /part of the baseline/);
  for (const b of base.slice(0, 3)) run(`UPDATE measurements SET env = json_set(env, '$.lighthouseVersion', '12.8.0') WHERE batch_id = ?`, b); // 2 left alike: too few
  const r = buildReport('batch', seedBatch(lcps(2600))).json.baseline;
  assert.equal(r.tests.length, 0);
  assert.equal(r.leftOut, 1);
  run('DELETE FROM phases WHERE id = ?', pid);
});

test('marking a phase as the baseline clears the mark on the others (the migration adds the column)', async () => {
  assert.ok(all('PRAGMA table_info(phases)').some((c) => c.name === 'is_baseline'));
  const a = phaseOf('A', [], true), b = phaseOf('B', [], false);
  assert.equal(get('SELECT is_baseline FROM phases WHERE id = ?', b).is_baseline, 0);
  assert.equal(get('SELECT is_baseline FROM phases WHERE id = ?', a).is_baseline, 1);
});
