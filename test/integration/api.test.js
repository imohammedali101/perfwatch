// Black-box tests of the real server process: auth, CSRF, Host checks, path tricks, input handling.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../helpers/server.js';
import { sleep } from '../../src/util.js';

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv?.stop(); });

/** Raw request, so the Host header and path are sent exactly as given (fetch would normalise them). */
function raw(p, { host = `127.0.0.1:${srv.port}`, method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method, headers: { host, authorization: `Bearer ${srv.token}`, ...headers } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject); req.end();
  });
}

test('health is public and reports error counts only', async () => {
  const r = await srv.api('GET', '/api/health', undefined, { auth: false });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['errors24h', 'lastErrorAt', 'ok']);
});

test('authentication: missing or wrong token is refused; a wrong token is slowed down', async () => {
  assert.equal((await srv.api('GET', '/api/status', undefined, { auth: false })).status, 401);
  assert.equal((await srv.api('GET', '/api/status', undefined, { auth: false, headers: { authorization: 'Bearer nope' } })).status, 401);
  const t0 = Date.now();
  const r = await srv.api('POST', '/api/login', { token: 'wrong' }, { auth: false });
  assert.equal(r.status, 401);
  assert.ok(Date.now() - t0 >= 500);
  const ok = await srv.api('POST', '/api/login', { token: srv.token }, { auth: false });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const page = await srv.api('GET', '/', undefined, { auth: false });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login');
});

test('CSRF: state-changing requests need the X-PerfWatch header, even with a valid cookie', async () => {
  const r = await fetch(`${srv.base}/api/plans`, { method: 'POST', headers: { cookie: `pw_token=${srv.token}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('DNS rebinding: unknown Host headers are refused', async () => {
  assert.equal((await raw('/api/status', { host: 'evil.example:80' })).status, 421);
  assert.equal((await raw('/api/health', { host: 'attacker.test' })).status, 421);
  assert.equal((await raw('/api/status', { host: `localhost:${srv.port}` })).status, 200);
});

test('path tricks cannot read files outside public/', async () => {
  for (const p of ['/assets/../../package.json', '/assets/..%2f..%2fpackage.json', '/assets/%2e%2e/%2e%2e/src/db.js', '/assets/....//....//package.json', '/assets/..\\..\\package.json']) {
    const r = await raw(p);
    assert.ok(!r.body.includes('"perfwatch"') && !r.body.includes('DatabaseSync'), `${p} leaked a file`);
  }
  assert.equal((await raw('/assets/app.css')).status, 200);
});

test('security headers are set', async () => {
  const r = await raw('/assets/app.js');
  assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
});

test('settings: programs and VPN commands cannot be set from the browser', async () => {
  for (const body of [{ k6Path: 'calc.exe' }, { chromePath: '/bin/sh' }, { regions: [{ id: 'xx', connect: 'rm -rf ~' }] }]) {
    const r = await srv.api('PUT', '/api/settings', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /local-config\.json/);
  }
  // Sending the current values back unchanged (as the old Settings form did) is fine.
  const cur = (await srv.api('GET', '/api/settings')).json.settings;
  const ok = await srv.api('PUT', '/api/settings', { k6Path: cur.k6Path, chromePath: cur.chromePath, regions: cur.regions, psiDailyBudget: 10 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.settings.psiDailyBudget, 10);
  assert.match(ok.json.settings.localConfigPath, /local-config\.json$/);
  assert.equal((await srv.api('PUT', '/api/settings', { psiDailyBudget: -1 })).status, 400);
});

test('settings: regions come from local-config.json, invalid ones are dropped', async () => {
  fs.writeFileSync(path.join(srv.dataDir, 'local-config.json'), JSON.stringify({ regions: [{ id: 'vpn-nl', connect: 'vpn up nl', country: 'nl' }, { id: 'local', connect: 'x' }, { id: 'no-cmd' }] }));
  await sleep(50);
  const s = (await srv.api('GET', '/api/settings')).json.settings;
  assert.deepEqual(s.regions.map((r) => [r.id, r.country]), [['vpn-nl', 'NL']]);
  fs.rmSync(path.join(srv.dataDir, 'local-config.json'));
});

test('import: a bundle cannot queue work, and bad bundles are rejected with 400', async () => {
  const bundle = {
    format: 'perfwatch-bundle', version: 1, bundleId: `evil-${Date.now()}`,
    batch: { name: 'evil', kind: 'load', status: 'queued', config: { k6: { name: 'x', profile: { type: 'smoke', permission: true, journey: [{ url: 'https://victim.example/' }] } } } },
    steps: [{ id: 1, seq: 0, tool: 'k6', label: 'x', status: 'running' }],
    measurements: [{ step_id: 1, tool: 'k6', ok: 1, metrics: {}, created_at: 'not a date' }],
  };
  const r = await srv.api('POST', '/api/import', bundle);
  assert.equal(r.status, 200);
  const b = (await srv.api('GET', `/api/batches/${r.json.id}`)).json.batch;
  assert.equal(b.status, 'failed');
  assert.equal((await srv.api('GET', '/api/status')).json.queue.length, 0);
  const again = await srv.api('POST', '/api/import', bundle);
  assert.equal(again.json.duplicate, true);
  assert.equal((await srv.api('POST', '/api/import', { format: 'nope' })).status, 400);
  assert.equal((await srv.api('POST', '/api/import', { ...bundle, bundleId: 'x2', batch: { kind: 'rocket' } })).status, 400);
});

test('untrusted text is stored and returned verbatim (escaping happens at render time)', async () => {
  const name = '<img src=x onerror=alert(1)>';
  const r = await srv.api('POST', '/api/plans', { name, config: { urls: ['https://a.test/?q=<script>'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1 }, schedule: {} });
  assert.equal(r.status, 200);
  assert.equal(r.json.plan.name, name);
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
});

test('input edge cases: limits, missing ids, bad JSON, oversize bodies', async () => {
  const many = await srv.api('GET', '/api/batches?limit=-1');
  assert.equal(many.status, 200);
  assert.ok(many.json.length <= 500);
  assert.equal((await srv.api('PATCH', '/api/plans/999999', { enabled: false })).status, 404);
  assert.equal((await srv.api('PUT', '/api/phases/999999', { name: 'x' })).status, 404);
  assert.equal((await srv.api('POST', '/api/phases/999999/add', { batchId: 1 })).status, 404);
  assert.equal((await srv.api('GET', '/api/batches/abc')).status, 400);
  assert.equal((await srv.api('GET', '/api/batches/999999')).status, 404);
  assert.equal((await srv.api('GET', '/api/reports/nope/1')).status, 400);
  assert.equal((await srv.api('GET', '/api/reports/compare/x?batches=1')).status, 400);
  const badJson = await fetch(`${srv.base}/api/plans`, { method: 'POST', headers: { authorization: `Bearer ${srv.token}`, 'x-perfwatch': '1' }, body: '{nope' });
  assert.equal(badJson.status, 400);
  const big = await fetch(`${srv.base}/api/login`, { method: 'POST', headers: { 'x-perfwatch': '1' }, body: 'x'.repeat(10000) }).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413);
});

test('diagnostics needs auth and reports resource use', async () => {
  assert.equal((await srv.api('GET', '/api/diagnostics', undefined, { auth: false })).status, 401);
  const d = (await srv.api('GET', '/api/diagnostics')).json;
  for (const k of ['memory', 'activeResources', 'tmpBytes', 'dbBytes', 'errors24h']) assert.ok(k in d, k);
});

test('a second server on the same data folder refuses to start', async () => {
  await assert.rejects(startServer({ dataDir: srv.dataDir }), /already running/);
});

test('two servers starting at the same moment: exactly one wins', async () => {
  const dataDir = fs.mkdtempSync(path.join(srv.dataDir, '..', 'perfwatch-race-'));
  const results = await Promise.allSettled([startServer({ dataDir }), startServer({ dataDir }), startServer({ dataDir })]);
  const winners = results.filter((r) => r.status === 'fulfilled');
  try {
    assert.equal(winners.length, 1);
    for (const r of results.filter((x) => x.status === 'rejected')) assert.match(r.reason.message, /already running/);
  } finally { for (const w of winners) await w.value.stop(); }
  // The lock is released by the OS when the process ends, even without cleanup.
  const again = await startServer({ dataDir });
  await again.stop('SIGKILL');
  const afterKill = await startServer({ dataDir });
  await afterKill.stop();
});

test('a load test can run on its own schedule: validate and save return the schedule, status lists its next run', async () => {
  const body = { name: 'Nightly smoke', profile: { type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] }, schedule: { enabled: true, mode: 'times', times: ['09:00'], timezone: 'UTC' } };
  const v = await srv.api('POST', '/api/k6profiles/validate', body);
  assert.equal(v.status, 200, v.text);
  assert.match(v.json.scheduleText, /Daily at 09:00/);
  assert.ok(v.json.nextRun);
  const r = await srv.api('POST', '/api/k6profiles', body);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.enabled, r.json.scheduleText], [true, 'Daily at 09:00 (UTC)']);
  assert.ok(r.json.nextRun);
  const st = (await srv.api('GET', '/api/status')).json;
  assert.ok(st.nextRuns.some((n) => n.profileId === r.json.id && n.name === 'Nightly smoke'));
  const bad = await srv.api('POST', '/api/k6profiles', { ...body, schedule: { enabled: true, mode: 'times', times: ['25:00'] } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /HH:MM/);
  const listed = (await srv.api('GET', '/api/k6profiles')).json.find((p) => p.id === r.json.id);
  assert.equal(listed.schedule.enabled, true);
});

test('Run now twice queues once and reports the batch that is already waiting', async () => {
  const plan = (await srv.api('POST', '/api/plans', { name: 'Twice', config: { urls: ['https://site.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1 }, schedule: {} })).json.plan;
  const first = (await srv.api('POST', `/api/plans/${plan.id}/run`, {})).json;
  const second = (await srv.api('POST', `/api/plans/${plan.id}/run`, {})).json;
  assert.deepEqual(second, { batchId: first.batchId, alreadyQueued: true });
  await srv.api('POST', `/api/batches/${first.batchId}/cancel`, {});
  const prof = (await srv.api('POST', '/api/k6profiles', { name: 'Twice load', profile: { type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] } })).json;
  const l1 = (await srv.api('POST', `/api/k6profiles/${prof.id}/run`, {})).json;
  const l2 = (await srv.api('POST', `/api/k6profiles/${prof.id}/run`, {})).json;
  assert.deepEqual(l2, { batchId: l1.batchId, alreadyQueued: true });
  await srv.api('POST', `/api/batches/${l1.batchId}/cancel`, {});
});

test('status counts scheduled runs skipped in the last 24 h and keeps them out of the recent list', async () => {
  const db = new DatabaseSync(path.join(srv.dataDir, 'perfwatch.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const ins = db.prepare("INSERT INTO batches(plan_id, name, kind, trigger, slot_id, status, config, error, created_at, finished_at) VALUES (?, ?, 'audit', 'schedule', ?, ?, '{}', ?, ?, ?)");
  const t = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  const busy = 'Skipped: batch #7 for this plan was still queued or running';
  for (let i = 0; i < 13; i++) ins.run(1, 'Busy plan', `skip-${i}`, 'skipped', busy, t(i + 1), t(i + 1));
  ins.run(2, 'Old plan', 'skip-old', 'skipped', busy, t(26 * 60), t(26 * 60)); // outside the window
  for (let i = 0; i < 5; i++) ins.run(3, 'Gap plan', `gap-${i}`, 'skipped', 'Not run: PerfWatch was not running', t(i + 1), t(i + 1)); // missed, not busy: not in the busy count
  for (let i = 0; i < 2; i++) ins.run(1, 'Busy plan', `done-${i}`, 'done', null, t(30 + i), t(20 + i));
  db.close();
  const st = (await srv.api('GET', '/api/status')).json;
  assert.equal(st.skipped.total, 13);
  assert.deepEqual(st.skipped.byName[0], { name: 'Busy plan', n: 13 });
  assert.ok(!st.recent.some((b) => b.status === 'skipped'), 'skipped rows must not push real batches off the list');
  assert.ok(st.recent.filter((b) => b.name === 'Busy plan' && b.status === 'done').length === 2);
  assert.ok((await srv.api('GET', '/api/batches?status=skipped')).json.length >= 14, 'skipped rows stay in the batch list');
});

test('settings errors name the field as the page shows it', async () => {
  const r = await srv.api('PUT', '/api/settings', { k6MaxVUs: 0 });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /^Most virtual users must be between 1 and 100,?000\.$/);
});

test('a plan estimate counts its load test, and a plan or load test that cannot keep up with its interval gets a warning', async () => {
  const saved0 = await srv.api('POST', '/api/k6profiles', { name: 'Soak 20', profile: { type: 'soak', vus: 5, durationMin: 20, permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] } });
  assert.equal(saved0.status, 200, saved0.text);
  const prof = saved0.json;
  assert.ok(prof.summary.seconds >= 1200, prof.summary.seconds);
  const cfg = { urls: ['https://site.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1, warmup: false };
  const without = (await srv.api('POST', '/api/plans/validate', { config: cfg, schedule: {} })).json;
  const withK6 = (await srv.api('POST', '/api/plans/validate', { config: { ...cfg, k6ProfileId: prof.id }, schedule: {} })).json;
  assert.equal(withK6.estMin, without.estMin + Math.ceil(prof.summary.seconds / 60), 'the load test\'s minutes are added');
  const fit = (await srv.api('POST', '/api/plans/validate', { config: { ...cfg, k6ProfileId: prof.id }, schedule: { enabled: true, mode: 'interval', intervalMin: 15 } })).json;
  assert.match(fit.warnings.join(' '), /repeats every 15 min/);
  assert.deepEqual(without.warnings.filter((w) => /repeats every/.test(w)), []);
  const saved = (await srv.api('POST', '/api/plans', { name: 'Tight', config: { ...cfg, k6ProfileId: prof.id }, schedule: { enabled: true, mode: 'interval', intervalMin: 15 } })).json;
  assert.match(saved.warnings.join(' '), /repeats every 15 min/);
  assert.equal(saved.plan.estMin, withK6.estMin);
  const load = (await srv.api('POST', '/api/k6profiles/validate', { profile: prof.profile, schedule: { enabled: true, mode: 'interval', intervalMin: 15 } })).json;
  assert.match(load.warnings.join(' '), /repeats every 15 min/);
});

test('a request path that is not a URL is a bad request, not a server fault, and is not logged as an error', async () => {
  const before = (await srv.api('GET', '/api/health', undefined, { auth: false })).json.errors24h;
  for (const p of ['//', 'http://']) {
    const r = await raw(p, { headers: { authorization: 'none' } }); // no valid token: nothing may depend on being signed in
    assert.equal(r.status, 400, `${p}: ${r.body}`);
  }
  assert.equal((await srv.api('GET', '/api/health', undefined, { auth: false })).json.errors24h, before);
});

test('an import bundle needs an id, and two different bundles are both kept', async () => {
  const bundle = (id) => ({ format: 'perfwatch-bundle', version: 1, ...(id ? { bundleId: id } : {}), batch: { name: 'b', kind: 'audit', status: 'done', config: {} }, steps: [], measurements: [] });
  const none = await srv.api('POST', '/api/import', bundle(null));
  assert.equal(none.status, 400);
  assert.match(none.json.error, /no id/i);
  assert.equal((await srv.api('POST', '/api/import', bundle(''))).status, 400);
  const a = await srv.api('POST', '/api/import', bundle('id-a')), b = await srv.api('POST', '/api/import', bundle('id-b'));
  assert.deepEqual([a.status, b.status, a.json.duplicate, b.json.duplicate], [200, 200, false, false]);
  assert.notEqual(a.json.id, b.json.id);
});

test('a load test that a plan uses cannot be deleted; once the plan is gone it can', async () => {
  const prof = (await srv.api('POST', '/api/k6profiles', { name: 'In use', profile: { type: 'smoke', permission: true, journey: [{ name: 'Home', url: 'https://site.test/' }] } })).json;
  const plan = (await srv.api('POST', '/api/plans', { name: 'Uses it', config: { urls: ['https://site.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 1, k6ProfileId: prof.id }, schedule: {} })).json.plan;
  const refused = await srv.api('DELETE', `/api/k6profiles/${prof.id}`);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /Used by plan "Uses it"/);
  await srv.api('DELETE', `/api/plans/${plan.id}`);
  assert.equal((await srv.api('DELETE', `/api/k6profiles/${prof.id}`)).status, 200);
});

test('capacity: the API says which plan keeps another one waiting, in the plan check and on its own', async () => {
  const cfg = (urls, extra = {}) => ({ urls, devices: ['moto-g-power', 'desktop-1350'], networks: ['slow-4g'], runs: 5, warmup: true, ...extra });
  const quick = (await srv.api('POST', '/api/plans', { name: 'Critical pages', config: cfg(['https://c.test/'], { devices: ['moto-g-power'], runs: 1, warmup: false }), schedule: { enabled: true, mode: 'interval', intervalMin: 15, timezone: 'UTC' } })).json.plan;
  assert.ok(quick.estMin < 15);
  const manyUrls = Array.from({ length: 20 }, (_, i) => `https://s.test/p${i}`);
  const sweep = { name: 'Full sweep', config: cfg(manyUrls), schedule: { enabled: true, mode: 'times', times: ['02:00'], timezone: 'UTC' } };
  const check = (await srv.api('POST', '/api/plans/validate', sweep)).json;
  assert.match(check.warnings.join(' '), /"Full sweep" takes about .* longer than "Critical pages" repeats \(every 15 min\)/);
  await srv.api('POST', '/api/plans', sweep);
  const cap = (await srv.api('GET', '/api/capacity')).json;
  assert.ok(cap.warnings.some((x) => /"Full sweep" takes about/.test(x)), cap.warnings.join(' | '));
  assert.equal(typeof cap.busyPercent, 'number');
});

test('a phase can be marked as the baseline; marking another clears the first, and saving without the field keeps the mark', async () => {
  const a = (await srv.api('POST', '/api/phases', { name: 'Good', batchIds: [], isBaseline: true })).json.id;
  const flags = async () => Object.fromEntries((await srv.api('GET', '/api/phases')).json.map((p) => [p.name, p.is_baseline]));
  assert.deepEqual(await flags(), { Good: 1 });
  const b = (await srv.api('POST', '/api/phases', { name: 'Newer', batchIds: [], isBaseline: true })).json.id;
  assert.deepEqual(await flags(), { Good: 0, Newer: 1 });
  await srv.api('PUT', `/api/phases/${b}`, { name: 'Newer', batchIds: [] });
  assert.equal((await flags()).Newer, 1);
  await srv.api('PUT', `/api/phases/${b}`, { name: 'Newer', batchIds: [], isBaseline: false });
  assert.deepEqual(await flags(), { Good: 0, Newer: 0 });
  await srv.api('DELETE', `/api/phases/${a}`); await srv.api('DELETE', `/api/phases/${b}`);
});
