// Fault injection: locked files, corrupt artifacts, the whole app killed mid-batch.
import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, now, DIRS } from '../../src/db.js';
import { buildReport } from '../../src/reports.js';
import { safeRm, safeRmSync, sleep, isAlive } from '../../src/util.js';
import { startServer } from '../helpers/server.js';
import { startSite } from '../helpers/site.js';

test('Windows: a folder with a locked file is left alone without crashing', { skip: process.platform !== 'win32' && 'Windows-only file locking' }, async () => {
  const dir = path.join(DIRS.tmp, 'perfwatch-chrome-locked');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'Cookies');
  fs.writeFileSync(file, 'x');
  // Hold the file open with no sharing, as Chrome does with its profile files.
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'ReadWrite', 'None'); Start-Sleep 30`], { stdio: 'ignore', windowsHide: true });
  try {
    const locked = () => { try { fs.closeSync(fs.openSync(file, 'r+')); return false; } catch { return true; } };
    for (let i = 0; i < 100 && !locked(); i++) await sleep(100);
    assert.ok(locked(), 'PowerShell did not lock the file');
    assert.equal(safeRmSync(dir), false);
    assert.equal(await safeRm(dir, 2), false);
    assert.ok(fs.existsSync(file));
  } finally { holder.kill(); }
  await sleep(500);
  assert.equal(await safeRm(dir, 5), true);
});

test('a corrupt raw file does not break the report', () => {
  const b = Number(run(`INSERT INTO batches(name, kind, trigger, status, config, created_at, finished_at) VALUES ('c', 'audit', 'manual', 'done', ?, ?, ?)`,
    JSON.stringify({ plan: { urls: ['https://a.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 3, warmup: false, method: 'simulate', regions: ['local'], psi: { enabled: false }, crux: { enabled: false } } }), now(), now()).lastInsertRowid);
  fs.mkdirSync(path.join(DIRS.artifacts, String(b)), { recursive: true });
  fs.writeFileSync(path.join(DIRS.artifacts, String(b), 'bad.json.gz'), 'not gzip');
  for (let i = 0; i < 3; i++) {
    run(`INSERT INTO measurements(batch_id, tool, url, device, network, region, run_index, ok, metrics, env, artifact, created_at) VALUES (?, 'lighthouse', 'https://a.test/', 'moto-g-power', 'slow-4g', 'local', ?, 1, ?, '{}', ?, ?)`,
      b, i, JSON.stringify({ score: 90, lcp: 2000, tbt: 0, cls: 0, fcp: 1000, si: 2000, ttfb: 100 }), path.join('artifacts', String(b), i ? 'missing.json.gz' : 'bad.json.gz'), now());
  }
  run(`INSERT INTO measurements(batch_id, tool, url, run_index, ok, metrics, env, created_at) VALUES (?, 'lighthouse', 'https://a.test/', 9, 1, 'not json', NULL, ?)`, b, now());
  const r = buildReport('batch', b);
  assert.match(r.markdown, /## 3\. Results/);
  assert.ok(r.json.groups.length >= 1);
});

test('killing the whole app mid-batch: restart marks it interrupted and no Chrome is left', async () => {
  const site = await startSite();
  let srv = await startServer();
  try {
    const plan = await srv.api('POST', '/api/plans', { name: 'k', config: { urls: [`${site.origin}/?fake=hang`], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1, warmup: false }, schedule: {} });
    fs.writeFileSync(path.join(srv.dataDir, 'local-config.json'), JSON.stringify({ chromePath: process.execPath }));
    const { batchId } = (await srv.api('POST', `/api/plans/${plan.json.plan.id}/run`, {})).json;
    const pidFile = path.join(srv.dataDir, 'tmp', 'fake-chrome-pids.txt');
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await sleep(100);
    assert.ok(fs.existsSync(pidFile), 'the audit never started');
    const chromePid = Number(fs.readFileSync(pidFile, 'utf8').trim().split('\n')[0]);
    assert.equal(isAlive(chromePid), true);

    await srv.stop('SIGKILL'); // no shutdown handlers run
    await sleep(1500);
    assert.equal(isAlive(chromePid), false, 'Chrome stand-in outlived the app');

    srv = await startServer({ dataDir: srv.dataDir });
    const b = (await srv.api('GET', `/api/batches/${batchId}`)).json;
    assert.equal(b.batch.status, 'interrupted');
    assert.ok(b.stepList.every((s) => !['running', 'pending'].includes(s.status)));
  } finally { await srv.stop(); await site.close(); }
});
