#!/usr/bin/env node
// Checks PerfWatch's k6 integration against a local server whose behaviour is known exactly, so every
// number PerfWatch reports can be compared with what the server itself saw.
//
//   /fast     answers instantly
//   /cap      4 requests at a time, 50 ms each (about 75 requests/s); the rest queue: a known capacity
//   /limited  answers 429 beyond 30 requests per second
//   /cdn      answers with cache headers, mostly HIT
//
// Usage: npm run k6:capacity -- [--json out.json] [--quick]   (about 15 minutes; --quick about 5)
// Needs k6 (PERFWATCH_K6_PATH or on PATH). Exit codes: 0 all checks pass, 1 a check failed.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const JSON_OUT = arg('json') ? path.resolve(arg('json')) : null;
const QUICK = process.argv.includes('--quick');
process.env.PERFWATCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-k6cap-'));
const { normalizeProfile, buildPlan, runK6, k6Version, breakpointResult, loadTestValidity } = await import('../src/tools/k6.js');
const { loadTestCaveats } = await import('../src/reports.js');
const K6 = process.env.PERFWATCH_K6_PATH || 'k6';
const version = await k6Version(K6);
if (!version) { console.error('k6 was not found. Install it or set PERFWATCH_K6_PATH.'); process.exit(1); }

// ---------- the server with known behaviour ----------
const CONC = 4, WORK_MS = 50;
const truth = { cap: [], limited: { ok: 0, refused: 0 }, cdn: { hit: 0, miss: 0 }, fast: 0 };
let inFlight = 0; const queue = []; const recent = [];
let cdnN = 0;
const work = (res) => { inFlight++; setTimeout(() => { truth.cap.push(performance.now() / 1000); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>ok</html>'); inFlight--; if (queue.length) work(queue.shift()); }, WORK_MS); };
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/cap')) return inFlight < CONC ? work(res) : queue.push(res);
  if (req.url.startsWith('/limited')) {
    const t = performance.now(); recent.push(t); while (recent.length && t - recent[0] > 1000) recent.shift();
    if (recent.length > 30) { truth.limited.refused++; res.writeHead(429); return res.end('slow down'); }
    truth.limited.ok++; res.writeHead(200); return res.end('ok');
  }
  if (req.url.startsWith('/cdn')) {
    const hit = ++cdnN % 10 !== 1; // 90% HIT
    truth.cdn[hit ? 'hit' : 'miss']++;
    res.writeHead(200, { 'content-type': 'text/html', 'x-cache': hit ? 'HIT' : 'MISS', age: hit ? '30' : '0' }); return res.end('<html>cdn</html>');
  }
  truth.fast++; res.writeHead(200); res.end('ok');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bestWindow = (stamps, win = 5) => { let b = 0; for (let i = 0, j = 0; i < stamps.length; i++) { while (j < stamps.length && stamps[j] - stamps[i] < win) j++; if (j < stamps.length) b = Math.max(b, (j - i) / (stamps[j] - stamps[i])); } return b; };

// ---------- experiments ----------
const CAPS = { k6MaxVUs: 500, k6MaxDurationMin: 10, k6MaxRps: 2000 };
const checks = [], experiments = [];
const check = (name, pass, detail) => { checks.push({ name, pass, detail }); console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}: ${detail}`); };
const k6Mem = () => { try { if (process.platform !== 'win32') return null; const o = execFileSync('tasklist', ['/FI', 'IMAGENAME eq k6.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' }); const m = o.match(/"([\d,.]+) K"/); return m ? Number(m[1].replace(/[,.]/g, '')) / 1024 : null; } catch { return null; } };

async function exp(name, input) {
  const profile = normalizeProfile({ permission: true, thinkMin: 0, thinkMax: 0, p95Ms: 2000, ...input });
  const { errors, plan } = buildPlan(profile, CAPS);
  if (errors.length) throw new Error(`${name}: ${errors.join(' ')}`);
  const lines = []; let memPeak = 0;
  const timer = setInterval(() => { memPeak = Math.max(memPeak, k6Mem() ?? 0); }, 3000);
  const t0 = Date.now();
  const r = await runK6({ plan, k6Path: K6, workDir: path.join(process.env.PERFWATCH_DATA, name), onLine: (l) => lines.push(l) });
  clearInterval(timer);
  const s = r.summary || {};
  const row = { name, type: profile.type, plannedSec: plan.seconds, wallSec: Math.round((Date.now() - t0) / 1000), exit: r.exitCode, error: r.error, requests: s.requests, rps: s.rps && +s.rps.toFixed(1), peakVUs: s.vusMax,
    p95Ms: s.latency?.p95 && +s.latency.p95.toFixed(1), errorRate: s.errorRate, dropped: s.droppedIterations, statuses: s.statuses, cache: s.cache, generator: r.generator, k6MemMB: memPeak ? Math.round(memPeak) : null,
    peakJourneysPerSec: r.peakThroughput && +r.peakThroughput.toFixed(1), warningLines: lines.length, caveats: loadTestCaveats({ ...s, generator: r.generator }), breakpoint: breakpointResult(profile, r.summary) };
  row.validity = r.summary ? loadTestValidity({ ...s, generator: r.generator, profile, breakpoint: row.breakpoint }) : null;
  experiments.push(row);
  console.log(`\n=== ${name}: ${row.requests} requests, ${row.rps}/s, p95 ${row.p95Ms} ms, dropped ${row.dropped}, CPU avg ${row.generator?.cpuAvg}%, k6 memory ${row.k6MemMB ?? '–'} MB, ${row.wallSec}s`);
  return { r, s, row, lines, profile };
}

const T = QUICK ? 0.25 : 0.5; // minutes of hold for the timed tests
{ // 1. smoke
  const { row } = await exp('smoke', { type: 'smoke', journey: [{ name: 'Fast', url: `${base}/fast` }], thinkMin: 1, thinkMax: 2 });
  check('smoke test completes, no errors', row.exit === 0 && row.errorRate === 0 && row.requests > 20, `${row.requests} requests, error rate ${row.errorRate}, exit ${row.exit}`);
}
{ // 2. load with pauses
  const { row } = await exp('load', { type: 'load', vus: 10, durationMin: T, rampUpMin: 0.25, thinkMin: 0.5, thinkMax: 1, journey: [{ name: 'Fast', url: `${base}/fast` }] });
  check('load test reaches its users with no errors', row.peakVUs === 10 && row.errorRate === 0, `peak ${row.peakVUs} of 10 users, error rate ${row.errorRate}`);
}
{ // 3. constant rate: hits the target with the default settings
  const { row } = await exp('constant-rate', { type: 'constant-rate', vus: 50, durationMin: T, targetRps: 20, thinkMin: 1, thinkMax: 3, journey: [{ name: 'A', url: `${base}/fast` }, { name: 'B', url: `${base}/fast` }] });
  const want = 40, got = row.rps;
  check('constant rate on a healthy generator reads Valid', row.validity?.status === 'valid', `${row.validity?.status} ${(row.validity?.reasons || []).join('; ')}`);
  check('constant rate delivers its target (pauses ignored)', Math.abs(got - want) / want <= 0.05 && row.dropped === 0, `${got}/s of ${want}/s, ${row.dropped} dropped`);
}
{ // 4. breakpoint against known capacity
  truth.cap.length = 0;
  const { row, s } = await exp('breakpoint', { type: 'breakpoint', vus: 300, durationMin: 1, startRps: 10, maxRps: 200, p95Ms: 300, p99Ms: 5000, errorPct: 5, timeoutSec: 10, journey: [{ name: 'Cap', url: `${base}/cap` }] });
  const real = bestWindow(truth.cap), est = row.peakJourneysPerSec;
  check('breakpoint stopped itself when the limit failed', row.breakpoint?.stopped === true, `stopped at ${row.breakpoint?.atSec} s, offering ${row.breakpoint?.journeysPerSec?.toFixed(0)} journeys/s`);
  check('breakpoint reads Failed (valid measurement, limit crossed) or Inconclusive with a reason, never silently Valid', ['failed', 'inconclusive'].includes(row.validity?.status) && (row.validity.status === 'failed' || row.validity.reasons.length > 0), `${row.validity?.status} ${(row.validity?.reasons || []).join('; ')}`);
  check('breakpoint capacity matches the server\'s own best 5 s window (±10%)', est && Math.abs(est - real) / real <= 0.10, `PerfWatch ${est}/s, server saw ${real.toFixed(1)}/s`);
}
{ // 5. rate limiting is counted and explained
  const before = { ...truth.limited };
  const { row, s } = await exp('rate-limited', { type: 'constant-rate', vus: 100, durationMin: QUICK ? 0.15 : 0.3, targetRps: 60, errorPct: 100, checksPct: 0, journey: [{ name: 'Lim', url: `${base}/limited` }] });
  const serverRefused = truth.limited.refused - before.refused, kRefused = row.statuses?.limited ?? 0;
  check('a rate-limited test reads Inconclusive', row.validity?.status === 'inconclusive', `${row.validity?.status}`);
  check('429 answers are counted exactly (±3%)', serverRefused > 50 && Math.abs(kRefused - serverRefused) / serverRefused <= 0.03, `k6 counted ${kRefused}, server sent ${serverRefused}`);
  check('the report warns that the host rate-limited the test', row.caveats.some((c) => /rate-limited/.test(c)), row.caveats.find((c) => /rate-limited/.test(c)) || 'no warning');
}
{ // 6. CDN cache counters
  const before = { ...truth.cdn };
  const { row } = await exp('cdn-cache', { type: 'constant-rate', vus: 50, durationMin: QUICK ? 0.15 : 0.25, targetRps: 40, journey: [{ name: 'Cdn', url: `${base}/cdn` }] });
  const hit = truth.cdn.hit - before.hit, miss = truth.cdn.miss - before.miss;
  check('a test answered mostly by a CDN reads Inconclusive', row.validity?.status === 'inconclusive', `${row.validity?.status}`);
  check('cache hits and misses are counted exactly (±3%)', Math.abs(row.cache.hit - hit) / hit <= 0.03 && Math.abs(row.cache.miss - miss) / Math.max(1, miss) <= 0.1, `k6 hit ${row.cache.hit} / miss ${row.cache.miss}; server hit ${hit} / miss ${miss}`);
  check('the report warns that mostly the CDN was measured', row.caveats.some((c) => /CDN cache/.test(c)), row.caveats.find((c) => /CDN cache/.test(c)) || 'no warning');
}
{ // 7. a dead target cannot flood the log
  const { row } = await exp('dead-target', { type: 'load', vus: 20, durationMin: 0.15, rampUpMin: 0, timeoutSec: 2, journey: [{ name: 'Dead', url: 'http://127.0.0.1:1/' }] });
  check('a dead target logs at most 21 lines', row.warningLines <= 21, `${row.warningLines} lines reached the log, ${row.statuses?.network} network errors counted`);
}
if (!QUICK) {
  const spike = await exp('spike', { type: 'spike', vus: 30, durationMin: 0.5, journey: [{ name: 'Cap', url: `${base}/cap` }] });
  check('spike test runs to the end', spike.row.exit === 0 || spike.row.exit === 99, `exit ${spike.row.exit}, p95 ${spike.row.p95Ms} ms, dropped ${spike.row.dropped}`);
  const stress = await exp('stress', { type: 'stress', vus: 20, durationMin: 0.5, journey: [{ name: 'Cap', url: `${base}/cap` }] });
  check('stress test runs to the end', stress.row.exit === 0 || stress.row.exit === 99, `exit ${stress.row.exit}, p95 ${stress.row.p95Ms} ms, dropped ${stress.row.dropped}`);
}
server.close();

const failed = checks.filter((c) => !c.pass);
console.log(`\n${failed.length ? `FAIL: ${failed.length} of ${checks.length} checks failed` : `PASS: all ${checks.length} checks passed`} (k6 ${version})`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ verdict: failed.length ? 'FAIL' : 'PASS', fails: failed.map((c) => `${c.name}: ${c.detail}`), k6: version, checks, experiments, serverTruth: { capWindow: bestWindow(truth.cap), limited: truth.limited, cdn: truth.cdn } }, null, 2));
process.exit(failed.length ? 1 : 0);
