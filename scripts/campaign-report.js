// Turns the results of a campaign into a report and a list of findings. Pure functions, so the rules
// are unit-tested. Every finding comes from a fixed rule on measured data; nothing here is judgment.
//
// phase result: { id, name, status: 'PASS'|'FAIL'|'INCONCLUSIVE'|'ERROR'|'TIMEOUT'|'SKIPPED', seconds, json, log, fails }
const SEVERITY = { high: 0, medium: 1, low: 2, info: 3 };
const f1 = (x, d = 1) => (x == null || Number.isNaN(x) ? '–' : Number(x).toFixed(d));
const mins = (s) => `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
const cell = (c) => String(c ?? '–').replace(/\|/g, '/');
const table = (head, rows) => rows.length ? [`| ${head.map(cell).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n') : '_No data._';

const finding = (severity, phase, title, evidence, suggestion) => ({ severity, phase, title, evidence, suggestion });

// ---------- rules per phase ----------
function accuracyFindings(p) {
  const out = [], j = p.json;
  if (!j) return out;
  const full = j.evaluations?.[0], five = j.evaluations?.find((e) => e.take === 5 && e.take !== full?.take);
  for (const [m, x] of Object.entries(full?.aa || {})) {
    const rate = x.pairs ? x.alarms / x.pairs : 0;
    if (rate > 0.05) out.push(finding('high', p.id, `False alarms for ${m}: ${(rate * 100).toFixed(0)}% of identical comparisons`, `${x.alarms} of ${x.pairs} pairs; p95 difference ${f1(x.p95Diff, 2)}, current minimum change ${j.mde?.[m]}`, `Raise METRICS.${m}.mde in src/presets.js to about ${f1(x.p95Diff * 1.25, 0)}.`));
  }
  for (const d of full?.detection || []) {
    if (d.primary && d.worse < d.n) out.push(finding('high', p.id, `Known regression missed: ${d.regression} (${d.metric})`, `${d.worse} of ${d.n} batches called it Worse`, 'Check the minimum change and significance rule in assessChange (src/stats.js).'));
  }
  const lcp = full?.detection?.find((d) => d.metric === 'lcp'), lcp5 = five?.detection?.find((d) => d.metric === 'lcp');
  if (lcp && lcp5 && lcp.n && lcp.worse / lcp.n - lcp5.worse / lcp5.n >= 0.2) {
    out.push(finding('medium', p.id, `More runs help LCP: ${(lcp5.worse / lcp5.n * 100).toFixed(0)}% detected with 5 runs, ${(lcp.worse / lcp.n * 100).toFixed(0)}% with ${full.take}`, 'Same data, first 5 runs versus all runs', `Make ${full.take} runs the default in the plan form (public/assets/app.js) and README, or document it for LCP-driven decisions.`));
  } else if (lcp && lcp5) {
    out.push(finding('info', p.id, `Run count and LCP detection: ${(lcp5.worse / lcp5.n * 100).toFixed(0)}% with 5 runs, ${(lcp.worse / lcp.n * 100).toFixed(0)}% with ${full.take}`, 'Same data, first 5 runs versus all runs', 'No change to the default run count is justified by this data.'));
  }
  if (j.failedAttempts > 0) out.push(finding('medium', p.id, `${j.failedAttempts} Lighthouse attempts failed on a local, stable page`, `${j.batches} batches`, 'Look at the failure messages in the phase log; a stable local page should not fail.'));
  return out;
}

function enduranceFindings(p) {
  const out = [], j = p.json;
  if (!j) return out;
  if (j.chrome?.leftAfterLastBatch > 0) out.push(finding('high', p.id, `${j.chrome.leftAfterLastBatch} PerfWatch Chrome process(es) left after the last batch`, `maximum alive during the run: ${j.chrome.maxProcsDuringRun}`, 'Check finish() in src/tools/lighthouse.js and cleanupOrphans in src/tools/procs.js.'));
  const total = (j.runs?.ok || 0) + (j.runs?.failed || 0);
  if (total && j.runs.failed / total > 0.02) out.push(finding('high', p.id, `Failed runs: ${(j.runs.failed / total * 100).toFixed(1)}% of ${total}`, `${j.runs.failed} failed`, 'Inspect the failure messages in the phase log; consider the Lighthouse timeout (settings.lighthouseTimeoutSec).'));
  const d = j.durationsSec;
  if (d && d.firstThirdMean && Math.abs(d.lastThirdMean - d.firstThirdMean) / d.firstThirdMean > 0.10) out.push(finding('medium', p.id, `Batch duration drifted ${f1(((d.lastThirdMean - d.firstThirdMean) / d.firstThirdMean) * 100)}% over the run`, `first third ${f1(d.firstThirdMean)} s, last third ${f1(d.lastThirdMean)} s`, 'A slowdown over time points to accumulating cost (temp files, database, Chrome profile); compare tmp_entries and db_mb in the CSV.'));
  const b = j.benchmarkIndex;
  if (b && b.firstThirdMedian && Math.abs(b.lastThirdMedian - b.firstThirdMedian) / b.firstThirdMedian > 0.10) out.push(finding('low', p.id, `Machine speed (benchmarkIndex) drifted ${f1(((b.lastThirdMedian - b.firstThirdMedian) / b.firstThirdMedian) * 100)}%`, `${f1(b.firstThirdMedian, 0)} → ${f1(b.lastThirdMedian, 0)}`, 'Thermal throttling or background load; the existing per-run flag already warns, consider the pre-run quiet check.'));
  if (j.memory?.sysFreeMin != null && j.memory.sysFreeMin < 1000) out.push(finding('medium', p.id, `System memory fell to ${j.memory.sysFreeMin} MB free`, 'Chrome per audit plus the server', 'Check Chrome flags in src/tools/lh-child.js.'));
  return out;
}

function k6Findings(p) {
  const out = [], j = p.json;
  if (!j) return out;
  for (const c of j.checks || []) if (!c.pass) out.push(finding('high', p.id, `k6 check failed: ${c.name}`, c.detail, 'See src/tools/k6.js and scripts/k6-capacity.js.'));
  for (const e of j.experiments || []) {
    if (e.generator?.cpuAvg >= 80 && e.name !== 'dead-target') out.push(finding('medium', p.id, `This computer was the bottleneck in "${e.name}" (CPU ${e.generator.cpuAvg}%)`, `${e.rps} requests/s`, 'Lower the default user cap (k6MaxVUs in src/db.js) or document the limit.'));
    // k6 itself needs about 30 MB; only a high count of users says anything about the cost per user.
    if (e.k6MemMB && e.peakVUs >= 30 && e.name !== 'dead-target' && (e.k6MemMB - 40) / e.peakVUs > 2) out.push(finding('low', p.id, `k6 used ${f1((e.k6MemMB - 40) / e.peakVUs)} MB per user in "${e.name}"`, `${e.k6MemMB} MB for ${e.peakVUs} users`, 'Check responseType settings in src/tools/k6-script.js.'));
  }
  return out;
}

function faultFindings(p) {
  const out = [], j = p.json;
  if (!j) return out;
  for (const c of j.checks || []) if (!c.pass) out.push(finding('high', p.id, `Fault check failed: ${c.name}`, c.detail, 'See src/runner.js recoverOnStartup / abandonBatch and src/tools/procs.js.'));
  if (j.timings?.stopSec > 3) out.push(finding('low', p.id, `Stop took ${f1(j.timings.stopSec)} s`, 'target: under 3 s', 'Check control.kill in src/tools/lighthouse.js.'));
  if (j.timings?.chromeGoneAfterKillSec > 5) out.push(finding('low', p.id, `Chrome took ${f1(j.timings.chromeGoneAfterKillSec)} s to close after the server was killed`, 'the worker closes it when its parent disappears', 'Check the disconnect handler in src/tools/lh-child.js.'));
  return out;
}

function soakFindings(p) {
  const out = [], j = p.json;
  if (!j) return out;
  for (const f of j.fails || []) out.push(finding('high', p.id, `Soak: ${f}`, `${j.batches} batches over ${j.hours} h`, 'See the CSV and scripts/soak-judge.js.'));
  if (j.poll?.status?.p95 > 25) out.push(finding(j.poll.status.p95 > 50 ? 'high' : 'low', p.id, `Status polling p95 is ${f1(j.poll.status.p95)} ms`, 'polled every 2 s by every open dashboard', 'Profile status() in src/server.js (batchSummary queries).'));
  if (j.poll?.report?.p95 > 500) out.push(finding('medium', p.id, `Batch report p95 is ${f1(j.poll.report.p95, 0)} ms while batches run`, `${j.poll.report.n} requests`, 'Profile buildReport in src/reports.js.'));
  if (j.loopP99Ms?.median > 100) out.push(finding('medium', p.id, `Event-loop delay p99 median is ${f1(j.loopP99Ms.median, 0)} ms`, `max ${f1(j.loopP99Ms.max, 0)} ms`, 'Look for synchronous work in the runner or reports (diagnostics: eventLoopDelayMs).'));
  // Backup time is measured and asserted at year scale by test/perf/scale.test.js; extrapolating one sample proved unreliable.
  const g = j.growth?.projectedYear;
  if (g) out.push(finding('info', p.id, `A year of 15-minute batches projects to ${f1(g.dbMB, 0)} MB`, `${(j.growth.dbMBPerBatch * 1024).toFixed(1)} KB per batch; backup ${j.growth.backupMs} ms (median of 3) at ${f1(j.growth.dbMB)} MB`, 'No action needed.'));
  if (j.dashboard?.consoleErrors) out.push(finding('high', p.id, `The open dashboard logged ${j.dashboard.consoleErrors} console error(s)`, j.dashboard.firstError, 'Reproduce in a browser; see public/assets/app.js.'));
  if (j.memory?.retainedEnd != null && j.memory.rssEnd != null) out.push(finding('info', p.id, `Memory at the end: process ${f1(j.memory.rssEnd)} MB, retained after collection ${f1(j.memory.retainedEnd)} MB`, `${j.batches} batches`, 'Baseline for the next campaign.'));
  return out;
}

const RULES = { accuracy: accuracyFindings, endurance: enduranceFindings, k6: k6Findings, faults: faultFindings, soak: soakFindings };

/** A smoke run that only fails on its (meaningless at that size) statistics is a success; anything unproven is not. */
export const exitCodeFor = (verdict) => (verdict === 'ALL PASSED' || verdict === 'SMOKE OK' ? 0 : 1);

/** @returns {{ markdown: string, findings: object[], verdict: string }} */
export function buildReport({ env, phases, startedAt, finishedAt, mode }) {
  const findings = [];
  for (const p of phases) {
    if (['ERROR', 'TIMEOUT'].includes(p.status)) findings.push(finding('high', p.id, `Phase ${p.status.toLowerCase()}: ${p.name}`, (p.fails || []).join('; ') || 'see the phase log', 'Read the log in the phase folder.'));
    else if (p.status === 'FAIL' && !(p.json && (p.json.fails?.length || p.json.checks))) findings.push(finding('high', p.id, `Phase failed: ${p.name}`, 'no details in its summary', 'Read the log in the phase folder.'));
    findings.push(...(RULES[p.id]?.(p) || []));
  }
  // A smoke run is far too short for statistics: only whether every phase ran and produced results matters.
  const STATISTICAL = ['accuracy', 'endurance', 'soak'];
  if (mode === 'smoke') for (const x of findings) if (STATISTICAL.includes(x.phase) && x.severity !== 'info') { x.severity = 'info'; x.title = `(smoke size, not meaningful) ${x.title}`; }
  findings.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  const bad = phases.filter((p) => ['ERROR', 'TIMEOUT'].includes(p.status) || (p.status === 'FAIL' && (mode !== 'smoke' || !STATISTICAL.includes(p.id))));
  const verdict = bad.length ? 'ATTENTION NEEDED' : mode === 'smoke' ? 'SMOKE OK' : phases.some((p) => p.status === 'INCONCLUSIVE') ? 'INCONCLUSIVE' : 'ALL PASSED';

  const md = [];
  md.push(`# PerfWatch campaign report${mode === 'smoke' ? ' (smoke run: shortened phases)' : ''}`, '');
  md.push(`**Verdict: ${verdict}.** ${phases.length} phases, ${mins((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000)}, started ${startedAt}.`, '');
  md.push('## Phases', '', table(['Phase', 'Result', 'Time', 'Notes'], phases.map((p) => [p.name, p.status, mins(p.seconds || 0), (p.fails || []).slice(0, 2).join('; ')])), '');
  md.push('## Findings and proposed upgrades', '');
  md.push(findings.length ? table(['Severity', 'Phase', 'Finding', 'Evidence', 'Proposed change'], findings.map((x) => [x.severity.toUpperCase(), x.phase, x.title, x.evidence, x.suggestion])) : '_No findings._', '');
  md.push('## Environment', '', table(['Item', 'Value'], Object.entries(env || {})), '');
  for (const p of phases) {
    md.push(`## ${p.name}`, '', `Result **${p.status}** in ${mins(p.seconds || 0)}. Log: \`${p.log || '–'}\`.`, '');
    const j = p.json;
    if (!j) { md.push('_No summary produced._', ''); continue; }
    if (p.id === 'accuracy') {
      for (const ev of j.evaluations || []) {
        md.push(`**${ev.take} runs per test**`, '', table(['Metric', 'Pairs', 'False alarms', 'p95 change in median', 'Current minimum change'], Object.entries(ev.aa).map(([m, x]) => [m, x.pairs, `${x.alarms} (${x.pairs ? Math.round(100 * x.alarms / x.pairs) : 0}%)`, f1(x.p95Diff, 2), j.mde?.[m]])), '');
        md.push(table(['Known regression', 'Metric', 'Called Worse'], ev.detection.map((d) => [d.regression, d.metric, `${d.worse}/${d.n} (${d.n ? Math.round(100 * d.worse / d.n) : 0}%)`])), '');
      }
    } else if (p.id === 'k6') {
      md.push(table(['Experiment', 'Requests/s', 'p95 ms', 'Dropped', 'Generator CPU', 'k6 MB', 'Highest sustained'], (j.experiments || []).map((e) => [e.name, e.rps, e.p95Ms, e.dropped, e.generator?.cpuAvg != null ? `${e.generator.cpuAvg}%` : '–', e.k6MemMB, e.peakJourneysPerSec])), '', table(['Check', 'Result', 'Detail'], (j.checks || []).map((c) => [c.name, c.pass ? 'PASS' : 'FAIL', c.detail])), '');
    } else if (p.id === 'faults') {
      md.push(table(['Check', 'Result', 'Detail'], (j.checks || []).map((c) => [c.name, c.pass ? 'PASS' : 'FAIL', c.detail])), '');
    } else {
      md.push(table(['Measure', 'Value'], [
        ['Batches', `${j.batches} (${f1(j.batchesPerHour, 0)} per hour), failed ${j.batchesFailed}`],
        ['Memory (process / retained after collection)', `${f1(j.memory?.rssEnd)} MB / ${f1(j.memory?.retainedEnd)} MB`],
        ['Lowest free system memory', `${j.memory?.sysFreeMin} MB`],
        ['Event-loop delay p99 (median / max)', `${f1(j.loopP99Ms?.median, 0)} / ${f1(j.loopP99Ms?.max, 0)} ms`],
        ['Open handles (floor)', j.handlesFloor],
        ['Batch duration (p50 / p95; first vs last third)', j.durationsSec ? `${j.durationsSec.p50} / ${j.durationsSec.p95} s; ${j.durationsSec.firstThirdMean} → ${j.durationsSec.lastThirdMean} s` : '–'],
        ['Runs (ok / failed)', j.runs ? `${j.runs.ok} / ${j.runs.failed}` : '–'],
        ['Chrome (max alive / left after)', j.chrome ? `${j.chrome.maxProcsDuringRun} / ${j.chrome.leftAfterLastBatch}` : '–'],
        ['Machine speed drift', j.benchmarkIndex ? `${f1(j.benchmarkIndex.firstThirdMedian, 0)} → ${f1(j.benchmarkIndex.lastThirdMedian, 0)}` : '–'],
        ['Polling latency (p50 / p95) status, plans, report, results', j.poll ? ['status', 'plans', 'report', 'results'].map((k) => `${k} ${f1(j.poll[k]?.p50)}/${f1(j.poll[k]?.p95)} ms`).join(', ') : '–'],
        ['Dashboard in browser (heap, DOM nodes)', j.dashboard ? `${f1(j.dashboard.heapStartMB)} → ${f1(j.dashboard.heapEndMB)} MB; ${j.dashboard.nodesStart} → ${j.dashboard.nodesEnd} nodes; ${j.dashboard.consoleErrors} errors` : '–'],
        ['Database growth', j.growth ? `${(j.growth.dbMBPerBatch * 1024).toFixed(1)} KB per batch; ${f1(j.growth.dbMB)} MB now; backup ${j.growth.backupMs} ms` : '–'],
        ['Projected size after a year of 15-minute batches', j.growth?.projectedYear ? `${f1(j.growth.projectedYear.dbMB, 0)} MB` : '–'],
      ]), '');
      for (const n of j.notes || []) md.push(`Note: ${n}`, '');
    }
  }
  return { markdown: md.join('\n'), findings, verdict };
}
