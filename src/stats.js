import { METRICS, FIELD_METRICS } from './presets.js';
import { pageIdentity } from './util.js';

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Median is the headline. P95 is only reported with at least 20 samples. */
export function summarize(values, { higherBetter = false } = {}) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x));
  const n = v.length;
  if (!n) return { n: 0 };
  const sorted = [...v].sort((a, b) => a - b);
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const std = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const median = quantile(sorted, 0.5);
  const outliers = median > 0 ? v.filter((x) => (higherBetter ? x < median / 2 : x > median * 2)).length : 0;
  return {
    n, median, mean, min: sorted[0], max: sorted[n - 1], std,
    cv: mean ? (std / Math.abs(mean)) * 100 : 0,
    p95: n >= 20 ? quantile(sorted, 0.95) : null,
    outliers,
  };
}

export const median = (values) => quantile(values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b), 0.5);

// Exact null distribution of U (no ties): count[u] = arrangements of n1 + n2 values giving U = u.
const exactCache = new Map();
function exactCounts(n1, n2) {
  const key = `${n1},${n2}`;
  if (exactCache.has(key)) return exactCache.get(key);
  // f(i, j) = f(i - 1, j) shifted by j  +  f(i, j - 1)
  let prev = Array.from({ length: n2 + 1 }, () => [1]); // i = 0: only U = 0
  for (let i = 1; i <= n1; i++) {
    const cur = [[1]]; // j = 0
    for (let j = 1; j <= n2; j++) {
      const a = prev[j], b = cur[j - 1], out = new Array(i * j + 1).fill(0);
      a.forEach((c, u) => { out[u + j] += c; });
      b.forEach((c, u) => { out[u] += c; });
      cur.push(out);
    }
    prev = cur;
  }
  exactCache.set(key, prev[n2]);
  return prev[n2];
}

/**
 * Two-sided Mann–Whitney U test. Exact when there are no ties and both samples are small,
 * otherwise the normal approximation with tie and continuity correction.
 */
export function mannWhitneyU(xs, ys) {
  const a = xs.filter(Number.isFinite), b = ys.filter(Number.isFinite);
  const n1 = a.length, n2 = b.length;
  if (!n1 || !n2) return { u: null, p: null };
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((p, q) => p.v - q.v);
  const ranks = new Array(all.length);
  let tieTerm = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    const t = j - i + 1;
    if (t > 1) tieTerm += t ** 3 - t;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const r1 = all.reduce((s, x, i) => s + (x.g === 0 ? ranks[i] : 0), 0);
  const u1 = r1 - (n1 * (n1 + 1)) / 2;
  const u = Math.min(u1, n1 * n2 - u1);
  if (!tieTerm && n1 <= 30 && n2 <= 30) {
    const counts = exactCounts(n1, n2);
    const total = counts.reduce((s, c) => s + c, 0);
    let below = 0;
    for (let k = 0; k <= Math.floor(u); k++) below += counts[k];
    return { u, p: Math.min(1, (2 * below) / total) };
  }
  const n = n1 + n2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1))));
  if (!sigma) return { u, p: 1 };
  const z = (Math.abs(u1 - (n1 * n2) / 2) - 0.5) / sigma;
  return { u, p: Math.min(1, 2 * (1 - normalCdf(Math.max(0, z)))) };
}

function normalCdf(z) {
  // Abramowitz & Stegun 7.1.26 (error < 1.5e-7)
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return 0.5 * (1 + erf);
}

/**
 * Decides whether a metric moved between two sets of samples.
 * A change must be larger than the metric's minimum meaningful change (or 5% of the baseline, whichever
 * is bigger) AND, with enough samples, statistically significant (Mann–Whitney, p < 0.05).
 * With too few samples the direction is still reported, marked low confidence.
 */
/**
 * Smallest change these samples can reliably show (about 80% power, 5% significance):
 * 2.8 × σ × √(2/n), with σ estimated robustly from the interquartile range (σ ≈ IQR / 1.349).
 * Null with fewer than 4 samples per side, where the spread itself is not known well enough.
 */
export function detectableChange(aSamples, bSamples) {
  const a = aSamples.filter(Number.isFinite).sort((x, y) => x - y), b = bSamples.filter(Number.isFinite).sort((x, y) => x - y);
  if (a.length < 4 || b.length < 4) return null;
  const iqr = (s) => quantile(s, 0.75) - quantile(s, 0.25);
  const sigma = (iqr(a) + iqr(b)) / 2 / 1.349;
  return 2.8 * sigma * Math.sqrt(2 / Math.min(a.length, b.length));
}

/**
 * How the variation in repeated measurements splits between batches and between runs of one batch, from a table of
 * runs per batch (one-way analysis of variance, unbalanced-safe). `icc` is the share of the variance that the runs
 * of one batch have in common: 0 means runs are independent, and higher means pooling them overstates the evidence.
 * Null when there are fewer than 2 batches or no batch has 2 runs.
 */
export function varianceComponents(groups) {
  const g = groups.map((xs) => xs.filter(Number.isFinite)).filter((xs) => xs.length);
  const k = g.length, n = g.reduce((a, xs) => a + xs.length, 0);
  if (k < 2 || n <= k) return null;
  const means = g.map((xs) => xs.reduce((a, b) => a + b, 0) / xs.length), grand = g.reduce((a, xs, i) => a + means[i] * xs.length, 0) / n;
  const ssb = g.reduce((a, xs, i) => a + xs.length * (means[i] - grand) ** 2, 0), ssw = g.reduce((a, xs, i) => a + xs.reduce((b, x) => b + (x - means[i]) ** 2, 0), 0);
  const msb = ssb / (k - 1), msw = ssw / (n - k), n0 = (n - g.reduce((a, xs) => a + xs.length ** 2, 0) / n) / (k - 1);
  const between = Math.max(0, (msb - msw) / n0);
  return { within: msw, between, icc: between + msw > 0 ? between / (between + msw) : 0, k, n };
}

// 97.5th percentile of Student's t for 1..30 degrees of freedom; beyond that, close to the normal 1.96.
const T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export const t975 = (df) => (df <= T975.length ? T975[df - 1] : 1.96 + 2.4 / df);

/**
 * A batch against the medians of earlier batches of the same plan: the batch-to-batch variation is measured, not assumed away.
 * The reference is a 95% prediction interval, mean ± t × s × √(1 + 1/k), never narrower than the metric's minimum meaningful
 * change (or 5%). Runs inside one batch share conditions, so pooling them against another batch overstates the evidence; the
 * simulation (scripts/simulate-stats.js) keeps this rule at 4–6% false alarms at every ICC where pooling reaches 55%.
 * `prevMedians` is one median per earlier batch; null with fewer than 3 (the interval needs a spread). A zero spread
 * (a deterministic page) leaves only the minimum change to decide.
 */
export function assessAgainstHistory(def, prevMedians, samples, minSamples = 3) {
  const prev = prevMedians.filter(Number.isFinite), k = prev.length;
  const runs = samples.filter(Number.isFinite), now = median(runs);
  if (k < 3 || now == null) return null;
  const center = prev.reduce((a, b) => a + b, 0) / k;
  const sd = Math.sqrt(prev.reduce((a, b) => a + (b - center) ** 2, 0) / (k - 1));
  const half = t975(k - 1) * sd * Math.sqrt(1 + 1 / k);
  const threshold = Math.max(def.mde ?? 0, 0.05 * Math.abs(center));
  const band = Math.max(threshold, half), diff = now - center;
  // Batches per side that a phase comparison would need to show `threshold` (80% power, 5% level): 2 × 2.8² × s² / threshold².
  const batchesNeeded = k >= 4 && sd > 0 ? Math.max(4, Math.ceil((2 * 2.8 ** 2 * sd ** 2) / threshold ** 2)) : null;
  const base = { a: center, b: now, diff, changePct: center === 0 ? null : (diff / Math.abs(center)) * 100, threshold, detectable: band, p: null, confident: false, interval: [center - band, center + band], k, batchesNeeded };
  if (Math.abs(diff) <= band) return { ...base, assessment: 'Within noise', confident: true };
  const dir = (def.higherBetter ? diff > 0 : diff < 0) ? 'Better' : 'Worse';
  if (runs.length < minSamples) return { ...base, assessment: `${dir} (low confidence)` };
  return { ...base, assessment: dir, confident: true };
}

/**
 * How many more tests must get worse than better before a report's headline says so. One test moving is a coincidence
 * about once in twenty (the per-test false-alarm rate), ten tests make it likely that one of them moves, so the lead grows
 * with the number of tests: at least 2 and at least 20% of them, but never more than the tests there are.
 */
export const headlineLead = (tests) => Math.min(tests, Math.max(2, Math.ceil(0.2 * tests)));

/**
 * Hodges–Lehmann shift between two sets of independent values (here: one median per batch) with a distribution-free
 * confidence interval from the exact Mann–Whitney distribution: the k-th smallest and k-th largest of all pairwise
 * differences. Exact levels are discrete (4 against 4 reaches 97.1%), so the interval reports the level it actually has,
 * and is null when even the widest interval cannot reach `level`. Above 30 per side the normal approximation is used.
 */
export function hodgesLehmann(xs, ys, level = 0.95) {
  const a = xs.filter(Number.isFinite), b = ys.filter(Number.isFinite), n1 = a.length, n2 = b.length;
  if (n1 < 2 || n2 < 2) return null;
  const d = [];
  for (const x of a) for (const y of b) d.push(y - x);
  d.sort((p, q) => p - q);
  const N = d.length;
  let k = -1, coverage = level;
  if (n1 <= 30 && n2 <= 30) {
    const counts = exactCounts(n1, n2), total = counts.reduce((s, c) => s + c, 0);
    let cum = 0;
    for (let u = 0; u < counts.length; u++) {
      cum += counts[u];
      if (1 - (2 * cum) / total < level) break;
      k = u; coverage = 1 - (2 * cum) / total;
    }
  } else k = Math.floor(N / 2 - 1.96 * Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12) - 0.5);
  if (k < 0 || k >= N / 2) return null;
  return { shift: quantile(d, 0.5), low: d[k], high: d[N - 1 - k], level: coverage };
}

export function assessChange(def, aSamples, bSamples, minSamples = 5) {
  const a = median(aSamples), b = median(bSamples);
  if (a == null || b == null) return null;
  const diff = b - a;
  const threshold = Math.max(def.mde ?? 0, 0.05 * Math.abs(a));
  const changePct = a === 0 ? null : (diff / Math.abs(a)) * 100;
  const dc = detectableChange(aSamples, bSamples);
  const detectable = dc == null ? null : Math.max(threshold, dc);
  const base = { a, b, diff, changePct, threshold, detectable, p: null, confident: false };
  if (Math.abs(diff) <= threshold) return { ...base, assessment: 'Within noise', confident: true };
  const dir = (def.higherBetter ? diff > 0 : diff < 0) ? 'Better' : 'Worse';
  const na = aSamples.filter(Number.isFinite).length, nb = bSamples.filter(Number.isFinite).length;
  if (na < minSamples || nb < minSamples) return { ...base, assessment: `${dir} (low confidence)` };
  const { p } = mannWhitneyU(aSamples, bSamples);
  if (p >= 0.05) return { ...base, p, assessment: 'Within noise', confident: true };
  return { ...base, p, assessment: dir, confident: true };
}

export function rate(def, value) {
  if (!def || def.good == null || value == null) return null;
  if (def.higherBetter) return value >= def.good ? 'good' : value < def.poor ? 'poor' : 'ni';
  return value <= def.good ? 'good' : value > def.poor ? 'poor' : 'ni';
}
export const ratingLabel = { good: 'Good', ni: 'Needs improvement', poor: 'Poor' };

export function groupKey(m) { return [m.tool, m.url, m.device, m.network, m.region].join('|'); }

/**
 * Collects lab runs group by group, keeping only the numbers the statistics need (not the rows), so a year of
 * history costs megabytes rather than gigabytes. Feed it rows one at a time, then call finish().
 */
const METRIC_IDS = Object.keys(METRICS);
export class GroupAccumulator {
  constructor() { this.groups = new Map(); }
  add(r) {
    if (r.tool !== 'lighthouse' && r.tool !== 'psi') return;
    if (r.warmup) return;
    const k = groupKey(r);
    let g = this.groups.get(k);
    if (!g) {
      g = { key: k, tool: r.tool, url: r.url, device: r.device, network: r.network, region: r.region, okN: 0, failedN: 0, batches: new Set(), vals: {}, bench: [], versions: new Set(), chromes: new Set(), finals: new Set() };
      for (const id of METRIC_IDS) g.vals[id] = [];
      this.groups.set(k, g);
    }
    g.batches.add(r.batch_id);
    if (!r.ok) { g.failedN++; return; }
    g.okN++;
    for (const id of METRIC_IDS) { const v = r.metrics?.[id]; if (typeof v === 'number' && Number.isFinite(v)) g.vals[id].push(v); }
    const b = r.env?.benchmarkIndex;
    if (typeof b === 'number') g.bench.push(b);
    if (r.env?.lighthouseVersion) g.versions.add(r.env.lighthouseVersion);
    const c = r.env?.chromeVersion?.split('.')[0];
    if (c) g.chromes.add(c);
    if (r.env?.finalUrl) g.finals.add(pageIdentity(r.env.finalUrl)); // where the page really ended up, after redirects
  }
  finish(settings = {}) { return finishGroups(this.groups, settings); }
}

/** Builds per-group lab statistics and data-quality flags from raw measurement rows (any iterable). */
export function labGroups(rows, settings = {}) {
  const acc = new GroupAccumulator();
  for (const r of rows) acc.add(r);
  return acc.finish(settings);
}

function finishGroups(groups, settings) {
  const cvLimit = settings.unstableCvPct ?? 10;
  const out = [];
  for (const g of groups.values()) {
    const metrics = {};
    for (const [id, def] of Object.entries(METRICS)) {
      const st = summarize(g.vals[id], def);
      metrics[id] = { ...st, rating: rate(def, st.median) };
    }
    const bench = g.bench;
    const versions = [...g.versions];
    const attempts = g.okN + g.failedN;
    const flags = [];
    if (g.okN < 3) flags.push({ level: 'bad', short: 'Low confidence', text: `Only ${g.okN} successful run${g.okN === 1 ? '' : 's'} (low confidence)` });
    if (attempts && g.failedN / attempts > 0.2) flags.push({ level: 'bad', short: 'Many failures', text: `${g.failedN} of ${attempts} attempts failed` });
    else if (g.failedN) flags.push({ level: 'warn', short: 'Retries', text: `${g.failedN} of ${attempts} attempts failed and were retried or excluded` });
    if (metrics.lcp.n >= 3 && metrics.lcp.cv > cvLimit) flags.push({ level: 'bad', short: 'Unstable', text: `Unstable: LCP varies ${metrics.lcp.cv.toFixed(1)}% between runs (limit ${cvLimit}%)` });
    if (metrics.score.n >= 3 && metrics.score.cv > cvLimit) flags.push({ level: 'warn', short: 'Score varies', text: `Score varies ${metrics.score.cv.toFixed(1)}% between runs` });
    if (versions.length > 1) flags.push({ level: 'warn', short: 'Mixed Lighthouse', text: `Mixed Lighthouse versions (${versions.join(', ')}); results are not strictly comparable` });
    const benchMed = median(bench);
    const slowRuns = benchMed > 0 ? bench.filter((x) => Math.abs(x - benchMed) / benchMed > 0.2).length : 0;
    if (slowRuns) flags.push({ level: 'warn', short: 'Busy host', text: `${slowRuns} run${slowRuns === 1 ? '' : 's'} with test machine speed more than 20% from the median (busy host)` });
    const chromes = [...g.chromes];
    if (chromes.length > 1) flags.push({ level: 'warn', short: 'Mixed Chrome', text: `Mixed Chrome versions (${chromes.join(', ')}); results are not strictly comparable` });
    const finals = [...g.finals];
    if (finals.length > 1) flags.push({ level: 'warn', short: 'Page moved', text: `Final page changed during this period (${finals.slice(0, 3).join(' → ')}); the trend may mix two different pages` });
    const outliers = (metrics.lcp.outliers || 0) + (metrics.tbt.outliers || 0);
    if (outliers) flags.push({ level: 'warn', short: 'Outliers', text: `${outliers} outlier value${outliers === 1 ? '' : 's'} kept in the data (more than 2× the median)` });
    out.push({
      key: g.key, tool: g.tool, url: g.url, device: g.device, network: g.network, region: g.region,
      n: g.okN, failed: g.failedN, attempts, batches: g.batches.size,
      metrics, versions, benchmark: summarize(bench), flags,
      reliable: !flags.some((f) => f.level === 'bad'),
    });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Per-batch medians for each test (the trend charts), built while rows stream past. Rows must arrive in the
 * order they were measured, so one test's runs in one batch are neighbours.
 */
export class TrendBuilder {
  constructor(ids) { this.ids = ids; this.cur = null; this.series = {}; }
  add(r, at) {
    if (r.warmup || !r.ok || (r.tool !== 'lighthouse' && r.tool !== 'psi')) return;
    const key = groupKey(r);
    if (this.cur && (this.cur.key !== key || this.cur.batchId !== r.batch_id)) this.flush();
    if (!this.cur) { this.cur = { key, batchId: r.batch_id, at, vals: {} }; for (const id of this.ids) this.cur.vals[id] = []; }
    for (const id of this.ids) { const v = r.metrics?.[id]; if (typeof v === 'number' && Number.isFinite(v)) this.cur.vals[id].push(v); }
  }
  flush() {
    const c = this.cur; if (!c) return;
    const point = { batchId: c.batchId, at: c.at, metrics: {} };
    // Only median, minimum, maximum and count are charted; a full summarize() here ran 490,000 times for a year of data.
    for (const id of this.ids) {
      const v = c.vals[id].sort((a, b) => a - b);
      point.metrics[id] = v.length ? { median: quantile(v, 0.5), min: v[0], max: v[v.length - 1], n: v.length } : { median: undefined, min: undefined, max: undefined, n: 0 };
    }
    (this.series[c.key] ||= []).push(point);
    this.cur = null;
  }
  finish(maxPoints = 400) {
    this.flush();
    return Object.fromEntries(Object.entries(this.series).map(([k, pts]) => [k, thinTrend(pts, maxPoints)]));
  }
}

/**
 * Keeps a chart readable and a response small: more than maxPoints batches are merged into maxPoints
 * neighbouring groups (median of the medians, lowest minimum, highest maximum, total runs).
 */
export function thinTrend(points, maxPoints = 400) {
  if (points.length <= maxPoints) return points;
  const size = Math.ceil(points.length / maxPoints);
  const out = [];
  for (let i = 0; i < points.length; i += size) {
    const chunk = points.slice(i, i + size);
    const last = chunk[chunk.length - 1], mid = chunk[Math.floor(chunk.length / 2)];
    const metrics = {};
    for (const id of Object.keys(chunk[0].metrics)) {
      const ms = chunk.map((p) => p.metrics[id]).filter((m) => m.n > 0);
      metrics[id] = ms.length
        ? { median: median(ms.map((m) => m.median)), min: Math.min(...ms.map((m) => m.min)), max: Math.max(...ms.map((m) => m.max)), n: ms.reduce((a, m) => a + m.n, 0) }
        : { median: undefined, min: undefined, max: undefined, n: 0 };
    }
    out.push({ batchId: last.batchId, at: mid.at, metrics });
  }
  return out;
}
/** Latest field record per URL + form factor (field data is never averaged). */
export function fieldRecords(rows) {
  const latest = new Map();
  for (const r of rows) {
    if (r.tool !== 'crux' || !r.ok || !r.metrics?.field) continue;
    const k = `${r.url}|${r.device}`;
    const prev = latest.get(k);
    if (!prev || r.created_at > prev.created_at) latest.set(k, r);
  }
  return [...latest.values()].map((r) => {
    const field = {};
    for (const [id, def] of Object.entries(FIELD_METRICS)) {
      const f = r.metrics.field[id];
      if (f) field[id] = { ...f, rating: rate(def, f.p75) };
    }
    return { url: r.url, formFactor: r.device, level: r.metrics.level, period: r.metrics.period, fetchedAt: r.metrics.fetchedAt || r.created_at, field };
  });
}

export function verdict(groups) {
  if (!groups.length) return { label: 'No data', tone: 'muted', reason: 'No successful lab runs in this scope.' };
  if (groups.some((g) => !g.reliable)) return { label: 'Unreliable', tone: 'bad', reason: 'At least one test has too few runs, too many failures, or too much variation to trust.' };
  const weak = groups.filter((g) => ['lcp', 'tbt', 'cls'].some((m) => g.metrics[m].rating && g.metrics[m].rating !== 'good'));
  if (weak.length) return { label: 'Needs attention', tone: 'warn', reason: `${weak.length} of ${groups.length} tests have a Core Web Vital outside the good range.` };
  return { label: 'Good', tone: 'ok', reason: 'All Core Web Vitals are in the good range and the data is stable.' };
}

// ---------- formatting ----------
export function fmt(metricId, value, field = false) {
  if (value == null || Number.isNaN(value)) return '–';
  const def = (field ? FIELD_METRICS : METRICS)[metricId] || {};
  switch (def.unit) {
    case 's': return `${(value / 1000).toFixed(2)} s`;
    case 'ms': return `${Math.round(value)} ms`;
    case 'KB': return value >= 1024 ? `${(value / 1024).toFixed(2)} MB` : `${Math.round(value)} KB`;
    case 'pts': return `${Math.round(value)}`;
    default: return metricId === 'cls' ? value.toFixed(3) : String(Math.round(value * 100) / 100);
  }
}
export const pct = (x, d = 1) => (x == null ? '–' : `${(x * 100).toFixed(d)}%`);
