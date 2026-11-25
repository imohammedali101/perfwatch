import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { K6_TYPES } from '../presets.js';
import { validUrl, killTree, runCommand, safeRmSync, fetchWithTimeout, lineSplitter } from '../util.js';
import { trackChild } from './procs.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'k6-script.js');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const s = (sec) => `${Math.max(1, Math.round(sec))}s`;
const clampNum = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };

export function normalizeProfile(input = {}) {
  const used = new Set();
  const journey = (Array.isArray(input.journey) ? input.journey : []).map((st, i) => {
    let name = String(st.name || `Step ${i + 1}`).replace(/[^A-Za-z0-9 _.\-]/g, '').trim().slice(0, 40) || `Step ${i + 1}`;
    while (used.has(name)) name += ' 2';
    used.add(name);
    return {
      name,
      method: METHODS.includes(String(st.method).toUpperCase()) ? String(st.method).toUpperCase() : 'GET',
      url: String(st.url || '').trim(),
      expectStatus: clampNum(st.expectStatus, 200, 100, 599),
      expectText: String(st.expectText || '').slice(0, 200),
      body: st.body ? String(st.body).slice(0, 20000) : '',
    };
  });
  const headers = {};
  for (const [k, v] of Object.entries(input.headers || {})) if (k.trim()) headers[k.trim()] = String(v);
  return {
    type: K6_TYPES[input.type] ? input.type : 'load',
    vus: Math.round(clampNum(input.vus, 10, 1, 100000)),
    durationMin: clampNum(input.durationMin, 5, 0.5, 1440),
    rampUpMin: clampNum(input.rampUpMin, 1, 0, 120),
    targetRps: clampNum(input.targetRps, 10, 0.1, 1e6),
    startRps: clampNum(input.startRps, 1, 0.1, 1e6),
    maxRps: clampNum(input.maxRps, 100, 0.1, 1e6),
    thinkMin: clampNum(input.thinkMin, 1, 0, 60),
    thinkMax: clampNum(input.thinkMax, 3, 0, 60),
    p95Ms: clampNum(input.p95Ms, 800, 1, 600000),
    p99Ms: clampNum(input.p99Ms, 1500, 1, 600000),
    errorPct: clampNum(input.errorPct, 1, 0, 100),
    checksPct: clampNum(input.checksPct, 99, 0, 100),
    minRpsPct: clampNum(input.minRpsPct, 95, 50, 100), // constant-rate: share of the target rate that must be reached for the result to count
    abortOnFail: !!input.abortOnFail,
    permission: !!input.permission,
    timeoutSec: clampNum(input.timeoutSec, 30, 1, 300),
    headers,
    journey,
  };
}

/** Builds k6 options and checks them against safety limits. Returns { errors, plan }. */
export function buildPlan(p, settings) {
  const errors = [];
  const capVUs = settings.k6MaxVUs, capMin = settings.k6MaxDurationMin, capRps = settings.k6MaxRps;
  if (!p.journey.length) errors.push('Add at least one request to the journey.');
  for (const st of p.journey) {
    if (!validUrl(st.url)) errors.push(`"${st.name}" needs a full http(s) URL.`);
  }
  if (!p.permission) errors.push('Tick the box confirming you own these sites or have permission to load test them.');
  const hold = p.durationMin * 60, ramp = p.rampUpMin * 60;
  let scenario, seconds, peakVUs, peakRps = null;

  switch (p.type) {
    case 'smoke':
      peakVUs = Math.min(2, p.vus); seconds = 60;
      scenario = { executor: 'constant-vus', vus: peakVUs, duration: '60s' };
      break;
    case 'load': {
      const down = Math.max(30, ramp / 2);
      peakVUs = p.vus; seconds = ramp + hold + down;
      scenario = { executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [
        { duration: s(ramp || 1), target: p.vus }, { duration: s(hold), target: p.vus }, { duration: s(down), target: 0 }] };
      break;
    }
    case 'stress': {
      const levels = [0.5, 1, 1.5, 2].map((f) => Math.max(1, Math.round(p.vus * f)));
      const stages = [];
      for (const l of levels) stages.push({ duration: '30s', target: l }, { duration: s(hold / 4), target: l });
      stages.push({ duration: '60s', target: 0 });
      peakVUs = levels[3]; seconds = 4 * 30 + hold + 60;
      scenario = { executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages };
      break;
    }
    case 'spike': {
      const base = Math.max(1, Math.round(p.vus * 0.1));
      peakVUs = p.vus; seconds = 60 + 10 + hold + 10 + 60 + 30;
      scenario = { executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [
        { duration: '60s', target: base }, { duration: '10s', target: p.vus }, { duration: s(hold), target: p.vus },
        { duration: '10s', target: base }, { duration: '60s', target: base }, { duration: '30s', target: 0 }] };
      break;
    }
    case 'soak':
      peakVUs = p.vus; seconds = 120 + hold + 120;
      scenario = { executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [
        { duration: '120s', target: p.vus }, { duration: s(hold), target: p.vus }, { duration: '120s', target: 0 }] };
      break;
    case 'constant-rate':
      peakVUs = p.vus; seconds = hold; peakRps = p.targetRps * p.journey.length;
      scenario = { executor: 'constant-arrival-rate', rate: Math.round(p.targetRps * 100), timeUnit: '100s', duration: s(hold),
        preAllocatedVUs: Math.max(1, Math.min(p.vus, Math.ceil(p.targetRps * 2))), maxVUs: p.vus };
      break;
    case 'breakpoint':
      peakVUs = p.vus; seconds = hold; peakRps = p.maxRps * p.journey.length;
      scenario = { executor: 'ramping-arrival-rate', startRate: Math.round(p.startRps * 100), timeUnit: '100s',
        preAllocatedVUs: Math.max(1, Math.min(p.vus, 20)), maxVUs: p.vus,
        stages: [{ duration: s(hold), target: Math.round(p.maxRps * 100) }] };
      break;
  }

  if (peakVUs > capVUs) errors.push(`This test peaks at ${peakVUs} virtual users, above your limit of ${capVUs}. Lower the users or raise the limit in Settings.`);
  if (seconds / 60 > capMin) errors.push(`This test lasts about ${Math.ceil(seconds / 60)} minutes, above your limit of ${capMin}. Shorten it or raise the limit in Settings.`);
  if (peakRps && peakRps > capRps) errors.push(`This test reaches about ${Math.round(peakRps)} requests per second, above your limit of ${capRps}.`);
  if (p.thinkMax < p.thinkMin) errors.push('Maximum think time must be at least the minimum.');

  const abort = p.type === 'breakpoint' || p.abortOnFail;
  const thresholds = {
    http_req_failed: [{ threshold: `rate<${p.errorPct / 100}`, abortOnFail: abort, delayAbortEval: '20s' }],
    http_req_duration: [{ threshold: `p(95)<${p.p95Ms}`, abortOnFail: abort, delayAbortEval: '20s' }, `p(99)<${p.p99Ms}`],
    checks: [`rate>=${p.checksPct / 100}`],
  };
  // Dummy thresholds make k6 report per-step numbers in the summary.
  for (const st of p.journey) {
    thresholds[`http_req_duration{name:${st.name}}`] = ['max>=0'];
    thresholds[`http_req_failed{name:${st.name}}`] = ['rate>=0'];
  }

  const options = {
    scenarios: { main: scenario },
    thresholds,
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'count'],
    userAgent: 'PerfWatch-k6/1.0 (authorized load test)',
  };
  return {
    errors,
    plan: { options, seconds: Math.round(seconds), peakVUs, peakRps, journey: p.journey, headers: p.headers,
      // Rate-paced tests: the arrival rate sets the pace. Pauses would only multiply the users needed
      // (measured: 1-3 s pauses cut a 40 req/s constant-rate test to 22 req/s with 220 journeys dropped).
      thinkMin: RATE_PACED.includes(p.type) ? 0 : p.thinkMin, thinkMax: RATE_PACED.includes(p.type) ? 0 : p.thinkMax, timeout: `${p.timeoutSec}s` },
  };
}

/**
 * For a breakpoint test: the request rate reached when a limit failed and k6 stopped the test.
 * The ramp is linear, so the rate at the stop time is exact; the limit itself was crossed shortly
 * before (k6 judges thresholds over the run so far, after a 20 s grace period).
 */
export function breakpointResult(p, s) {
  if (p?.type !== 'breakpoint' || !s) return null;
  const hold = p.durationMin * 60;
  const failed = (s.thresholds || []).filter((t) => !t.ok).map((t) => `${t.metric} ${t.expr}`);
  const stopped = failed.length > 0 && s.durationSec < hold - 1;
  const jps = p.startRps + ((p.maxRps - p.startRps) * Math.min(s.durationSec, hold)) / hold;
  return { stopped, atSec: Math.round(s.durationSec), journeysPerSec: jps, requestsPerSec: jps * p.journey.length, failed };
}

/**
 * One verdict for a finished load test, from what was measured:
 *   valid        the site was measured and every limit held;
 *   failed       the site was measured and a limit failed (or a breakpoint stopped the ramp);
 *   inconclusive this computer, the CDN or the host's protection shaped the result, so it says nothing reliable about the site.
 * `k` is the stored k6 metrics (summary plus generator, profile, breakpoint). Pure: old stored results get a verdict too.
 */
export function loadTestValidity(k) {
  const reasons = [];
  const g = k.generator;
  if (g?.cpuAvg >= 80 || g?.cpuMax >= 95) reasons.push(`this computer's CPU was ${g.cpuAvg >= 80 ? `${g.cpuAvg}% on average` : `${g.cpuMax}% at its peak`}, so response times may measure it instead of the site`);
  if (k.droppedIterations > 0 && !k.breakpoint?.stopped) reasons.push(`${k.droppedIterations} journeys could not be started, so the planned load was not reached`);
  const p = k.profile;
  if (p?.type === 'constant-rate' && k.durationSec > 0 && Number.isFinite(k.iterations)) {
    const want = Number(p.targetRps), got = k.iterations / k.durationSec, need = (Number(p.minRpsPct) || 95) / 100;
    if (want > 0 && got < want * need) reasons.push(`only ${got.toFixed(1)} journeys/s were completed against a target of ${want}/s`);
  }
  const refused = (k.statuses?.forbidden || 0) + (k.statuses?.limited || 0);
  if (refused) reasons.push(`the host refused or rate-limited ${refused} requests (403/429)`);
  const c = k.cache, total = c ? c.hit + c.miss + c.unknown : 0;
  if (total && c.hit / total > 0.5) reasons.push(`${Math.round((c.hit / total) * 100)}% of responses came from a CDN cache`);
  if (reasons.length) return { status: 'inconclusive', reasons };
  const failed = k.thresholdsPassed === false || !!k.breakpoint?.stopped;
  return { status: failed ? 'failed' : 'valid', reasons: [] };
}

export async function k6Version(k6Path) {
  const r = await runCommand(k6Path || 'k6', ['version'], { timeoutMs: 15000 });
  return r.code === 0 ? r.stdout.trim().split('\n')[0] : null;
}

const vals = (m, k) => m?.[k]?.values || {};
const count = (m, k) => vals(m, k).count ?? 0;
const pickTrend = (v) => ({ min: v.min, med: v.med, avg: v.avg, p90: v['p(90)'], p95: v['p(95)'], p99: v['p(99)'], max: v.max });

export function parseSummary(data) {
  const m = data?.metrics || {};
  const thresholds = [];
  const steps = [];
  for (const [name, metric] of Object.entries(m)) {
    for (const [expr, t] of Object.entries(metric.thresholds || {})) {
      if (expr === 'max>=0' || expr === 'rate>=0') continue;
      thresholds.push({ metric: name, expr, ok: !!t.ok });
    }
    const sm = name.match(/^http_req_duration\{name:(.+)\}$/);
    if (sm) {
      const v = metric.values || {};
      steps.push({ name: sm[1], count: v.count, ...pickTrend(v), errorRate: vals(m, `http_req_failed{name:${sm[1]}}`).rate ?? null });
    }
  }
  const phase = (k) => ({ avg: vals(m, k).avg ?? null, p95: vals(m, k)['p(95)'] ?? null });
  return {
    requests: vals(m, 'http_reqs').count ?? 0,
    rps: vals(m, 'http_reqs').rate ?? 0,
    iterations: vals(m, 'iterations').count ?? 0,
    vusMax: vals(m, 'vus_max').max ?? vals(m, 'vus_max').value ?? null,
    durationSec: (data?.state?.testRunDurationMs ?? 0) / 1000,
    latency: pickTrend(vals(m, 'http_req_duration')),
    phases: { blocked: phase('http_req_blocked'), connecting: phase('http_req_connecting'), tls: phase('http_req_tls_handshaking'),
      sending: phase('http_req_sending'), waiting: phase('http_req_waiting'), receiving: phase('http_req_receiving') },
    errorRate: vals(m, 'http_req_failed').rate ?? null,
    checks: { rate: vals(m, 'checks').rate ?? null, passes: vals(m, 'checks').passes ?? 0, fails: vals(m, 'checks').fails ?? 0 },
    dataReceivedMB: (vals(m, 'data_received').count ?? 0) / 1048576,
    dataSentMB: (vals(m, 'data_sent').count ?? 0) / 1048576,
    thresholds,
    thresholdsPassed: thresholds.every((t) => t.ok),
    steps,
    // Iterations k6 could not start (too few VUs or too little time): the target load was not reached.
    droppedIterations: vals(m, 'dropped_iterations').count ?? 0,
    cache: { hit: count(m, 'pw_cache_hit'), miss: count(m, 'pw_cache_miss'), unknown: count(m, 'pw_cache_unknown') },
    statuses: { ok: count(m, 'pw_status_2xx'), redirect: count(m, 'pw_status_3xx'), forbidden: count(m, 'pw_status_403'), limited: count(m, 'pw_status_429'),
      client: count(m, 'pw_status_4xx'), server: count(m, 'pw_status_5xx'), network: count(m, 'pw_status_network') },
  };
}

/**
 * Samples this computer's CPU while k6 runs. If the load generator is saturated, response times
 * measure this machine rather than the site. Returns stop() -> { cpuAvg, cpuMax, samples, cores }.
 */
export function cpuSampler(everyMs = 5000) {
  const snap = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return { idle: a.idle + c.times.idle, total: a.total + t }; }, { idle: 0, total: 0 });
  let prev = snap();
  const busy = [];
  const timer = setInterval(() => {
    const cur = snap(), dt = cur.total - prev.total;
    if (dt > 0) busy.push(Math.round((1 - (cur.idle - prev.idle) / dt) * 100));
    prev = cur;
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    return { cpuAvg: busy.length ? Math.round(busy.reduce((a, b) => a + b, 0) / busy.length) : null, cpuMax: busy.length ? Math.max(...busy) : null, samples: busy.length, cores: os.cpus().length };
  };
}

/**
 * Highest rate of completed journeys sustained over any window of at least 5 s, from k6's
 * once-a-second progress lines. Once a site saturates, completions plateau at its real capacity,
 * so this is the most direct capacity measure available without server access.
 */
export function peakThroughput(samples, windowSec = 5) {
  let best = null;
  for (let i = 0, j = 0; i < samples.length; i++) {
    while (j < samples.length && samples[j].t - samples[i].t < windowSec) j++;
    if (j === samples.length) break;
    const rate = (samples[j].it - samples[i].it) / (samples[j].t - samples[i].t);
    if (best == null || rate > best) best = rate;
  }
  return best;
}

const RATE_PACED = ['constant-rate', 'breakpoint'];
const MAX_WARNINGS = 20;

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

/**
 * Asks k6 to stop through its REST API. Unlike a signal, this works the same on every OS and lets k6
 * run handleSummary, so partial results are kept. Returns false if k6 did not accept the request.
 */
async function stopViaApi(address) {
  try {
    const res = await fetchWithTimeout(`http://${address}/v1/status`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { type: 'status', id: 'default', attributes: { stopped: true } } }),
    }, 5000);
    return res.ok;
  } catch { return false; }
}

/** Runs k6. Resolves { ok, error, exitCode, summary }. Never rejects. */
export async function runK6({ plan, k6Path, workDir, control = {}, onProgress = () => {}, onLine = () => {} }) {
  // A Stop can arrive while the port is being chosen, before k6 exists; remember it.
  let stopEarly = false;
  control.kill = () => { stopEarly = true; };
  let address = null;
  try { address = `127.0.0.1:${await freePort()}`; } catch { /* no API: stop falls back to signals */ }
  if (stopEarly) return { ok: false, error: 'Stopped by user', exitCode: null, summary: null };
  return new Promise((resolve) => {
    fs.mkdirSync(workDir, { recursive: true });
    const cfgPath = path.join(workDir, 'k6-config.json');
    const sumPath = path.join(workDir, 'k6-summary.json');
    fs.writeFileSync(cfgPath, JSON.stringify(plan));
    safeRmSync(sumPath);

    let child;
    try {
      child = spawn(k6Path || 'k6', ['run', '--no-color', ...(address ? ['--address', address] : []), SCRIPT], {
        env: { ...process.env, PW_CONFIG: cfgPath, PW_SUMMARY: sumPath, K6_NO_USAGE_REPORT: 'true' },
        windowsHide: true,
      });
    } catch (e) { resolve({ ok: false, error: `Could not start k6: ${e.message}` }); return; }

    trackChild(child.pid, true); // found and stopped on the next start if PerfWatch dies mid-test
    const stopSampler = cpuSampler();
    let tail = '', stopping = false, done = false, warned = 0, suppressed = 0;
    const progressSamples = [];
    const hardLimit = setTimeout(() => stop('Exceeded planned duration by more than 5 minutes'), (plan.seconds + 300) * 1000);
    let stopReason = null;
    async function stop(reason) {
      if (stopping) return;
      stopping = true; stopReason = reason;
      const asked = address && await stopViaApi(address);
      if (!asked && process.platform !== 'win32') { try { child.kill('SIGINT'); } catch { /* ignore */ } } // graceful on POSIX
      setTimeout(() => { if (!done) killTree(child.pid); }, asked || process.platform !== 'win32' ? 20000 : 0).unref(); // never keeps the process alive
    }
    control.kill = () => stop('Stopped by user');

    const handleLine = (line) => {
      const l = line.trim();
      if (!l) return;
      const pm = l.match(/running \((?:(\d+)h)?(?:(\d+)m)?([\d.]+)s\), (\d+)\/(\d+) VUs, (\d+) complete/);
      if (pm) {
        const p = { elapsedSec: (+pm[1] || 0) * 3600 + (+pm[2] || 0) * 60 + parseFloat(pm[3]), vus: +pm[4], iterations: +pm[6] };
        progressSamples.push({ t: p.elapsedSec, it: p.iterations });
        onProgress(p);
      } else if (/level=(error|warning)/.test(l)) {
        // k6 warns once per failed request; on a failing site that is thousands per second. Keep a sample.
        if (warned < MAX_WARNINGS) { warned++; onLine(l.replace(/^time="[^"]+"\s*/, '')); } else suppressed++;
      }
    };
    // Each stream has its own line buffer: a chunk can end mid-line, and a line cut in two would be lost or miscounted.
    const reader = () => { const split = lineSplitter(handleLine); return { data: (buf) => { const t = buf.toString(); tail = (tail + t).slice(-4000); split.push(t); }, end: split.end }; };
    const stdoutLines = reader(), stderrLines = reader();
    child.stdout.on('data', stdoutLines.data);
    child.stderr.on('data', stderrLines.data);
    child.on('error', (e) => finish(-1, `Could not start k6 (${e.message}). Install k6 and set its path in Settings.`));
    child.on('close', (code) => { stdoutLines.end(); stderrLines.end(); finish(code); });

    function finish(code, err) {
      if (done) return;
      done = true;
      clearTimeout(hardLimit);
      trackChild(child.pid, false);
      let summary = null;
      try { summary = parseSummary(JSON.parse(fs.readFileSync(sumPath, 'utf8'))); } catch { /* no summary */ }
      if (suppressed) onLine(`${suppressed.toLocaleString('en-US')} more k6 warnings were not logged (usually one per failed request; the report counts errors by type).`);
      let error = err || null;
      if (!error && stopReason) error = stopReason;
      else if (!error && code !== 0 && code !== 99) error = `k6 exited with code ${code}: ${tail.trim().split('\n').slice(-2).join(' ')}`.slice(0, 400);
      resolve({ ok: !!summary && !error, error, exitCode: code, summary, generator: stopSampler(), peakThroughput: peakThroughput(progressSamples) });
    }
  });
}
