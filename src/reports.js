import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { all, get, parse, getSettings, DATA_DIR } from './db.js';
import { DEVICES, NETWORKS, METRICS, FIELD_METRICS, CORE_METRICS, K6_TYPES, PROBLEM_STEPS } from './presets.js';
import { labGroups, fieldRecords, verdict, fmt, pct, ratingLabel, median, assessChange, assessAgainstHistory, hodgesLehmann, headlineLead, groupKey } from './stats.js';
import { probeFlags } from './tools/probe.js';
import { loadTestValidity } from './tools/k6.js';
import { shortUrl as short, partsIn, pageIdentity } from './util.js';

export const deviceLabel = (id) => DEVICES[id]?.label || (id?.startsWith('psi-') ? `PSI ${id.slice(4)}` : id);
export const networkLabel = (id) => NETWORKS[id]?.label || id;
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function fmtDate(iso, tz) {
  if (!iso) return '–';
  try { const p = partsIn(iso, tz); return `${p.date} ${p.hh}:${p.mm}`; } catch { return iso; }
}

function table(headers, rows) {
  if (!rows.length) return '_No data._\n';
  const line = (cells) => `| ${cells.map(esc).join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n') + '\n';
}

function hydrate(rows) {
  return rows.map((r) => ({ ...r, metrics: parse(r.metrics, {}) || {}, env: parse(r.env, {}) || {} }));
}

// ---------- data collection ----------
// A report holds every run of its scope in memory. A period can hold hundreds of thousands of runs, so a scope above
// this size is refused with an explanation rather than run the server out of memory (measured: 90 days of 15-minute
// batches is 400 MB and 1.9 s; a year is several GB).
export const REPORT_MAX_RUNS = Number(process.env.PERFWATCH_REPORT_MAX_RUNS) || 60000;

/** The batches a report covers, as a subquery (a long list of ids exceeds SQLite's limit on bound variables). */
function scopeBatches(scope, id, q) {
  if (scope === 'batch') return { sql: 'SELECT id FROM batches WHERE id = ?', args: [id] };
  if (scope === 'phase') return { sql: 'SELECT batch_id FROM phase_batches WHERE phase_id = ?', args: [id] };
  const from = q.from ? `${q.from}T00:00:00.000Z` : '0000';
  const to = q.to ? `${q.to}T23:59:59.999Z` : '9999';
  const where = ["status NOT IN ('queued', 'running')", 'created_at BETWEEN ? AND ?'], args = [from, to];
  if (q.plan) { where.push('plan_id = ?'); args.push(Number(q.plan)); }
  // One site: batches whose configuration snapshot lists a page of that origin (plan pages or load-test journey).
  if (q.site) { where.push("config LIKE ? ESCAPE '\\'"); args.push(`%"${String(q.site).replace(/\/+$/, '').replace(/[%_\\]/g, '\\$&')}/%`); }
  return { sql: `SELECT id FROM batches WHERE ${where.join(' AND ')}`, args };
}

/** Refuses a report that would read more runs than the limit, before anything is built. */
export function assertReportSize(scope, runs) {
  if (runs > REPORT_MAX_RUNS) {
    throw Object.assign(new Error(`This ${scope === 'overall' ? 'period' : scope} holds ${runs.toLocaleString('en-US')} runs, and a report can cover up to ${REPORT_MAX_RUNS.toLocaleString('en-US')}. Choose a shorter period or a phase.`), { status: 413, expected: true });
  }
}

/** How many runs a report of this scope reads, so the server can decide where to build it. A comparison reads several columns: never small. */
export function reportRuns(scope, id, q = {}) {
  if (scope === 'compare') return Infinity;
  if (scope === 'batch') { // the batch and the earlier batches it is judged against
    const b = get('SELECT * FROM batches WHERE id = ?', id);
    const ids = [id, ...(b ? previousBatches(b).map((x) => x.id) : [])];
    const own = get(`SELECT COUNT(*) AS n FROM measurements WHERE batch_id IN (${ids.map(() => '?').join(',')})`, ...ids).n;
    const base = get('SELECT id FROM phases WHERE is_baseline = 1'); // the baseline phase is read too
    return own + (base ? get('SELECT COUNT(*) AS n FROM measurements WHERE batch_id IN (SELECT batch_id FROM phase_batches WHERE phase_id = ?)', base.id).n : 0);
  }
  const sub = scopeBatches(scope, id, q);
  return get(`SELECT COUNT(*) AS n FROM measurements WHERE batch_id IN (${sub.sql})`, ...sub.args).n;
}

export function collect(scope, id, q = {}) {
  let batches = [], title, phase = null;
  if (scope === 'batch') {
    const b = get('SELECT * FROM batches WHERE id = ?', id);
    if (!b) throw Object.assign(new Error('Batch not found'), { status: 404, expected: true });
    batches = [b];
    title = `${b.kind === 'load' ? 'Load test' : 'Performance'} report: batch #${b.id} (${b.name || 'unnamed'})`;
  } else if (scope === 'phase') {
    phase = get('SELECT * FROM phases WHERE id = ?', id);
    if (!phase) throw Object.assign(new Error('Phase not found'), { status: 404, expected: true });
  }
  const sub = scopeBatches(scope, id, q);
  const runs = get(`SELECT COUNT(*) AS n FROM measurements WHERE batch_id IN (${sub.sql})`, ...sub.args).n;
  assertReportSize(scope, runs);
  if (scope === 'phase') {
    batches = all('SELECT b.* FROM batches b JOIN phase_batches pb ON pb.batch_id = b.id WHERE pb.phase_id = ? ORDER BY b.id', id);
    title = `Phase report: ${phase.name}`;
  } else if (scope === 'overall') {
    batches = all(`SELECT * FROM batches WHERE id IN (${sub.sql}) ORDER BY id`, ...sub.args);
    const planName = q.plan ? get('SELECT name FROM plans WHERE id = ?', Number(q.plan))?.name : null;
    title = `Overall performance report${planName ? ` for plan "${planName}"` : q.plan ? ` for plan #${q.plan}` : ''}${q.site ? ` for ${q.site}` : ''}`;
  }
  const measurements = hydrate(all(`SELECT * FROM measurements WHERE batch_id IN (${sub.sql}) ORDER BY id`, ...sub.args));
  const steps = all(`SELECT * FROM steps WHERE batch_id IN (${sub.sql}) ORDER BY batch_id, seq`, ...sub.args);
  return { scope, id, q, title, phase, batches: batches.map((b) => ({ ...b, config: parse(b.config, {}), env: parse(b.env, {}) })), measurements, steps };
}

// ---------- multi-column comparison (batches or phases side by side) ----------
const CMP_METRICS = ['score', 'lcp', 'tbt', 'cls', 'fcp', 'si', 'ttfb'];
const MAX_COLUMNS = 12;

function batchColumn(b, tz) {
  const d = collect('batch', b.id);
  return { label: `#${b.id} ${fmtDate(b.started_at || b.created_at, tz).slice(5)}`, kind: 'batch', id: b.id, data: d };
}
function phaseColumn(p) {
  return { label: p.name, kind: 'phase', id: p.id, data: collect('phase', p.id) };
}

// Twelve earlier batches: five consecutive 15-minute batches span only about an hour and cannot see the daily cycle, so
// the spread they show would be too narrow. More history costs one more query per batch, and widens the interval honestly.
const HISTORY_MAX = 12;
/** The finished batches before this one that it is judged against (same plan, else same profile and kind), oldest first. */
function previousBatches(b) {
  const rows = b.plan_id
    ? all(`SELECT * FROM batches WHERE plan_id = ? AND id < ? AND status IN ('done', 'partial') ORDER BY id DESC LIMIT ?`, b.plan_id, b.id, HISTORY_MAX)
    : all(`SELECT * FROM batches WHERE profile_id = ? AND kind = ? AND id < ? AND status IN ('done', 'partial') ORDER BY id DESC LIMIT ?`, b.profile_id, b.kind, b.id, HISTORY_MAX);
  return rows.reverse();
}

/** Columns for the comparison section of a batch, phase or overall report. */
function comparisonColumns(data, tz) {
  if (data.scope === 'batch') {
    const b = data.batches[0];
    const prev = previousBatches(b);
    if (!prev.length) return null;
    const at = (x) => fmtDate(x.started_at || x.created_at, tz);
    const span = prev.length >= 3 ? ` (${at(prev[0])} to ${at(prev[prev.length - 1])})` : '';
    return { title: `This batch and the ${prev.length} previous batch${prev.length === 1 ? '' : 'es'} of the same plan${span}`, columns: [...prev.map((x) => batchColumn(x, tz)), { label: `#${b.id} (this)`, kind: 'batch', id: b.id, data }] };
  }
  if (data.scope === 'phase' || data.scope === 'overall') {
    const phases = all('SELECT * FROM phases ORDER BY id').slice(-MAX_COLUMNS);
    if (phases.length < 2) return null;
    return { title: 'All phases side by side', columns: phases.map((p) => ({ ...phaseColumn(p), label: data.scope === 'phase' && p.id === data.id ? `${p.name} (this)` : p.name })) };
  }
  return null;
}

const uniqJoin = (xs) => [...new Set(xs.filter(Boolean))].sort().join(',');
/** Successful, non-warm-up runs of a column grouped by test key (built once per column). */
function okRunsByKey(col) {
  if (!col._byKey) {
    col._byKey = new Map();
    for (const m of col.data.measurements) {
      if (!m.ok || m.warmup) continue;
      const k = groupKey(m);
      if (!col._byKey.has(k)) col._byKey.set(k, []);
      col._byKey.get(k).push(m);
    }
  }
  return col._byKey;
}
const configSig = (col, key) => {
  const ms = okRunsByKey(col).get(key) || [];
  const inBatches = new Set(ms.map((m) => m.batch_id));
  return {
    versions: uniqJoin(ms.map((m) => m.env?.lighthouseVersion)),
    chrome: uniqJoin(ms.map((m) => m.env?.chromeVersion?.split('.')[0])),
    emulation: uniqJoin(ms.map((m) => (m.env?.throttling || m.env?.screen ? JSON.stringify([m.env.throttling ?? null, m.env.screen ?? null]) : null))),
    cfgs: uniqJoin(col.data.batches.filter((b) => inBatches.has(b.id)).map((b) => `${b.config?.plan?.runs}|${b.config?.plan?.method}`)),
    lhMajor: uniqJoin(ms.map((m) => m.env?.lighthouseVersion?.split('.')[0])),
    method: uniqJoin(ms.map((m) => m.env?.throttlingMethod)),
    warmup: uniqJoin(col.data.batches.filter((b) => inBatches.has(b.id)).map((b) => (b.config?.plan?.warmup === false ? 'off' : 'on'))), // the plan default is on
    speed: median(ms.map((m) => m.env?.benchmarkIndex)),
    final: uniqJoin(ms.map((m) => (m.env?.finalUrl ? pageIdentity(m.env.finalUrl) : null))),
  };
};

/**
 * Samples behind one column's value for a test and metric. Batch columns use the raw runs.
 * Phase columns use one median per batch: runs inside a batch share conditions, so the batch is
 * the honest unit of repetition when comparing phases.
 */
function columnSamples(col, key, metricId) {
  const ms = okRunsByKey(col).get(key) || [];
  const val = (m) => m.metrics?.[metricId];
  if (col.kind !== 'phase') return ms.map(val).filter(Number.isFinite);
  const byBatch = new Map();
  for (const m of ms) { if (!byBatch.has(m.batch_id)) byBatch.set(m.batch_id, []); byBatch.get(m.batch_id).push(val(m)); }
  return [...byBatch.values()].map((xs) => median(xs)).filter(Number.isFinite);
}
const MIN_SAMPLES = { batch: 5, phase: 4 };

/**
 * Were two columns measured alike enough for a change between them to mean something about the page?
 *   comparable      same versions, emulation, throttling and warm-up: an ordinary verdict
 *   qualified       something that can move the numbers differs (Chrome major, a Lighthouse minor, warm-up, machine speed,
 *                   where the page ended up): the direction is kept but marked, and it does not count towards the headline
 *   not-comparable  the measurement itself differs (emulation or throttling values, throttling method, Lighthouse major):
 *                   no better or worse is given
 * A value that was not recorded for a column never counts as a difference.
 */
export function comparability(a, b) {
  const differ = (f) => a[f] && b[f] && a[f] !== b[f];
  const not = [], qualified = [];
  if (differ('emulation')) not.push('device emulation or network throttling values differ');
  if (differ('method')) not.push(`throttling method differs (${a.method} vs ${b.method})`);
  if (differ('lhMajor')) not.push(`Lighthouse major version differs (${a.lhMajor} vs ${b.lhMajor})`);
  if (differ('chrome')) qualified.push(`Chrome major version differs (${a.chrome} vs ${b.chrome})`);
  if (differ('versions') && !differ('lhMajor')) qualified.push(`Lighthouse version differs (${a.versions} vs ${b.versions})`);
  if (differ('warmup')) qualified.push('the warm-up run was on in one column and off in the other');
  if (a.speed > 0 && b.speed > 0 && Math.abs(b.speed - a.speed) / a.speed > 0.2) qualified.push(`test machine speed differs by ${Math.round((Math.abs(b.speed - a.speed) / a.speed) * 100)}%`);
  if (differ('final')) qualified.push(`the page ended at a different address (${a.final} vs ${b.final})`);
  return { level: not.length ? 'not-comparable' : qualified.length ? 'qualified' : 'comparable', reasons: [...not, ...qualified] };
}

export function compareColumns(columns, s) {
  for (const c of columns) c.groups = labGroups(c.data.measurements, s);
  const keys = [];
  const seenKeys = new Set();
  for (const c of columns) for (const g of c.groups) if (!seenKeys.has(g.key)) { seenKeys.add(g.key); keys.push(g.key); }
  // "At a glance" only uses tests present in every column, so each column summarises the same pages.
  const lhKeys = columns.map((c) => new Set(c.groups.filter((g) => g.tool === 'lighthouse').map((g) => g.key)));
  const allLh = new Set(lhKeys.flatMap((ks) => [...ks]));
  const common = new Set([...allLh].filter((k) => lhKeys.every((ks) => ks.has(k))));
  const glance = columns.map((c, ci) => {
    const lh = c.groups.filter((g) => common.has(g.key));
    const med = (mid) => median(lh.map((g) => g.metrics[mid].median));
    return { label: c.label, batches: c.data.batches.length, tests: lh.length, testsTotal: lhKeys[ci].size, runs: lh.reduce((a, g) => a + g.n, 0), score: med('score'), lcp: med('lcp'), tbt: med('tbt'), cls: med('cls'), verdict: verdict(lh).label };
  });
  const tests = [];
  const groupMaps = columns.map((c) => new Map(c.groups.map((g) => [g.key, g])));
  // Batches side by side: the last is judged against the earlier ones when there are at least 3 that were measured alike
  // (assessAgainstHistory); otherwise two single batches are compared, which is only an indication.
  const allBatch = columns.length >= 2 && columns.every((c) => c.kind === 'batch');
  for (const key of keys) {
    const cells = groupMaps.map((gm) => gm.get(key) || null);
    const present = cells.map((g, i) => (g ? i : -1)).filter((i) => i >= 0);
    if (present.length < 2) continue;
    const first = present[0], last = present[present.length - 1];
    const g0 = cells[last];
    const sigLast = configSig(columns[last], key);
    let ref = null, base = first; // base: the single column an indication is taken against
    if (allBatch) {
      const earlier = present.filter((i) => i < last).map((i) => ({ i, c: comparability(configSig(columns[i], key), sigLast) }));
      base = earlier.find((x) => x.c.level !== 'not-comparable')?.i ?? first; // an old batch measured differently must not hide a comparable one
      const alike = earlier.filter((x) => x.c.level === 'comparable'), usable = earlier.filter((x) => x.c.level !== 'not-comparable');
      const pool = alike.length >= 3 ? alike : usable; // prefer like with like; else use what is not outright incomparable, and say so
      if (pool.length >= 3) {
        const used = new Set(pool.map((x) => x.i));
        ref = { idx: pool.map((x) => x.i), level: alike.length >= 3 ? 'comparable' : 'qualified', reasons: [...new Set(pool.flatMap((x) => x.c.reasons))],
          left: earlier.length - pool.length, leftWhy: [...new Set(earlier.filter((x) => !used.has(x.i)).flatMap((x) => x.c.reasons))] };
      }
    }
    const info = ref ? { level: ref.level, reasons: ref.reasons } : comparability(configSig(columns[base], key), sigLast); // what is actually assessed
    const rows = [];
    for (const id of CMP_METRICS) {
      const vals = cells.map((g) => g?.metrics[id]?.median ?? null);
      if (vals[base] == null || vals[last] == null) continue;
      const kind = columns[first].kind === 'phase' && columns[last].kind === 'phase' ? 'phase' : 'batch';
      let r = null;
      if (ref) { // a median of fewer than 3 runs is a different statistic: such batches do not count towards the spread
        const prev = ref.idx.map((i) => { const xs = columnSamples(columns[i], key, id); return xs.length >= 3 ? median(xs) : null; }).filter((x) => x != null);
        r = assessAgainstHistory(METRICS[id], prev, columnSamples(columns[last], key, id));
      }
      const calibrated = r != null;
      r ??= assessChange(METRICS[id], columnSamples(columns[base], key, id), columnSamples(columns[last], key, id), MIN_SAMPLES[kind]);
      if (!r) continue;
      const directional = r.assessment === 'Better' || r.assessment === 'Worse';
      const assessment = info.level === 'not-comparable' ? 'Not comparable'
        : directional && info.level === 'qualified' ? `${r.assessment} (conditions differ)`
        : directional && allBatch && !calibrated ? `${r.assessment} (indicative)` : r.assessment;
      const confident = info.level === 'not-comparable' ? false : r.confident;
      const known = vals.filter((x) => x != null);
      const best = METRICS[id].higherBetter ? Math.max(...known) : Math.min(...known);
      // One median per batch is independent evidence, so phases get an interval for the size of the change; pooled runs of single batches do not.
      const ci = kind === 'phase' ? hodgesLehmann(columnSamples(columns[first], key, id), columnSamples(columns[last], key, id)) : null;
      rows.push({ id, metric: METRICS[id].label, values: vals, ns: cells.map((g) => g?.metrics[id]?.n ?? 0), diff: r.diff, change: r.changePct, p: r.p, best, threshold: r.threshold, detectable: r.detectable,
        assessment, confident, interval: r.interval ?? null, k: r.k ?? null, batchesNeeded: r.batchesNeeded ?? null, ci });
    }
    const warnings = [];
    const sigs = present.map((i) => configSig(columns[i], key));
    const differs = (f) => new Set(sigs.map((x) => x[f]).filter(Boolean)).size > 1;
    if (differs('versions')) warnings.push('Lighthouse version differs between columns');
    if (differs('chrome')) warnings.push('Chrome major version differs between columns');
    if (differs('emulation')) warnings.push('Device emulation or network throttling values differ between columns');
    if (differs('cfgs')) warnings.push('Runs per test or throttling method differs between columns');
    tests.push({ key, label: testLabel(g0), rows, warnings, comparability: info, missing: columns.length - present.length, reference: ref ? { k: ref.idx.length, left: ref.left, leftWhy: ref.leftWhy } : null });
  }
  const isIndicative = (r) => r.assessment.endsWith('(indicative)');
  return { method: COMPARISON_METHOD, columns: columns.map((c) => ({ label: c.label, kind: c.kind, id: c.id })), glance, commonTests: common.size, testsAnywhere: allLh.size, tests,
    calibrated: tests.some((t) => t.reference), indicative: tests.some((t) => t.rows.some(isIndicative)) };
}

/**
 * A batch against the known-good baseline (the phase marked as baseline), next to the rolling reference. The rolling reference
 * follows the page, so a slow decline becomes its normal; the baseline does not move. Per test the batch is judged by the same
 * rule as against history (assessAgainstHistory), using the baseline's batch medians, and "drift" says how far the recent batches
 * (the rolling reference, from `comp`) have moved away from the baseline. Returns null without a baseline, or { phase, note } when it cannot be used.
 */
export function baselineAgainst(data, comp, s) {
  const phase = get('SELECT * FROM phases WHERE is_baseline = 1');
  if (!phase || data.batches[0]?.kind !== 'audit') return null;
  const out = { phase: { id: phase.id, name: phase.name }, tests: [], leftOut: 0 };
  let pdata;
  try { pdata = collect('phase', phase.id); } catch (e) { return { ...out, note: `The baseline "${phase.name}" is too large to read for this report: ${e.message}` }; }
  if (pdata.batches.some((b) => b.id === data.batches[0].id)) return { ...out, note: `This batch is part of the baseline "${phase.name}", so it is not compared with it.` };
  if (pdata.batches.length < 4) return { ...out, note: `The baseline "${phase.name}" has ${pdata.batches.length} batch${pdata.batches.length === 1 ? '' : 'es'}; at least 4 are needed before a batch is judged against it.` };
  const thisCol = { kind: 'batch', data };
  const perBatch = pdata.batches.map((b) => ({ kind: 'batch', data: { measurements: pdata.measurements.filter((m) => m.batch_id === b.id), batches: [b] } }));
  for (const g of labGroups(data.measurements, s).filter((x) => x.tool === 'lighthouse')) {
    const sig = configSig(thisCol, g.key);
    const there = perBatch.filter((c) => okRunsByKey(c).has(g.key)).map((c) => ({ c, v: comparability(configSig(c, g.key), sig) }));
    const alike = there.filter((x) => x.v.level === 'comparable'), usable = there.filter((x) => x.v.level !== 'not-comparable');
    const pool = alike.length >= 3 ? alike : usable;
    if (pool.length < 3) { if (there.length) out.leftOut++; continue; }
    const level = alike.length >= 3 ? 'comparable' : 'qualified';
    const rolling = comp?.tests.find((t) => t.key === g.key);
    const rows = [];
    for (const id of CMP_METRICS) {
      const prev = pool.map((x) => { const xs = columnSamples(x.c, g.key, id); return xs.length >= 3 ? median(xs) : null; }).filter((x) => x != null);
      const r = assessAgainstHistory(METRICS[id], prev, columnSamples(thisCol, g.key, id));
      if (!r) continue;
      const directional = r.assessment === 'Better' || r.assessment === 'Worse';
      const recent = rolling?.rows.find((x) => x.id === id)?.interval;
      const drift = recent ? (recent[0] + recent[1]) / 2 - r.a : null; // the recent batches' typical value against the baseline's
      rows.push({ id, metric: METRICS[id].label, baseline: r.a, interval: r.interval, now: r.b, diff: r.diff, change: r.changePct, k: r.k, threshold: r.threshold,
        assessment: directional && level === 'qualified' ? `${r.assessment} (conditions differ)` : r.assessment,
        drift: drift != null && Math.abs(drift) > r.threshold ? drift : null, driftPct: drift != null && r.a ? (drift / Math.abs(r.a)) * 100 : null });
    }
    if (rows.length) out.tests.push({ key: g.key, label: testLabel(g), level, batches: pool.length, rows });
  }
  // The headline counts LCP rows with a calibrated verdict, with the same lead rule as the comparison headline.
  const lcp = out.tests.map((t) => t.rows.find((r) => r.id === 'lcp')).filter(Boolean);
  const worse = lcp.filter((r) => r.assessment === 'Worse').length, better = lcp.filter((r) => r.assessment === 'Better').length, lead = headlineLead(lcp.length);
  out.worse = worse; out.better = better; out.testsJudged = lcp.length;
  out.label = !lcp.length ? null : worse - better >= lead ? 'Worse than baseline' : better - worse >= lead ? 'Better than baseline' : 'Close to baseline';
  return out;
}

function baselineMarkdown(b) {
  const out = [`#### Against the baseline "${b.phase.name}"\n`];
  if (b.note) { out.push(`_${b.note}_\n`); return out; }
  if (!b.tests.length) { out.push('_No test of this batch has 3 or more comparable batches in the baseline._\n'); return out; }
  out.push(`The batch is judged against the batches of the baseline phase (a stable reference that does not follow the page), by the same rule as against earlier batches: outside the expected range of the baseline's batch medians and bigger than the metric's minimum change. **${b.label}**: LCP worse in ${b.worse} and better in ${b.better} of ${b.testsJudged} test${b.testsJudged === 1 ? '' : 's'}. "Recent batches vs baseline" is how far the typical value of the rolling reference has moved from the baseline.\n`);
  const shown = (r) => r.id === 'lcp' || r.assessment !== 'Within noise' || r.drift != null;
  out.push(table(['Test', 'Metric', 'Baseline', 'Expected range', 'This batch', 'Change', 'Assessment', 'Recent batches vs baseline'],
    b.tests.flatMap((t) => t.rows.filter(shown).map((r) => [t.label, r.metric, fmt(r.id, r.baseline), fmtRange(r), fmt(r.id, r.now), fmtChange(r), r.assessment,
      r.drift == null ? '–' : `${fmtDelta(r.id, r.drift)}${r.driftPct != null ? ` (${r.driftPct > 0 ? '+' : ''}${r.driftPct.toFixed(1)}%)` : ''}`]))));
  const drifted = b.tests.flatMap((t) => t.rows.filter((r) => r.drift != null && (METRICS[r.id].higherBetter ? r.drift < 0 : r.drift > 0)).map((r) => `${t.label}: ${r.metric}${r.driftPct != null ? ` ${Math.abs(r.driftPct).toFixed(0)}%` : ''} worse`));
  if (drifted.length) out.push(`**Gradual decline:** the recent batches sit beyond the metric's minimum change on the wrong side of the baseline for ${drifted.join('; ')}. Each batch may look normal against its neighbours while the page has slowly moved.\n`);
  if (b.leftOut) out.push(`${b.leftOut} test${b.leftOut === 1 ? ' was' : 's were'} not judged: fewer than 3 baseline batches were measured alike.\n`);
  return out;
}

/** Version of the rules that turn two columns into a verdict, stored in every report so an old report can be told from a regenerated one. */
export const COMPARISON_METHOD = 'history-interval-v1';

const fmtDelta = (id, d) => {
  const body = id === 'score' ? `${Math.round(Math.abs(d))} pts` : fmt(id, Math.abs(d));
  const zero = /^0(\.0*)?(\s|$)/.test(body); // a change that rounds to nothing carries no sign
  return `${zero ? '' : d > 0 ? '+' : d < 0 ? '−' : ''}${body}`;
};
const fmtChange = (r) => {
  const abs = fmtDelta(r.id, r.diff);
  return r.change == null ? abs : `${abs} (${r.change > 0 ? '+' : r.change < 0 ? '−' : ''}${Math.abs(r.change).toFixed(1)}%)`;
};
const fmtRange = (r) => (r.interval ? `${fmt(r.id, Math.max(0, r.interval[0]))} to ${fmt(r.id, r.id === 'score' ? Math.min(100, r.interval[1]) : r.interval[1])}` : '–');

function compareMarkdown(cmp, h = '###') {
  const out = [];
  const from = cmp.calibrated ? Math.max(0, cmp.columns.length - 7) : 0; // with a long history only the latest batches are shown; the range uses all of them
  const labels = cmp.columns.map((c) => c.label).slice(from);
  out.push(`${h} At a glance\n`);
  out.push(`Median across the ${cmp.commonTests} Lighthouse test${cmp.commonTests === 1 ? '' : 's'} present in every column, so each column summarises the same pages.${cmp.testsAnywhere > cmp.commonTests ? ` ${cmp.testsAnywhere - cmp.commonTests} test${cmp.testsAnywhere - cmp.commonTests === 1 ? ' is' : 's are'} excluded because ${cmp.testsAnywhere - cmp.commonTests === 1 ? 'it is' : 'they are'} not in every column; see "Test by test".` : ''}${from ? ` The latest ${labels.length} of ${cmp.columns.length} columns are shown.` : ''}\n`);
  out.push(table(['Column', 'Batches', 'Common tests', 'Runs', 'Score', 'LCP', 'TBT', 'CLS', 'Verdict'],
    cmp.glance.slice(from).map((g) => [g.label, String(g.batches), `${g.tests} of ${g.testsTotal}`, String(g.runs), fmt('score', g.score), fmt('lcp', g.lcp), fmt('tbt', g.tbt), fmt('cls', g.cls), g.tests ? g.verdict : '–'])));
  if (!cmp.tests.length) { out.push('_No test appears in two or more columns, so there is nothing to compare test by test._\n'); return out; }
  out.push(`${h} Test by test\n`);
  const floor = `bigger than the metric's minimum meaningful change (for example ${fmt('tbt', METRICS.tbt.mde)} for TBT, ${fmt('lcp', METRICS.lcp.mde)} for LCP, ${METRICS.cls.mde} for CLS) or 5%, whichever is larger`;
  const how = cmp.calibrated
    ? `The last column is judged against the earlier batches of the same plan: it is only called better or worse when it falls outside the range those batches vary in themselves (the "Expected range", a 95% prediction interval from their medians) and the change is ${floor}.${cmp.indicative ? ' A row marked (indicative) had fewer than 3 comparable earlier batches: one batch is compared with one, the batch-to-batch variation is unknown, and the result can be a coincidence.' : ''}`
    : `The change compares the first and last column that have data. It is only called better or worse when it is ${floor}, and the two sets of runs differ significantly (Mann–Whitney test, p < 0.05). Phases are compared using one median per batch, with a 95% interval for the size of the change. With fewer than 5 runs (or 4 batches per phase) a change is marked low confidence.${cmp.indicative ? ' Runs inside one batch share conditions, so a verdict between two single batches is marked (indicative): with 3 or more comparable earlier batches the batch report gives a calibrated verdict.' : ''}`;
  out.push(`Medians per column; the best value in each row is in bold. ${how}\n`);
  for (const t of cmp.tests) {
    out.push(`${h}# ${t.label}\n`);
    out.push(table(['Metric', ...labels, ...(cmp.calibrated ? ['Expected range'] : []), 'Change', 'Assessment'], t.rows.map((r) => {
      const shown = r.values.slice(from), known = shown.filter((x) => x != null), best = METRICS[r.id].higherBetter ? Math.max(...known) : Math.min(...known);
      return [r.metric, ...shown.map((v) => (v == null ? '–' : v === best ? `**${fmt(r.id, v)}**` : fmt(r.id, v))), ...(cmp.calibrated ? [fmtRange(r)] : []),
        `${fmtChange(r)}${r.ci ? `; ${Math.round(r.ci.level * 100)}% CI ${fmtDelta(r.id, r.ci.low)} to ${fmtDelta(r.id, r.ci.high)}` : ''}`, r.assessment];
    })));
    // Where the spread is larger than the metric's minimum change, say how big a change could actually be shown,
    // so "Within noise" is not read as "no change".
    const blind = t.rows.filter((r) => r.assessment === 'Within noise' && r.detectable != null && r.detectable > r.threshold * 1.1 && Math.abs(r.diff) < r.detectable);
    const info = t.comparability, why = info.reasons.join('; ');
    const settingWarnings = info.level === 'comparable' ? t.warnings : t.warnings.filter((w) => /^Runs per test/.test(w)); // the rest is said by the line below
    const needed = (r) => (r.batchesNeeded ? `; a phase comparison of ${r.batchesNeeded > 50 ? 'more than 50' : `about ${r.batchesNeeded}`} batches per side would show ${fmt(r.id, r.threshold)}` : '');
    const blindText = t.reference
      ? `Batch to batch, ${blind.length === 1 ? 'this metric varies' : 'these metrics vary'} too much to call a change smaller than ${blind.map((r) => `${fmt(r.id, r.detectable)} for ${r.metric}${needed(r)}`).join(', ')}. A real change below that would still read "Within noise".`
      : `These runs vary too much to show changes smaller than ${blind.map((r) => `${fmt(r.id, r.detectable)} for ${r.metric}`).join(', ')}. A real change below that would still read "Within noise"; more runs per test narrow it.`;
    const notes = [...(info.level === 'not-comparable' ? [`**Not comparable:** ${why}. No better or worse verdict is given for this test.`] : info.level === 'qualified' ? [`**Conditions differ:** ${why}. Treat the change as indicative, not as proof.`] : []),
      ...(t.reference?.left ? [`${t.reference.left} earlier batch${t.reference.left === 1 ? ' was' : 'es were'} left out of the reference: ${t.reference.leftWhy.join('; ')}.`] : []),
      ...settingWarnings.map((w) => `**Settings differ:** ${w}; treat the change with caution.`), ...(t.missing ? [`Not tested in ${t.missing} of the ${cmp.columns.length} columns (shown as –).`] : []),
      ...(blind.length ? [blindText] : [])];
    if (notes.length) out.push(notes.map((n) => `- ${n}`).join('\n') + '\n');
  }
  return out;
}

/** A standalone comparison report for any chosen batches or phases. */
export function buildCompareReport(q) {
  const s = getSettings();
  const tz = s.defaultTimezone;
  let columns;
  if (q.phases) {
    const ids = String(q.phases).split(',').map(Number).filter(Boolean).slice(0, MAX_COLUMNS);
    columns = ids.map((id) => get('SELECT * FROM phases WHERE id = ?', id)).filter(Boolean).map(phaseColumn);
  } else {
    const ids = String(q.batches || '').split(',').map(Number).filter(Boolean).slice(0, MAX_COLUMNS);
    columns = ids.map((id) => get('SELECT * FROM batches WHERE id = ?', id)).filter(Boolean)
      .sort((a, b) => (a.started_at || a.created_at).localeCompare(b.started_at || b.created_at)).map((b) => batchColumn(b, tz));
  }
  if (columns.length < 2) throw new Error('Choose at least two batches or two phases to compare.');
  const cmp = compareColumns(columns, s);
  const generatedAt = new Date().toISOString();
  const reportId = `compare-${generatedAt.replace(/[-:T]/g, '').slice(0, 12)}`;
  const md = [`# Comparison report: ${columns.length} ${q.phases ? 'phases' : 'batches'}\n`,
    `- **Columns:** ${columns.map((c) => c.label).join(', ')}`, `- **Generated:** ${fmtDate(generatedAt, tz)} (${tz})`, `- **Report ID:** ${reportId}\n`];

  md.push('## 1. Summary\n');
  const moves = cmp.tests.flatMap((t) => t.rows.filter((r) => r.id === 'lcp' && !['Within noise', 'Not comparable'].includes(r.assessment)).map((r) => ({ t, r }))).sort((a, b) => Math.abs(b.r.diff) - Math.abs(a.r.diff));
  const lcpOf = (t) => t.rows.find((r) => r.id === 'lcp')?.assessment;
  const better = cmp.tests.filter((t) => lcpOf(t) === 'Better').length;
  const worse = cmp.tests.filter((t) => lcpOf(t) === 'Worse').length;
  const unsure = cmp.tests.filter((t) => lcpOf(t)?.endsWith('(low confidence)')).length;
  const qualified = cmp.tests.filter((t) => lcpOf(t)?.endsWith('(conditions differ)')).length;
  const indicative = cmp.tests.filter((t) => lcpOf(t)?.endsWith('(indicative)')).length;
  const incomparable = cmp.tests.filter((t) => t.comparability.level === 'not-comparable').length;
  // One test moving is a coincidence about once in twenty, so the headline needs a lead that grows with the number of tests (see headlineLead).
  const lead = headlineLead(cmp.tests.length - incomparable);
  const headline = worse - better >= lead ? { label: 'Got worse', tone: 'bad' } : better - worse >= lead ? { label: 'Got better', tone: 'ok' }
    : indicative && !better && !worse ? { label: 'Indicative only', tone: 'muted' } : { label: 'Mostly unchanged', tone: 'muted' };
  headline.reason = headline.label === 'Indicative only' ? `${indicative} test${indicative === 1 ? '' : 's'} moved between single batches, which cannot show whether the change is real; compare against at least 3 earlier batches or use phases.`
    : worse || better ? `LCP got worse in ${worse} and better in ${better} of ${cmp.tests.length - incomparable} tests; the headline needs a lead of ${lead}.` : '';
  md.push([
    `- ${cmp.tests.length} test${cmp.tests.length === 1 ? '' : 's'} can be compared across columns. From the first to the last column, LCP got better in ${better}, worse in ${worse}, and stayed within noise in ${cmp.tests.length - better - worse - unsure - qualified - indicative - incomparable}${unsure ? `; ${unsure} moved but with too few runs to be sure` : ''}${indicative ? `; ${indicative} moved between single batches (indicative only, not counted)` : ''}.`,
    ...(qualified || incomparable ? [`- ${[qualified && `${qualified} test${qualified === 1 ? '' : 's'} moved under different conditions (indicative only, not counted above)`, incomparable && `${incomparable} cannot be compared because the measurement itself differs`].filter(Boolean).join('; ')}.`] : []),
    ...moves.slice(0, 3).map(({ t, r }) => `- ${t.label}: LCP ${fmt('lcp', r.values.find((v) => v != null))} to ${fmt('lcp', [...r.values].reverse().find((v) => v != null))} (${fmtChange(r)}, ${r.assessment.toLowerCase()}).`),
    ...(cmp.tests.some((t) => t.warnings.length) ? ['- Some tests ran with different settings or versions in different columns; see the notes under those tests.'] : []),
  ].join('\n') + '\n');

  md.push('## 2. Data quality\n');
  md.push(table(['Column', 'Batches', 'Successful runs', 'Failed attempts', 'Tests flagged unreliable'], columns.map((c) => {
    const lh = c.groups.filter((g) => g.tool === 'lighthouse');
    return [c.label, String(c.data.batches.length), String(lh.reduce((a, g) => a + g.n, 0)), String(lh.reduce((a, g) => a + g.failed, 0)), `${lh.filter((g) => !g.reliable).length} of ${lh.length}`];
  })));

  md.push('## 3. Comparison\n');
  md.push(...compareMarkdown(cmp));

  md.push('## 4. Configuration per column\n');
  md.push(table(['Column', 'Runs per test', 'Throttling', 'Devices', 'Networks', 'Lighthouse'], columns.map((c) => {
    const plans = c.data.batches.map((b) => b.config?.plan).filter(Boolean);
    const uniq = (f) => [...new Set(plans.flatMap(f))].join(', ') || '–';
    return [c.label, uniq((p) => [String(p.runs)]), uniq((p) => [p.method]), uniq((p) => p.devices.map(deviceLabel)), uniq((p) => p.networks.map(networkLabel)),
      [...new Set(c.data.measurements.map((m) => m.env?.lighthouseVersion).filter(Boolean))].join(', ') || '–'];
  })));
  const json = { reportId, scope: 'compare', method: COMPARISON_METHOD, generatedAt, timezone: tz, comparison: cmp };
  const measurements = columns.flatMap((c) => c.data.measurements);
  return { markdown: md.join('\n'), json, reportId, measurements, verdict: headline };
}

// Capacity is the highest throughput actually sustained; k6 stops later than the true limit because
// it judges thresholds over the whole run after a grace period (measured: stop rate 25% above capacity).
export const breakpointText = (b, p, peak, validity) => (validity?.status === 'inconclusive'
  ? `No capacity figure: the result is inconclusive (${validity.reasons.join('; ')}).`
  : b.stopped
  ? `${peak != null ? `Capacity about ${peak.toFixed(1)} journeys/s (the highest rate the site actually completed over 5 s). ` : ''}Limits failed while k6 was offering about ${Math.round(b.journeysPerSec)} journeys/s, ${b.atSec} s into the ramp: ${b.failed.join(', ')}.`
  : `Not reached: every limit held up to ${p?.maxRps ?? '?'} journeys/s, the top of the ramp${peak != null ? ` (highest completed rate ${peak.toFixed(1)}/s)` : ''}. Raise the maximum rate to find the limit.`);

const VALIDITY_LABEL = { valid: 'Valid (site measured, limits held)', failed: 'Failed (site measured, a limit was not met)', inconclusive: 'Inconclusive' };

const cacheShare = (c) => {
  const total = c.hit + c.miss + c.unknown;
  if (!total) return '–';
  if (c.hit + c.miss === 0) return 'No cache headers seen';
  return `${Math.round((c.hit / total) * 100)}% (${c.hit} of ${total} responses)`;
};

/**
 * Reasons a load-test result may not mean what it seems. Seen only from outside the server, these
 * are the signs that it measured this computer, the CDN or the host's protection instead of the site.
 */
export function loadTestCaveats(k) {
  const out = [];
  if (k.generator?.cpuAvg >= 80) out.push(`this computer's CPU averaged ${k.generator.cpuAvg}%, so it may have been the bottleneck rather than the site. Use fewer users or a stronger machine.`);
  if (k.droppedIterations > 0 && k.breakpoint?.stopped) out.push(`${k.droppedIterations} journeys could not be started as responses slowed near the limit. That is expected at a breaking point, unless this computer's CPU was also high.`);
  else if (k.droppedIterations > 0) out.push(`${k.droppedIterations} journeys could not be started, so the planned load was not fully reached. Allow more virtual users.`);
  const refused = (k.statuses?.forbidden || 0) + (k.statuses?.limited || 0);
  if (refused) out.push(`the host refused or rate-limited ${refused} requests (403/429). Any limit reached here is the host's protection, not your site's capacity.`);
  const c = k.cache, total = c ? c.hit + c.miss + c.unknown : 0;
  if (total && c.hit / total > 0.5) out.push(`${Math.round((c.hit / total) * 100)}% of responses came from a CDN cache, so this mostly measured the CDN, not your origin server.`);
  return out;
}

const testLabel = (g) => `${short(g.url)}, ${deviceLabel(g.device)}, ${networkLabel(g.network)}${g.region && g.region !== 'local' && g.region !== 'google' ? `, ${g.region}` : ''}`;

/** A run's raw file: { state: 'none' } (never had one, e.g. imported), 'expired' (removed by retention), 'unreadable' (damaged), or 'ok' with its data. */
function readArtifact(rel) {
  if (!rel) return { state: 'none' };
  const file = path.join(DATA_DIR, rel);
  if (!file.startsWith(DATA_DIR)) return { state: 'unreadable' };
  let raw;
  try { raw = fs.readFileSync(file); } catch (e) { return { state: e.code === 'ENOENT' ? 'expired' : 'unreadable' }; }
  try { return { state: 'ok', data: JSON.parse(zlib.gunzipSync(raw).toString()) }; } catch { return { state: 'unreadable' }; }
}

// ---------- the report ----------
export function buildReport(scope, id, q = {}) {
  const s = getSettings();
  const tz = s.defaultTimezone;
  const data = collect(scope, id, q);
  const groups = labGroups(data.measurements, s);
  const labLh = groups.filter((g) => g.tool === 'lighthouse');
  const labPsi = groups.filter((g) => g.tool === 'psi');
  const field = fieldRecords(data.measurements);
  const loads = data.measurements.filter((m) => m.tool === 'k6' && m.metrics?.latency);
  const probes = [...new Map(data.measurements.filter((m) => m.tool === 'probe').map((m) => [m.url, m])).values()]; // latest per page
  let v = verdict(labLh.length ? labLh : labPsi);
  if (!labLh.length && !labPsi.length && loads.length) {
    const failed = loads.filter((l) => !l.metrics.thresholdsPassed).length;
    v = failed ? { label: 'Thresholds failed', tone: 'bad', reason: `${failed} of ${loads.length} load test${loads.length === 1 ? '' : 's'} broke at least one limit (response time, errors or checks).` }
      : { label: 'Thresholds passed', tone: 'ok', reason: 'Every load test stayed within its response-time, error and check limits.' };
  }
  const compSpec = comparisonColumns(data, tz);
  const comp = compSpec ? compareColumns(compSpec.columns, s) : null;
  const baseline = scope === 'batch' ? baselineAgainst(data, comp, s) : null;
  const generatedAt = new Date().toISOString();
  const reportId = `${scope}-${id ?? 'all'}-${generatedAt.replace(/[-:T]/g, '').slice(0, 12)}`;
  const times = data.batches.map((b) => b.started_at || b.created_at).filter(Boolean).sort();
  const md = [];

  // Header
  md.push(`# ${data.title}\n`);
  md.push(`- **Period:** ${fmtDate(times[0], tz)} to ${fmtDate(times[times.length - 1], tz)} (${tz})`);
  md.push(`- **Batches:** ${data.batches.length}${data.phase?.description ? `\n- **Phase notes:** ${data.phase.description}` : ''}`);
  md.push(`- **Generated:** ${fmtDate(generatedAt, tz)}`);
  md.push(`- **Report ID:** ${reportId}\n`);

  // 1. Summary
  md.push('## 1. Summary\n');
  md.push(`**Verdict: ${v.label}.** ${v.reason}\n`);
  const findings = [];
  const worst = [...labLh].sort((a, b) => (b.metrics.lcp.median ?? 0) - (a.metrics.lcp.median ?? 0)).slice(0, 4);
  for (const g of worst) {
    const m = g.metrics;
    findings.push(`${testLabel(g)}: LCP ${fmt('lcp', m.lcp.median)} (${ratingLabel[m.lcp.rating] || '–'}), TBT ${fmt('tbt', m.tbt.median)}, CLS ${fmt('cls', m.cls.median)}, score ${fmt('score', m.score.median)} (median of ${g.n} runs).`);
  }
  if (comp?.tests.length) {
    const moves = comp.tests.map((t) => ({ t, r: t.rows.find((r) => r.id === 'lcp') })).filter((x) => x.r && !['Within noise', 'Not comparable'].includes(x.r.assessment)).sort((a, b) => Math.abs(b.r.diff) - Math.abs(a.r.diff));
    const span = comp.calibrated ? `the earlier batches (${comp.columns.length - 1} in the reference)` : `${comp.columns[0].label} to ${comp.columns[comp.columns.length - 1].label}`;
    if (moves[0]) findings.push(`Biggest LCP change from ${span}: ${fmtChange(moves[0].r)} on ${moves[0].t.label} (${moves[0].r.assessment.toLowerCase()}).`);
    else findings.push(`No LCP change beyond normal run-to-run noise from ${span}.`);
  }
  for (const f of field.slice(0, 2)) if (f.field.lcp) findings.push(`Real users (CrUX, ${f.formFactor.toLowerCase()}, 75th percentile): LCP ${fmt('lcp', f.field.lcp.p75, true)} (${ratingLabel[f.field.lcp.rating]})${f.field.inp ? `, INP ${fmt('inp', f.field.inp.p75, true)} (${ratingLabel[f.field.inp.rating]})` : ''}.`);
  for (const l of loads.slice(-1)) if (l.metrics.breakpoint) findings.push(`Breakpoint test: ${breakpointText(l.metrics.breakpoint, l.metrics.profile, l.metrics.peakJourneysPerSec, loadTestValidity(l.metrics))}`);
  for (const l of loads.slice(-1)) findings.push(`Load test (${K6_TYPES[l.metrics.type]?.label || l.metrics.type}, peak ${l.metrics.peakVUs} users): p95 ${Math.round(l.metrics.latency.p95)} ms, error rate ${pct(l.metrics.errorRate, 2)}, thresholds ${l.metrics.thresholdsPassed ? 'passed' : 'failed'}; verdict ${VALIDITY_LABEL[loadTestValidity(l.metrics).status]}.`);
  for (const p of probes) for (const f of probeFlags(p.metrics).filter((x) => x.level === 'bad')) findings.push(`Network path, ${short(p.url)}: ${f.text}.`);
  const problemSteps = data.steps.filter((x) => PROBLEM_STEPS.includes(x.status));
  if (problemSteps.length) findings.push(`${problemSteps.length} step${problemSteps.length === 1 ? '' : 's'} failed or were skipped (see section 5).`);
  md.push(findings.length ? findings.map((f) => `- ${f}`).join('\n') + '\n' : '_No results in this scope yet._\n');

  // 2. Data quality
  md.push('## 2. Data quality\n');
  const by = (st) => data.batches.filter((b) => st.includes(b.status)).length;
  // Scheduled slots (not manual runs or imports): how many were planned and what became of them.
  const slotted = data.batches.filter((b) => b.slot_id && !String(b.slot_id).startsWith('import:'));
  const skippedWith = (prefix) => slotted.filter((b) => b.status === 'skipped' && String(b.error || '').startsWith(prefix)).length;
  const slots = { planned: slotted.length, ran: slotted.filter((b) => b.status !== 'skipped').length, busy: skippedWith('Skipped: batch #'), missed: skippedWith('Not run:') };
  const configuredRuns = [...new Set(data.batches.map((b) => b.config?.plan?.runs).filter(Boolean))];
  const lhAll = data.measurements.filter((m) => m.tool === 'lighthouse' && !m.warmup);
  const chromes = [...new Set(lhAll.map((m) => m.env?.chromeVersion).filter(Boolean))];
  const lhVersions = [...new Set(lhAll.map((m) => m.env?.lighthouseVersion).filter(Boolean))];
  const bench = lhAll.map((m) => m.env?.benchmarkIndex).filter((x) => typeof x === 'number').sort((a, b) => a - b);
  md.push(table(['Check', 'Result'], [
    ['Batches', `${data.batches.length} total: ${by(['done'])} complete, ${by(['partial'])} partial, ${by(['failed', 'interrupted'])} failed or interrupted, ${by(['cancelled'])} stopped, ${by(['skipped'])} skipped`],
    ...(slots.planned ? [['Scheduled slots', `${slots.planned} planned: ${slots.ran} ran, ${slots.busy} skipped because a batch was still running, ${slots.missed} missed (PerfWatch was not running, paused or asleep)`]] : []),
    ['Runs per test (configured)', configuredRuns.length ? configuredRuns.join(', ') : '–'],
    ['Successful Lighthouse runs', `${lhAll.filter((m) => m.ok).length} of ${lhAll.length} attempts (warm-up runs excluded)`],
    ['Lighthouse version', lhVersions.join(', ') || '–'],
    ['Chrome version', chromes.join(', ') || '–'],
    ['Test machine speed (benchmarkIndex)', bench.length ? `${Math.round(bench[0])} to ${Math.round(bench[bench.length - 1])}` : '–'],
    ['Tests with reliable data', `${labLh.filter((g) => g.reliable).length} of ${labLh.length}`],
  ]));
  const flagLines = groups.flatMap((g) => g.flags.map((f) => `- ${f.level === 'bad' ? '**Problem:**' : 'Note:'} ${testLabel(g)}: ${f.text}`));
  md.push(flagLines.length ? `${flagLines.join('\n')}\n` : 'No data-quality warnings.\n');

  // 3. Results
  md.push('## 3. Results\n');
  md.push('### 3a. Lab: Lighthouse on this machine\n');
  if (!labLh.length) md.push('_No Lighthouse results._\n');
  const metricRows = (g, ids) => ids.map((mid) => {
    const m = g.metrics[mid];
    return [METRICS[mid].label, fmt(mid, m.median), fmt(mid, m.min), fmt(mid, m.max), m.n > 1 ? fmt(mid, m.std) : '–', m.n > 1 ? `${m.cv.toFixed(1)}%` : '–', m.p95 != null ? fmt(mid, m.p95) : 'n<20', String(m.n ?? 0), ratingLabel[m.rating] || '–'];
  });
  const head = ['Metric', 'Median', 'Min', 'Max', 'Std dev', 'CV', 'P95', 'n', 'Rating'];
  // Improvement opportunities come from raw files (one file read each), so they are listed for the
  // slowest tests only; on big crawls that keeps the report fast and readable.
  const MAX_ISSUE_TESTS = 25;
  const issueKeys = new Set([...labLh].sort((a, b) => (b.metrics.lcp.median ?? 0) - (a.metrics.lcp.median ?? 0)).slice(0, MAX_ISSUE_TESTS).map((g) => g.key));
  if (labLh.length > MAX_ISSUE_TESTS) md.push(`Improvement opportunities are listed for the ${MAX_ISSUE_TESTS} tests with the slowest LCP. The raw files of every run are kept for the others.
`);
  const latestRun = new Map(); // test key → its latest successful run
  for (const m of data.measurements) if (m.tool === 'lighthouse' && m.ok && !m.warmup) latestRun.set(groupKey(m), m);
  let expired = 0, unreadable = 0;
  const notices = [];
  for (const g of labLh) {
    md.push(`#### ${testLabel(g)}\n`);
    md.push(table(head, metricRows(g, [...CORE_METRICS, 'tti', 'bytes', 'requests'])));
    const file = issueKeys.has(g.key) ? readArtifact(latestRun.get(g.key)?.artifact) : { state: 'none' };
    if (file.state === 'expired') expired++; else if (file.state === 'unreadable') unreadable++;
    const art = file.data;
    const issues = art?.issues || [];
    if (issues.length) {
      md.push('Top improvement opportunities (latest run):\n');
      md.push(issues.slice(0, 5).map((i) => `- ${i.title}${i.display ? ` (${i.display})` : ''}`).join('\n') + '\n');
    }
    const prof = art?.profile;
    if (prof?.mainThread?.length) {
      const sec = (x) => `${(x / 1000).toFixed(2)} s`;
      const lines = [`- Main-thread time: ${prof.mainThread.slice(0, 4).map((x) => `${x.label} ${sec(x.ms)}`).join(', ')}`];
      if (prof.scripts.length) lines.push(`- Costliest scripts: ${prof.scripts.slice(0, 3).map((x) => `${short(x.url)} ${sec(x.totalMs)}`).join(', ')}`);
      if (prof.longTasks.length) lines.push(`- Longest tasks (block clicks and taps): ${prof.longTasks.slice(0, 3).map((x) => `${x.ms} ms in ${short(x.url)}`).join(', ')}`);
      md.push(`Where the browser's time went (latest run, simulated device):\n\n${lines.join('\n')}\n`);
    }
  }
  const days = getSettings().retentionDays, total = issueKeys.size;
  if (expired) notices.push(`Raw file${expired === 1 ? '' : 's'} for ${expired} of ${total} test${total === 1 ? '' : 's'} ${expired === 1 ? 'was' : 'were'} removed after ${days} days, so the opportunities and the main-thread breakdown are not shown for ${expired === 1 ? 'it' : 'them'}. Batches in a phase keep their raw files.`);
  if (unreadable) notices.push(`Raw file${unreadable === 1 ? '' : 's'} for ${unreadable} of ${total} test${total === 1 ? '' : 's'} could not be read (damaged), so the opportunities and the main-thread breakdown are not shown for ${unreadable === 1 ? 'it' : 'them'}.`);
  if (notices.length) md.push(notices.map((n) => `_${n}_`).join('\n\n') + '\n');
  if (labPsi.length) {
    md.push('### 3b. Lab: PageSpeed Insights (Google servers)\n');
    md.push('PSI runs on Google hardware in a location Google chooses, so it will differ from local Lighthouse. Use it as a cross-check, not a replacement.\n');
    for (const g of labPsi) {
      md.push(`#### ${short(g.url)}, ${deviceLabel(g.device)}\n`);
      md.push(table(head, metricRows(g, CORE_METRICS)));
    }
  }
  md.push('### 3c. Field: real users (CrUX, 75th percentile, 28-day window)\n');
  if (!field.length) md.push('_No real-user data in this scope (CrUX off, no API key, or not enough traffic)._\n');
  for (const f of field) {
    md.push(`#### ${short(f.url)}, ${f.formFactor.toLowerCase()} (${f.level}-level data${f.period ? `, ${f.period.from} to ${f.period.to}` : ''})\n`);
    md.push(table(['Metric', 'p75', 'Good experiences', 'Rating'], Object.entries(f.field).map(([k, x]) => [FIELD_METRICS[k].label, fmt(k, x.p75, true), x.good != null ? pct(x.good) : '–', ratingLabel[x.rating] || '–'])));
  }
  md.push('### 3d. Load: k6\n');
  if (!loads.length) md.push('_No load tests in this scope._\n');
  for (const l of loads) {
    const k = l.metrics;
    md.push(`#### ${K6_TYPES[k.type]?.label || k.type} test, batch #${l.batch_id} (${fmtDate(l.created_at, tz)})\n`);
    const validity = loadTestValidity(k);
    md.push(table(['Measure', 'Value'], [
      ['Verdict', `${VALIDITY_LABEL[validity.status]}${validity.reasons.length ? `: ${validity.reasons.join('; ')}` : ''}`],
      ['Peak virtual users', String(k.peakVUs ?? k.vusMax ?? '–')],
      ['Duration', `${Math.round(k.durationSec)} s (planned ${k.plannedSec} s)`],
      ['Requests', `${k.requests} (${k.rps.toFixed(1)} per second)`],
      ['Failed requests', pct(k.errorRate, 2)],
      ['Checks passed', k.checks.rate != null ? `${pct(k.checks.rate, 2)} (${k.checks.fails} failed)` : '–'],
      ['Data received / sent', `${k.dataReceivedMB.toFixed(1)} MB / ${k.dataSentMB.toFixed(1)} MB`],
      ['Thresholds', k.thresholdsPassed ? 'All passed' : 'One or more failed'],
      ...(k.generator ? [['This computer\'s CPU during the test', k.generator.cpuAvg == null ? '–' : `${k.generator.cpuAvg}% average, ${k.generator.cpuMax}% peak (${k.generator.cores} cores)`]] : []),
      ...(k.cache ? [['Answered from a CDN cache', cacheShare(k.cache)]] : []),
      ...(k.statuses ? [['Refused or rate-limited (403 / 429)', `${k.statuses.forbidden} / ${k.statuses.limited}`], ['Server errors (5xx) / network errors', `${k.statuses.server} / ${k.statuses.network}`]] : []),
      ...(k.droppedIterations != null ? [['Journeys k6 could not start', String(k.droppedIterations)]] : []),
      ...(k.peakJourneysPerSec != null ? [['Highest sustained throughput (5 s window)', `${k.peakJourneysPerSec.toFixed(1)} journeys/s (${(k.peakJourneysPerSec * (k.profile?.journey?.length || 1)).toFixed(0)} requests/s)`]] : []),
      ...(k.breakpoint ? [['Breaking point', breakpointText(k.breakpoint, k.profile, k.peakJourneysPerSec, validity)]] : []),
    ]));
    const caveats = loadTestCaveats(k);
    if (caveats.length) md.push(caveats.map((c) => `- **Read with care:** ${c}`).join('\n') + '\n');
    const L = k.latency;
    md.push('Response time (ms):\n');
    md.push(table(['Min', 'Median', 'Average', 'P90', 'P95', 'P99', 'Max'], [[L.min, L.med, L.avg, L.p90, L.p95, L.p99, L.max].map((x) => (x == null ? '–' : x.toFixed(1)))]));
    md.push('Where the time goes (ms, average / P95):\n');
    const ph = k.phases;
    md.push(table(['Queueing', 'Connecting', 'TLS', 'Sending', 'Server wait (TTFB)', 'Receiving'], [[ph.blocked, ph.connecting, ph.tls, ph.sending, ph.waiting, ph.receiving].map((x) => `${(x.avg ?? 0).toFixed(1)} / ${(x.p95 ?? 0).toFixed(1)}`)]));
    if (k.steps?.length) {
      md.push('Per journey step:\n');
      md.push(table(['Step', 'Requests', 'Median ms', 'P95 ms', 'P99 ms', 'Failed'], k.steps.map((x) => [x.name, String(x.count ?? 0), (x.med ?? 0).toFixed(1), (x.p95 ?? 0).toFixed(1), (x.p99 ?? 0).toFixed(1), pct(x.errorRate, 2)])));
    }
    md.push(table(['Threshold', 'Rule', 'Result'], k.thresholds.map((t) => [t.metric, t.expr, t.ok ? 'Passed' : 'Failed'])));
  }

  md.push('### 3e. Network path (from this computer, latest batch)\n');
  if (!probes.length) md.push('_No network path checks in this scope._\n');
  else {
    md.push('Measured before any page code runs. "Origin first byte" is a cache-busted request, so it shows your server\'s own response time even behind a CDN.\n');
    const v = (x, unit = ' ms') => (x == null ? '–' : `${Math.round(x)}${unit}`);
    md.push(table(['Page', 'DNS', 'Connect', 'TLS', 'First byte', 'Origin first byte', 'Redirects', 'HTTP', 'TLS version', 'Certificate', 'Compression', 'CDN cache (1st / repeat)'], probes.map(({ url, metrics: p }) => p.ok
      ? [short(url), v(p.dnsMs), v(p.tcpMs), v(p.tlsMs), v(p.ttfbMs), v(p.originTtfbMs), p.redirects.length ? `${p.redirects.length} (${v(p.redirectMs)})` : '0', p.httpVersion || '–', p.security?.tlsVersion || '–',
        p.certDaysLeft == null ? '–' : `${p.certDaysLeft} days left${p.security?.trusted === false ? ', not trusted' : ''}`, p.compression || 'none', `${p.cache.first} / ${p.cache.repeat ?? '–'}`]
      : [short(url), ...Array(10).fill('–'), p.error || 'failed'])));
    const notes = probes.flatMap((m) => probeFlags(m.metrics).filter((f) => f.level !== 'info').map((f) => `- ${f.level === 'bad' ? '**Problem:**' : 'Note:'} ${short(m.url)}: ${f.text}`));
    if (notes.length) md.push(notes.join('\n') + '\n');
  }

  // 4. Comparison
  md.push('## 4. Comparison\n');
  if (!comp) md.push(scope === 'batch' ? '_No earlier batch of this plan to compare with._\n' : '_Create at least two phases to compare them side by side._\n');
  else { md.push(`${compSpec.title}.\n`); md.push(...compareMarkdown(comp)); }
  if (baseline) md.push(...baselineMarkdown(baseline));

  // 5. Failures and skips
  md.push('## 5. Failures and skips\n');
  const skippedBatches = data.batches.filter((b) => ['skipped', 'failed', 'interrupted', 'cancelled'].includes(b.status));
  const stepRows = problemSteps.map((x) => [`#${x.batch_id}`, fmtDate(x.finished_at || x.started_at, tz), x.label, x.status, x.reason || '–']);
  const batchRows = skippedBatches.map((b) => [`#${b.id}`, fmtDate(b.finished_at || b.created_at, tz), 'Whole batch', b.status, b.error || '–']);
  md.push(table(['Batch', 'Time', 'Step', 'Status', 'Reason'], [...batchRows, ...stepRows].slice(0, 200)));
  const failedRuns = data.measurements.filter((m) => !m.ok && m.tool === 'lighthouse');
  if (failedRuns.length) {
    md.push('Failed run attempts (kept for transparency, excluded from statistics):\n');
    md.push(table(['Batch', 'Time', 'Test', 'Run', 'Error'], failedRuns.slice(0, 100).map((m) => [`#${m.batch_id}`, fmtDate(m.created_at, tz), testLabel(m), String(m.run_index + 1), m.error || '–'])));
  }

  // 6. Configuration
  md.push('## 6. Configuration\n');
  const seen = new Set();
  for (const b of data.batches) {
    const c = b.config?.plan;
    if (!c && !b.config?.k6) continue;
    const sig = JSON.stringify([c, b.config?.k6?.profile]);
    if (seen.has(sig)) continue;
    seen.add(sig);
    md.push(`#### Configuration used by batch #${b.id}${seen.size > 1 ? ' (differs from the one above)' : ''}\n`);
    const rows = [];
    if (c) {
      rows.push(['Pages', c.urls.join(', ')], ['Devices', c.devices.map(deviceLabel).join(', ')], ['Networks', c.networks.map(networkLabel).join(', ')],
        ['Runs per test', `${c.runs}${c.warmup ? ' plus 1 warm-up (excluded)' : ''}`], ['Throttling method', c.method === 'devtools' ? 'Applied (DevTools)' : 'Simulated (Lantern)'],
        ['Regions', c.regions.join(', ')], ['PageSpeed Insights', c.psi.enabled ? c.psi.strategies.join(', ') : 'Off'], ['CrUX', c.crux.enabled ? 'On' : 'Off']);
    }
    if (b.config?.k6) {
      const p = b.config.k6.profile;
      rows.push(['Load test', `${b.config.k6.name}: ${K6_TYPES[p.type]?.label || p.type}, ${p.vus} users, ${p.durationMin} min, thresholds p95 < ${p.p95Ms} ms, errors < ${p.errorPct}%`]);
    }
    const e = b.env || {};
    if (c?.crawl?.enabled) rows.push(['Page discovery', `${c.crawl.depth} link levels, up to ${c.crawl.maxPages} pages, ${c.crawl.scope === 'site' ? 'whole site' : 'inside the start folder'}${e.crawl ? `; found ${e.crawl.found}${e.crawl.truncated ? ' (page limit reached)' : ''}, deepest level reached ${e.crawl.maxDepthReached}` : ''}`]);
    if (e.crawl?.urls?.length) rows.push(['Pages tested', e.crawl.urls.map(short).join(', ')]);
    rows.push(['Environment', [e.os, e.cpu && `${e.cpu} x${e.cpuCount}`, e.memoryGB && `${e.memoryGB} GB RAM`, e.node && `Node ${e.node}`, e.lighthouse && `Lighthouse ${e.lighthouse}`, e.k6].filter(Boolean).join('; ') || '–']);
    md.push(table(['Setting', 'Value'], rows));
  }
  if (!seen.size) md.push('_No configuration recorded._\n');

  // 7. Appendix
  md.push('## 7. Appendix: every run\n');
  const runRows = data.measurements.filter((m) => m.tool === 'lighthouse' || m.tool === 'psi').slice(0, 400).map((m) => [
    `#${m.batch_id}`, fmtDate(m.created_at, tz), testLabel(m), m.warmup ? 'warm-up' : String(m.run_index + 1 - (data.batches.find((b) => b.id === m.batch_id)?.config?.plan?.warmup ? 1 : 0)),
    m.ok ? 'OK' : 'Failed', fmt('score', m.metrics?.score), fmt('lcp', m.metrics?.lcp), fmt('tbt', m.metrics?.tbt), fmt('cls', m.metrics?.cls), m.env?.benchmarkIndex ? String(Math.round(m.env.benchmarkIndex)) : '–', m.artifact ? (fs.existsSync(path.join(DATA_DIR, m.artifact)) ? m.artifact : 'expired') : '–']);
  md.push(table(['Batch', 'Time', 'Test', 'Run', 'Result', 'Score', 'LCP', 'TBT', 'CLS', 'Bench', 'Raw file'], runRows));
  if (data.measurements.length > 400) md.push(`_Showing the first 400 runs. The JSON and CSV exports contain all ${data.measurements.length}._\n`);

  const json = {
    reportId, scope, id, method: COMPARISON_METHOD, generatedAt, timezone: tz, title: data.title, verdict: v,
    groups, field, loads: loads.map((l) => ({ batchId: l.batch_id, at: l.created_at, ...l.metrics })),
    comparison: comp, baseline,
    batches: data.batches.map(({ id: bid, name, kind, trigger, status, config, env, error, created_at, started_at, finished_at }) => ({ id: bid, name, kind, trigger, status, config, env, error, created_at, started_at, finished_at })),
    measurements: data.measurements,
  };
  return { markdown: md.join('\n'), json, verdict: v, reportId };
}

const CSV_COLS = ['id', 'batch_id', 'created_at', 'tool', 'url', 'device', 'network', 'region', 'run_index', 'warmup', 'ok', 'score', 'fcp_ms', 'lcp_ms', 'tbt_ms', 'cls', 'si_ms', 'tti_ms', 'ttfb_ms', 'kb', 'requests', 'benchmark_index', 'lighthouse_version', 'k6_rps', 'k6_p95_ms', 'k6_error_rate', 'error'];
export function buildCsv(scope, id, q = {}) {
  return csvFromMeasurements(collect(scope, id, q).measurements);
}
export function csvFromMeasurements(measurements) {
  const cell = (x) => {
    let v = x == null ? '' : String(x);
    // Spreadsheets run cells starting with = + - @ (or tab/CR) as formulas; crawled URLs and error text are untrusted.
    if (typeof x === 'string' && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
    return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const lines = [CSV_COLS.join(',')];
  for (const m of measurements) {
    const k = m.metrics || {};
    lines.push([m.id, m.batch_id, m.created_at, m.tool, m.url, m.device, m.network, m.region, m.run_index, m.warmup, m.ok, k.score, k.fcp, k.lcp, k.tbt, k.cls, k.si, k.tti, k.ttfb, k.bytes, k.requests,
      m.env?.benchmarkIndex, m.env?.lighthouseVersion, m.tool === 'k6' ? k.rps : '', m.tool === 'k6' ? k.latency?.p95 : '', m.tool === 'k6' ? k.errorRate : '', m.error].map(cell).join(','));
  }
  return lines.join('\n') + '\n';
}

/** A portable bundle of one batch, used by remote agents (GitHub Actions, a free VM) to send results home. */
export function exportBundle(batchId) {
  const data = collect('batch', batchId);
  const b = data.batches[0];
  return {
    format: 'perfwatch-bundle', version: 1, bundleId: `${b.env?.host || 'agent'}-${b.id}-${b.created_at}`,
    batch: { name: b.name, kind: b.kind, trigger: b.trigger, status: b.status, config: b.config, env: b.env, error: b.error, created_at: b.created_at, started_at: b.started_at, finished_at: b.finished_at },
    steps: data.steps.map(({ id, seq, tool, label, url, device, network, region, status, runs_total, runs_done, runs_failed, reason, started_at, finished_at }) => ({ id, seq, tool, label, url, device, network, region, status, runs_total, runs_done, runs_failed, reason, started_at, finished_at })),
    measurements: data.measurements.map(({ step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, error, created_at }) => ({ step_id, tool, url, device, network, region, run_index, warmup, ok, metrics, env, error, created_at })),
  };
}
