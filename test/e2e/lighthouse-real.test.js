// One real Lighthouse run in real Chrome against the local fixture site. Catches platform problems
// (file locks, process cleanup, Chrome start-up) that the fake worker cannot.
import '../helpers/tmpdata.js';
import '../helpers/real-lh.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Launcher } from 'chrome-launcher';
import { all, get, run, now, DIRS } from '../../src/db.js';
import { queuePlan, runBatchById } from '../../src/runner.js';
import { normalizePlan, normalizeSchedule } from '../../src/plans.js';
import { sleep } from '../../src/util.js';
import { startSite } from '../helpers/site.js';

const hasChrome = Launcher.getInstallations().length > 0;
let site;
before(async () => { site = await startSite(); });
after(async () => { await site?.close(); });

test('a real audit succeeds and cleans up after itself', { skip: !hasChrome && 'Chrome is not installed', timeout: 240000 }, async () => {
  const p = normalizePlan({ urls: [`${site.origin}/heavy?busy=200`], devices: ['desktop-1350'], networks: ['none'], runs: 1, warmup: false }, { regions: [] });
  const planId = Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)', 'real', JSON.stringify(p.config), JSON.stringify(normalizeSchedule({}, { defaultTimezone: 'UTC' }).schedule), now(), now()).lastInsertRowid);
  const id = queuePlan(planId, 'manual');
  await runBatchById(id);
  const m = all("SELECT * FROM measurements WHERE batch_id = ? AND tool = 'lighthouse'", id);
  assert.equal(get('SELECT status FROM batches WHERE id = ?', id).status, 'done', m.map((x) => x.error).join('\n'));
  const metrics = JSON.parse(m[0].metrics), env = JSON.parse(m[0].env);
  assert.ok(metrics.score > 0 && metrics.lcp > 0 && metrics.fcp > 0, JSON.stringify(metrics));
  assert.match(env.chromeVersion, /^\d+\./);
  // The main-thread profile is kept from the same run, and both new report sections are filled.
  const { buildReport } = await import('../../src/reports.js');
  const md = buildReport('batch', id).markdown;
  assert.match(md, /Where the browser's time went[\s\S]*Main-thread time: Script Evaluation/);
  assert.match(md, /### 3e\. Network path[\s\S]*\| 127\.0\.0\.1/);
  assert.equal(env.lighthouseVersion, JSON.parse(fs.readFileSync(new URL('../../node_modules/lighthouse/package.json', import.meta.url))).version);
  // Chrome profile folders and job files are removed (a few seconds on Windows while Chrome lets go).
  let left = [];
  for (let i = 0; i < 30; i++) {
    left = fs.readdirSync(DIRS.tmp).filter((n) => n.startsWith('perfwatch-chrome-') || n.startsWith('job-'));
    if (!left.length) break;
    await sleep(1000);
  }
  assert.deepEqual(left, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${DIRS.tmp}/chrome-pids.json`, 'utf8')), []);
});
