// Turns a full Lighthouse result (LHR) into compact metrics plus a trimmed artifact.

const num = (lhr, id) => {
  const v = lhr?.audits?.[id]?.numericValue;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

export function extractMetrics(lhr) {
  const score = lhr?.categories?.performance?.score;
  const diag = lhr?.audits?.diagnostics?.details?.items?.[0] || {};
  return {
    score: typeof score === 'number' ? Math.round(score * 100) : null,
    fcp: num(lhr, 'first-contentful-paint'),
    lcp: num(lhr, 'largest-contentful-paint'),
    tbt: num(lhr, 'total-blocking-time'),
    cls: num(lhr, 'cumulative-layout-shift'),
    si: num(lhr, 'speed-index'),
    tti: num(lhr, 'interactive'),
    ttfb: num(lhr, 'server-response-time'),
    bytes: num(lhr, 'total-byte-weight') != null ? num(lhr, 'total-byte-weight') / 1024 : null,
    requests: typeof diag.numRequests === 'number' ? diag.numRequests : null,
  };
}

export function extractEnv(lhr) {
  return {
    lighthouseVersion: lhr?.lighthouseVersion ?? null,
    benchmarkIndex: lhr?.environment?.benchmarkIndex ?? null,
    hostUserAgent: lhr?.environment?.hostUserAgent ?? null,
    chromeVersion: (lhr?.environment?.hostUserAgent || '').match(/Chrome\/([\d.]+)/)?.[1] ?? null,
    formFactor: lhr?.configSettings?.formFactor ?? null,
    throttlingMethod: lhr?.configSettings?.throttlingMethod ?? null,
    throttling: lhr?.configSettings?.throttling ?? null,
    screen: lhr?.configSettings?.screenEmulation ?? null,
    finalUrl: lhr?.finalDisplayedUrl ?? null,
    fetchTime: lhr?.fetchTime ?? null,
    warnings: lhr?.runWarnings ?? [],
  };
}

// The biggest improvement opportunities, so reports can say *why* a page is slow.
export function extractIssues(lhr, limit = 10) {
  const out = [];
  for (const [id, a] of Object.entries(lhr?.audits || {})) {
    if (a.score == null || a.score >= 0.9) continue;
    if (['informative', 'notApplicable', 'manual', 'error'].includes(a.scoreDisplayMode)) continue;
    if (['first-contentful-paint', 'largest-contentful-paint', 'total-blocking-time', 'cumulative-layout-shift', 'speed-index', 'interactive', 'max-potential-fid'].includes(id)) continue;
    const savings = a.metricSavings || {};
    const weight = (savings.LCP || 0) + (savings.FCP || 0) + (savings.TBT || 0) + (savings.CLS || 0) * 1000;
    out.push({ id, title: a.title, display: a.displayValue || '', score: a.score, savings, weight });
  }
  return out.sort((a, b) => b.weight - a.weight || a.score - b.score).slice(0, limit);
}

/**
 * Where the browser spent its main-thread time, from data Lighthouse already collects:
 * time by activity, the costliest scripts, and the longest tasks (what blocks taps and clicks).
 */
export function extractProfile(lhr) {
  const items = (id) => lhr?.audits?.[id]?.details?.items || [];
  const r = (x) => Math.round(x || 0);
  return {
    mainThread: items('mainthread-work-breakdown').map((i) => ({ label: i.groupLabel || i.group, ms: r(i.duration) })).filter((x) => x.ms > 0).sort((a, b) => b.ms - a.ms),
    scripts: items('bootup-time').map((i) => ({ url: i.url, totalMs: r(i.total), scriptingMs: r(i.scripting) })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 10),
    longTasks: items('long-tasks').map((i) => ({ url: i.url, ms: r(i.duration) })).sort((a, b) => b.ms - a.ms).slice(0, 5),
  };
}

export function runFailed(lhr) {
  if (!lhr) return 'No result returned';
  if (lhr.runtimeError?.code) return `${lhr.runtimeError.code}: ${lhr.runtimeError.message || ''}`.trim();
  const m = extractMetrics(lhr);
  if (m.score == null || m.lcp == null) return 'Performance score or LCP missing from result';
  return null;
}
