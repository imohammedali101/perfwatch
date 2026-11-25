// Runner state machine, driven by the scripted fake Lighthouse child (real processes, no Chrome).
import { TEST_DATA } from '../helpers/tmpdata.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { all, get, run, now, saveSettings, writeLocalConfig, DIRS } from '../../src/db.js';
import { queuePlan, queueLoad, cancelBatch, runBatchById, recoverOnStartup, healStuckBatches, nextQueuedBatch } from '../../src/runner.js';
import { normalizePlan, normalizeSchedule } from '../../src/plans.js';
import { isAlive, sleep } from '../../src/util.js';
import { commandLines } from '../../src/tools/procs.js';
import { startSite } from '../helpers/site.js';

let site;
before(async () => { site = await startSite(); });
after(async () => { await site.close(); });
beforeEach(() => {
  saveSettings({ lighthouseTimeoutSec: 20, minFreeDiskMB: 50, psiDailyBudget: 20 });
  writeLocalConfig({ chromePath: process.execPath, k6Path: path.join(TEST_DATA, 'no-k6-here') });
});

function plan(cfg, name = 'p') {
  const p = normalizePlan({ devices: ['moto-g-power'], networks: ['slow-4g'], runs: 3, warmup: false, ...cfg }, { regions: [] });
  assert.deepEqual(p.errors, []);
  return Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)', name, JSON.stringify(p.config), JSON.stringify(normalizeSchedule({}, { defaultTimezone: 'UTC' }).schedule), now(), now()).lastInsertRowid);
}
const u = (q) => `${site.origin}/?${q}`;
async function runPlan(cfg) { const id = queuePlan(plan(cfg), 'manual'); await runBatchById(id); return id; }
const batch = (id) => get('SELECT * FROM batches WHERE id = ?', id);
const steps = (id, tool) => all('SELECT * FROM steps WHERE batch_id = ? AND tool = ? ORDER BY seq', id, tool);
const meas = (id) => all("SELECT * FROM measurements WHERE batch_id = ? AND tool = 'lighthouse' ORDER BY id", id);

/** After a batch: no Chrome stand-ins alive, no Chrome profile or job files left, PID list empty. */
async function assertClean() {
  await sleep(2500); // temp folders are removed 1.5 s after each run
  const pidFile = path.join(DIRS.tmp, 'fake-chrome-pids.txt');
  const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  // Windows reuses PIDs quickly, so a live PID only counts if it is still one of our Chrome stand-ins.
  const cmds = commandLines(pids.filter(isAlive));
  for (const [pid, cmd] of cmds) assert.ok(!cmd.includes('perfwatch-chrome-'), `Chrome stand-in ${pid} still running`);
  const left = fs.readdirSync(DIRS.tmp).filter((n) => n.startsWith('perfwatch-chrome-') || n.startsWith('job-'));
  assert.deepEqual(left, []);
  const tracked = JSON.parse(fs.readFileSync(path.join(DIRS.tmp, 'chrome-pids.json'), 'utf8'));
  assert.deepEqual(tracked, []);
}

test('successful runs: warm-up excluded, step and batch done, nothing left behind', async () => {
  const id = await runPlan({ urls: [u('fake=ok&lcp=2100')], warmup: true });
  assert.equal(batch(id).status, 'done');
  const [st] = steps(id, 'lighthouse');
  assert.deepEqual([st.status, st.runs_total, st.runs_done, st.runs_failed], ['done', 4, 3, 0]);
  const m = meas(id);
  assert.equal(m.length, 4);
  assert.equal(m.filter((x) => x.warmup).length, 1);
  assert.equal(JSON.parse(m[1].metrics).lcp, 2100);
  assert.ok(m.every((x) => x.artifact && fs.existsSync(path.join(TEST_DATA, x.artifact))));
  await assertClean();
});

test('a failed run is retried once and then succeeds', async () => {
  const id = await runPlan({ urls: [u('fake=flaky&id=retry1')], runs: 1 });
  assert.equal(batch(id).status, 'done');
  const m = meas(id);
  assert.deepEqual(m.map((x) => x.ok), [0, 1]);
  assert.match(m[0].error, /Scripted failure/);
});

test('runs that fail twice are counted; one bad page makes the batch partial', async () => {
  const id = await runPlan({ urls: [u('fake=ok'), u('fake=fail')], runs: 2 });
  assert.equal(batch(id).status, 'partial');
  const [good, bad] = steps(id, 'lighthouse');
  assert.equal(good.status, 'done');
  assert.deepEqual([bad.status, bad.runs_done, bad.runs_failed], ['failed', 0, 2]);
  assert.equal(meas(id).filter((x) => !x.ok).length, 4); // 2 runs × (attempt + retry)
  const all = await runPlan({ urls: [u('fake=fail')], runs: 1 });
  assert.equal(batch(all).status, 'failed');
});

test('a hung audit times out, and both the worker and Chrome are killed', async () => {
  saveSettings({ lighthouseTimeoutSec: 2 });
  const id = await runPlan({ urls: [u('fake=hang')], runs: 1 });
  const m = meas(id);
  assert.equal(m.length, 2);
  assert.ok(m.every((x) => /Timed out after 2s/.test(x.error)));
  assert.equal(batch(id).status, 'failed');
  await assertClean();
});

test('a crashed audit (no result message) is recorded as a failure', async () => {
  const id = await runPlan({ urls: [u('fake=crash')], runs: 1 });
  assert.equal(meas(id).length, 2);
  assert.ok(meas(id).every((x) => !x.ok && x.error));
  await assertClean();
});

test('Stop ends the current run at once and skips the rest', async () => {
  const id = queuePlan(plan({ urls: [u('fake=hang'), u('fake=ok')], runs: 3 }), 'manual');
  const done = runBatchById(id);
  for (let i = 0; i < 200 && !all("SELECT 1 FROM steps WHERE batch_id = ? AND tool = 'lighthouse' AND status = 'running'", id).length; i++) await sleep(50);
  await sleep(400); // let the worker start
  const t0 = Date.now();
  assert.deepEqual(cancelBatch(id), { ok: true });
  await done;
  assert.ok(Date.now() - t0 < 5000, 'stop took too long');
  assert.equal(batch(id).status, 'cancelled');
  const [first, second] = steps(id, 'lighthouse');
  assert.equal(first.status, 'cancelled');
  assert.equal(second.status, 'skipped');
  assert.match(second.reason, /stopped by user/);
  assert.ok(meas(id).some((x) => /Stopped by user/.test(x.error)));
  await assertClean();
});

test('a queued batch can be cancelled before it starts', () => {
  const id = queuePlan(plan({ urls: [u('fake=ok')] }), 'manual');
  assert.deepEqual(cancelBatch(id), { ok: true });
  assert.equal(batch(id).status, 'cancelled');
  assert.equal(cancelBatch(id).ok, false);
});

test('pre-flight: missing Chrome skips Lighthouse steps', async () => {
  writeLocalConfig({ chromePath: path.join(TEST_DATA, 'no-chrome.exe') });
  const id = await runPlan({ urls: [u('fake=ok')] });
  const [st] = steps(id, 'lighthouse');
  assert.equal(st.status, 'skipped');
  assert.match(st.reason, /Chrome was not found/);
  assert.equal(batch(id).status, 'failed');
});

test('pre-flight: too little disk space stops the batch cleanly', async () => {
  saveSettings({ minFreeDiskMB: 1e12 });
  const id = await runPlan({ urls: [u('fake=ok')] });
  assert.equal(batch(id).status, 'failed');
  assert.match(batch(id).error, /disk space/);
  assert.equal(steps(id, 'preflight')[0].status, 'failed');
  assert.equal(steps(id, 'lighthouse')[0].status, 'skipped');
  assert.equal(meas(id).length, 0);
});

test('pre-flight: unreachable pages and challenge pages are skipped, not measured', async () => {
  const id = await runPlan({ urls: [`${site.origin}/broken`, `${site.origin}/challenge`, u('fake=ok')], runs: 1 });
  const [broken, challenge, okStep] = steps(id, 'lighthouse');
  assert.match(broken.reason, /HTTP 500/);
  assert.match(challenge.reason, /challenge page/);
  assert.equal(okStep.status, 'done');
  assert.equal(batch(id).status, 'partial');
});

test('pre-flight: PSI budget and missing API key skip Google steps; missing k6 skips the load test', async () => {
  saveSettings({ psiDailyBudget: 0 });
  const k6 = Number(run("INSERT INTO k6_profiles(name, config, created_at, updated_at) VALUES ('k', ?, ?, ?)", JSON.stringify({ type: 'smoke', permission: true, journey: [{ url: site.origin }] }), now(), now()).lastInsertRowid);
  const id = await runPlan({ urls: [u('fake=ok')], runs: 1, psi: { enabled: true, strategies: ['mobile'] }, crux: { enabled: true }, k6ProfileId: k6 });
  assert.match(steps(id, 'psi')[0].reason, /Daily PSI budget/);
  assert.match(steps(id, 'crux')[0].reason, /API key/);
  assert.match(steps(id, 'k6')[0].reason, /k6 was not found/);
  assert.equal(batch(id).status, 'partial');
  const load = queueLoad(k6);
  await runBatchById(load);
  assert.equal(batch(load).status, 'failed');
});

test('page discovery feeds the step list', async () => {
  const id = await runPlan({ urls: [`${site.origin}/docs/a?fake=ok`], runs: 1, crawl: { enabled: true, depth: 1, maxPages: 3, ignoreQuery: false } });
  const lh = steps(id, 'lighthouse');
  assert.ok(lh.length >= 2, lh.map((s) => s.url).join(' '));
  assert.equal(steps(id, 'crawl')[0].status, 'done');
});

test('a crash inside the runner leaves no step looking busy', async () => {
  // A config that passes the database but breaks the runner (unknown device).
  const id = Number(run(`INSERT INTO batches(name, kind, trigger, status, config, created_at) VALUES ('bad', 'audit', 'manual', 'queued', ?, ?)`,
    JSON.stringify({ plan: { urls: [u('fake=ok')], devices: ['nope'], networks: ['slow-4g'], runs: 1, regions: ['local'], psi: { enabled: false }, crux: { enabled: true }, crawl: { enabled: false } } }), now()).lastInsertRowid);
  await runBatchById(id);
  assert.equal(batch(id).status, 'failed');
  assert.deepEqual(all("SELECT status FROM steps WHERE batch_id = ? AND status IN ('running', 'pending')", id), []);
});

test('restart recovery: running batches become interrupted and leftover Chrome and k6 are killed', async () => {
  const id = Number(run(`INSERT INTO batches(name, kind, trigger, status, config, created_at) VALUES ('r', 'audit', 'manual', 'running', '{}', ?)`, now()).lastInsertRowid);
  run("INSERT INTO steps(batch_id, seq, tool, label, status) VALUES (?, 0, 'lighthouse', 'a', 'running')", id);
  run("INSERT INTO steps(batch_id, seq, tool, label, status) VALUES (?, 1, 'lighthouse', 'b', 'pending')", id);
  // An orphaned "Chrome" from a previous crash, recognisable by its profile folder argument.
  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', path.join(DIRS.tmp, 'perfwatch-chrome-orphan')], { stdio: 'ignore', windowsHide: true });
  const k6orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', 'run', path.join('src', 'tools', 'k6-script.js')], { stdio: 'ignore', windowsHide: true });
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(DIRS.tmp, 'chrome-pids.json'), JSON.stringify([orphan.pid, k6orphan.pid, stranger.pid]));
  // What a killed run leaves in tmp: its job file and a load test's work folder.
  fs.writeFileSync(path.join(DIRS.tmp, 'job-123-abc.json'), '{}');
  fs.mkdirSync(path.join(DIRS.tmp, 'k6-77'), { recursive: true });
  fs.writeFileSync(path.join(DIRS.tmp, 'keep-me.txt'), 'x');
  await sleep(300);
  try {
    recoverOnStartup();
    assert.equal(batch(id).status, 'interrupted');
    assert.deepEqual(steps(id, 'lighthouse').map((s) => s.status), ['interrupted', 'skipped']);
    await sleep(500);
    assert.equal(isAlive(orphan.pid), false, 'orphaned Chrome should be killed');
    assert.equal(isAlive(k6orphan.pid), false, 'an orphaned k6 load test should be killed');
    assert.deepEqual(['job-123-abc.json', 'k6-77'].filter((n) => fs.existsSync(path.join(DIRS.tmp, n))), [], 'leftovers of the killed run should be removed');
    assert.ok(fs.existsSync(path.join(DIRS.tmp, 'keep-me.txt')), 'unrelated files must stay');
    assert.equal(isAlive(stranger.pid), true, 'a process without our profile folder must never be killed');
  } finally { orphan.kill('SIGKILL'); k6orphan.kill('SIGKILL'); stranger.kill('SIGKILL'); }
});

test('the network path check runs once per page and lands in the report', async () => {
  const { buildReport } = await import('../../src/reports.js');
  const id = await runPlan({ urls: [`${site.origin}/r1?fake=ok`], runs: 1 });
  const [st] = steps(id, 'probe');
  assert.equal(st.status, 'done');
  const m = all("SELECT metrics FROM measurements WHERE batch_id = ? AND tool = 'probe'", id);
  assert.equal(m.length, 1);
  assert.equal(JSON.parse(m[0].metrics).redirects.length, 3);
  assert.match(buildReport('batch', id).markdown, /### 3e\. Network path[\s\S]*\| 3 \(/);
  const off = await runPlan({ urls: [u('fake=ok')], runs: 1, probe: { enabled: false } });
  assert.equal(steps(off, 'probe').length, 0);
});

test('a load test against a host that does not answer is refused before it starts', async () => {
  const { pathToFileURL } = await import('node:url');
  const fake = pathToFileURL(path.join(import.meta.dirname, '..', 'helpers', 'fake-k6.mjs')).href;
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${saved || ''} --import=${fake}`.trim(); // "k6" = node with the stand-in loaded
  writeLocalConfig({ k6Path: process.execPath });
  try {
    const mk = (journey) => Number(run("INSERT INTO k6_profiles(name, config, created_at, updated_at) VALUES ('p', ?, ?, ?)", JSON.stringify({ type: 'smoke', permission: true, journey }), now(), now()).lastInsertRowid);
    const dead = await (async () => { const id = queueLoad(mk([{ name: 'D', url: 'http://127.0.0.1:1/' }])); await runBatchById(id); return id; })();
    const [st] = steps(dead, 'k6');
    assert.equal(st.status, 'skipped');
    assert.match(st.reason, /Nothing answers at 127.0.0.1:1/);
    // A page that answers with an error status is a reachable host: a 404 may be exactly what a step expects.
    process.env.FAKE_K6_SECONDS = '1';
    const ok = queueLoad(mk([{ name: 'M', url: `${site.origin}/nope`, expectStatus: 404 }]));
    await runBatchById(ok);
    assert.notEqual(steps(ok, 'k6')[0].status, 'skipped');
  } finally { process.env.NODE_OPTIONS = saved; if (saved === undefined) delete process.env.NODE_OPTIONS; }
});

test('a host that stops answering mid-batch is not retried for every remaining run and page', async () => {
  const mine = await startSite(); // its own site, so it can be shut down
  const slowFail = (p) => `${mine.origin}${p}?fake=fail&slow=1500`;
  const id = queuePlan(plan({ urls: [slowFail('/'), slowFail('/about'), slowFail('/docs/a')], runs: 3 }), 'manual');
  const done = runBatchById(id);
  await sleep(700); // pre-flight has passed and the first audit is in flight
  await mine.close();
  const t0 = Date.now();
  await done;
  const attempts = all("SELECT COUNT(*) AS n FROM measurements WHERE batch_id = ? AND tool = 'lighthouse'", id)[0].n;
  const [first, ...others] = steps(id, 'lighthouse');
  assert.equal(attempts, 1, `${attempts} attempts were made against a dead host`);
  assert.match(first.reason, /stopped answering/);
  assert.ok(others.every((s) => s.status === 'skipped' && /stopped answering/.test(s.reason)), others.map((s) => `${s.status}: ${s.reason}`).join(' | '));
  assert.equal(batch(id).status, 'failed');
  assert.ok(Date.now() - t0 < 15000, 'the batch should end quickly');
});

test('Lighthouse failing on two pages in a row while the site answers trips the breaker; the rest of the batch is skipped', async () => {
  const id = await runPlan({ urls: [u('fake=fail&p=a'), u('fake=fail&p=b'), u('fake=ok&p=c'), u('fake=ok&p=d')], runs: 1 });
  const [a, b, c, d] = steps(id, 'lighthouse');
  assert.deepEqual([a.status, b.status, c.status, d.status], ['failed', 'failed', 'skipped', 'skipped']);
  assert.equal(meas(id).length, 4, 'four attempts, not six or more');
  assert.match(c.reason, /Lighthouse failed 4 times in a row while the page was reachable; check Chrome/);
  assert.equal(batch(id).status, 'failed');
  // A failed batch is an error, so the sidebar and /api/health show it.
  assert.equal(get("SELECT level FROM logs WHERE batch_id = ? AND msg = 'Finished: failed'", id).level, 'error');
});

test('one page Lighthouse cannot audit does not trip the breaker for the other pages', async () => {
  const id = await runPlan({ urls: [u('fake=fail&p=a'), u('fake=ok&p=b')], runs: 3 });
  const [a, b] = steps(id, 'lighthouse');
  assert.deepEqual([a.status, b.status, b.runs_done], ['failed', 'done', 3]);
  assert.equal(batch(id).status, 'partial');
  assert.equal(get("SELECT level FROM logs WHERE batch_id = ? AND msg = 'Finished: partial'", id).level, 'warn');
});

test('a success resets the failure streak', async () => {
  const id = await runPlan({ urls: [u('fake=fail&p=a'), u('fake=ok&p=b'), u('fake=fail&p=c'), u('fake=ok&p=d')], runs: 1 });
  assert.deepEqual(steps(id, 'lighthouse').map((s) => s.status), ['failed', 'done', 'failed', 'done']);
});

test('a plan whose load test was deleted shows a skipped k6 step instead of silently dropping it', async () => {
  const id = await runPlan({ urls: [u('fake=ok')], runs: 1, k6ProfileId: 999999 });
  const [k6] = steps(id, 'k6');
  assert.equal(k6.status, 'skipped');
  assert.match(k6.reason, /Load test #999999 no longer exists/);
  assert.equal(batch(id).status, 'partial');
});

test('a disk that fills during a batch stops it cleanly: the finished step is kept, the rest are skipped with the reason', async () => {
  const id = queuePlan(plan({ urls: [u('fake=ok&slow=900&p=1'), u('fake=ok&p=2'), u('fake=ok&p=3')], runs: 1 }), 'manual');
  const done = runBatchById(id);
  for (let i = 0; i < 200 && !all("SELECT 1 FROM steps WHERE batch_id = ? AND tool = 'lighthouse' AND status = 'running'", id).length; i++) await sleep(25);
  saveSettings({ minFreeDiskMB: 100000000 }); // the first audit is under way: from now on the disk counts as full
  await done;
  const [a, b, c] = steps(id, 'lighthouse');
  assert.deepEqual([a.status, b.status, c.status], ['done', 'skipped', 'skipped']);
  assert.match(b.reason, /Only \d+ MB of disk space left \(minimum 100000000 MB\)/);
  assert.equal(batch(id).status, 'partial');
  assert.match(batch(id).error, /disk space left/);
  assert.equal(meas(id).length, 1, 'no audit was started on a full disk');
  await assertClean();
});

test('a batch still marked running while the runner is idle (its close failed) is closed afterwards', () => {
  const b = Number(run("INSERT INTO batches(plan_id, name, kind, trigger, status, config, created_at, started_at) VALUES (1, 'stuck', 'audit', 'manual', 'running', '{}', ?, ?)", now(), now()).lastInsertRowid);
  run("INSERT INTO steps(batch_id, seq, tool, label, status) VALUES (?, 0, 'lighthouse', 'L', 'running'), (?, 1, 'lighthouse', 'L', 'pending')", b, b);
  assert.ok(healStuckBatches() >= 1);
  assert.equal(batch(b).status, 'interrupted');
  assert.deepEqual(steps(b, 'lighthouse').map((x) => x.status), ['interrupted', 'skipped']);
  assert.equal(healStuckBatches(), 0, 'nothing left to close');
});

test('a PSI or CrUX step skipped for budget or a missing key does not make the batch partial, and stays listed', async () => {
  saveSettings({ psiDailyBudget: 0 });
  const id = await runPlan({ urls: [u('fake=ok')], runs: 1, psi: { enabled: true, strategies: ['mobile'] }, crux: { enabled: true } });
  assert.match(steps(id, 'psi')[0].reason, /Daily PSI budget/);
  assert.match(steps(id, 'crux')[0].reason, /API key/);
  assert.equal(steps(id, 'psi')[0].status, 'skipped');
  assert.equal(batch(id).status, 'done', 'the audits all ran: the batch is complete');
  // A skipped load test still counts: the batch did not do what its plan asked.
  const k6 = Number(run("INSERT INTO k6_profiles(name, config, created_at, updated_at) VALUES ('k', ?, ?, ?)", JSON.stringify({ type: 'smoke', permission: true, journey: [{ url: site.origin }] }), now(), now()).lastInsertRowid);
  const withLoad = await runPlan({ urls: [u('fake=ok')], runs: 1, psi: { enabled: true, strategies: ['mobile'] }, k6ProfileId: k6 });
  assert.equal(batch(withLoad).status, 'partial');
});

test('one batch at a time holds for every entry point: a second runBatchById while one runs is refused, and the queued batch stays queued', async () => {
  const first = queuePlan(plan({ urls: [u('fake=ok&slow=400&p=1')], runs: 1 }), 'manual');
  const second = queuePlan(plan({ urls: [u('fake=ok&p=2')], runs: 1 }), 'manual');
  const running = runBatchById(first);
  await assert.rejects(runBatchById(second), /already running/);
  assert.equal(batch(second).status, 'queued');
  await running;
  assert.equal(batch(first).status, 'done');
  assert.deepEqual(cancelBatch(second), { ok: true });
});

test('the next batch is the most important waiting one, oldest first within a priority; a running batch is never interrupted', async () => {
  const mk = (priority, name) => queuePlan(plan({ urls: [u(`fake=ok&p=${name}`)], runs: 1, priority }, name), 'manual');
  const low = mk('low', 'low'), normal1 = mk('normal', 'n1'), critical = mk('critical', 'crit'), normal2 = mk('normal', 'n2');
  const order = [];
  for (let i = 0; i < 4; i++) { const b = nextQueuedBatch(); order.push(b.id); cancelBatch(b.id); }
  assert.deepEqual(order, [critical, normal1, normal2, low]);
  assert.equal(nextQueuedBatch(), undefined);
});

function seedPsiResult(url, hoursAgo) {
  const b = Number(run("INSERT INTO batches(name, kind, trigger, status, config, created_at, finished_at) VALUES ('older', 'audit', 'manual', 'done', '{}', ?, ?)", now(), now()).lastInsertRowid);
  run("INSERT INTO measurements(batch_id, tool, url, device, network, region, run_index, warmup, ok, metrics, created_at) VALUES (?, 'psi', ?, 'psi-mobile', 'psi', 'google', 0, 0, 1, '{}', ?)", b, url, new Date(Date.now() - hoursAgo * 3600e3).toISOString());
}

test('PSI is not asked again for a page with a fresh result: the plan\'s interval applies, a result from any plan counts, and 0 means every batch', async () => {
  saveSettings({ psiDailyBudget: 0 }); // a step that passes the interval check ends as a budget skip: no call to Google is made
  const psi = (everyHours) => ({ enabled: true, strategies: ['mobile'], everyHours });
  const fresh = u('fake=ok&p=psi-fresh'), stale = u('fake=ok&p=psi-stale'), always = u('fake=ok&p=psi-always');
  seedPsiResult(fresh, 1); seedPsiResult(stale, 7); seedPsiResult(always, 1);
  const a = await runPlan({ urls: [fresh], runs: 1, psi: psi(6) });
  assert.equal(steps(a, 'psi')[0].status, 'skipped');
  assert.match(steps(a, 'psi')[0].reason, /PSI ran 1 h ago \(this plan asks for it every 6 h\)/);
  assert.equal(batch(a).status, 'done', 'a skipped PSI step does not make the batch partial');
  assert.match(steps(await runPlan({ urls: [stale], runs: 1, psi: psi(6) }), 'psi')[0].reason, /Daily PSI budget/, '7 hours old: due again, so only the budget stops it');
  assert.match(steps(await runPlan({ urls: [always], runs: 1, psi: psi(0) }), 'psi')[0].reason, /Daily PSI budget/, 'no interval: asked on every batch');
});

test('the PSI budget is spent on pages that will be asked, not on pages that were already skipped as unreachable', async () => {
  saveSettings({ psiDailyBudget: 1 });
  const real = globalThis.fetch;
  globalThis.fetch = (url, opts) => (String(url).includes('googleapis.com') ? Promise.resolve(new Response('{"error":{"message":"stubbed"}}', { status: 400 })) : real(url, opts));
  try {
    const id = await runPlan({ urls: [`${site.origin}/broken`, u('fake=ok&p=psi-budget')], runs: 1, psi: { enabled: true, strategies: ['mobile'], everyHours: 0 } });
    const [broken, good] = steps(id, 'psi');
    assert.match(broken.reason, /not reachable/);
    assert.equal(good.status, 'failed', 'the reachable page was asked (the stub refuses), not skipped for budget');
    assert.doesNotMatch(good.reason || '', /budget/);
  } finally { globalThis.fetch = real; }
});
