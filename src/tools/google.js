import { fetchWithTimeout, sleep } from '../util.js';
import { addUsage, usage, get, run, now, parse } from '../db.js';
import { extractMetrics, extractEnv, extractIssues, extractProfile, runFailed } from './lhr.js';

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
/** Waits between attempts (ms). Exported so tests can shorten them. */
export const RETRY_DELAYS = [5000, 15000];

async function withRetries(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!e.retryable || i === attempts - 1) break;
      await sleep(RETRY_DELAYS[i] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1]);
    }
  }
  throw lastErr;
}

const fail = (msg, retryable) => Object.assign(new Error(msg), { retryable });

// ---------- PageSpeed Insights ----------
const PSI_FIELD = {
  LARGEST_CONTENTFUL_PAINT_MS: 'lcp',
  INTERACTION_TO_NEXT_PAINT: 'inp',
  CUMULATIVE_LAYOUT_SHIFT_SCORE: 'cls',
  FIRST_CONTENTFUL_PAINT_MS: 'fcp',
  EXPERIMENTAL_TIME_TO_FIRST_BYTE: 'ttfb',
};

function psiField(exp) {
  if (!exp?.metrics) return null;
  const out = {};
  for (const [k, id] of Object.entries(PSI_FIELD)) {
    const m = exp.metrics[k];
    if (!m) continue;
    out[id] = { p75: id === 'cls' ? m.percentile / 100 : m.percentile, good: m.distributions?.[0]?.proportion ?? null };
  }
  return Object.keys(out).length ? out : null;
}

/** `budget`: daily PSI call limit; every attempt (retries included) counts against it. */
export async function runPsi(url, strategy, apiKey, budget = Infinity) {
  const u = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  u.searchParams.set('url', url);
  u.searchParams.set('strategy', strategy);
  u.searchParams.set('category', 'performance');
  if (apiKey) u.searchParams.set('key', apiKey);

  const json = await withRetries(async () => {
    if (usage('psi') >= budget) throw fail(`Daily PSI budget used (${budget}/day)`, false);
    addUsage('psi');
    let res;
    try { res = await fetchWithTimeout(u, {}, 120000); } catch (e) { throw fail(`PSI request failed: ${e.message}`, true); }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const msg = parse(body)?.error?.message || res.statusText;
      throw fail(`PSI returned ${res.status}: ${msg}`.slice(0, 300), RETRYABLE.has(res.status));
    }
    return res.json();
  });

  const lhr = json.lighthouseResult;
  const error = runFailed(lhr);
  return {
    ok: !error,
    error,
    metrics: { ...extractMetrics(lhr), field: psiField(json.loadingExperience), originField: psiField(json.originLoadingExperience) },
    env: extractEnv(lhr),
    issues: extractIssues(lhr),
    profile: extractProfile(lhr),
  };
}

// ---------- Chrome UX Report (real users, 28-day rolling window) ----------
const CRUX_FIELD = {
  largest_contentful_paint: 'lcp',
  interaction_to_next_paint: 'inp',
  cumulative_layout_shift: 'cls',
  first_contentful_paint: 'fcp',
  experimental_time_to_first_byte: 'ttfb',
};

async function cruxQuery(body, apiKey) {
  const res = await fetchWithTimeout(`https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, 30000).catch((e) => { throw fail(`CrUX request failed: ${e.message}`, true); });
  if (res.status === 404) return null;
  if (!res.ok) {
    const msg = parse(await res.text().catch(() => ''))?.error?.message || res.statusText;
    throw fail(`CrUX returned ${res.status}: ${msg}`.slice(0, 300), RETRYABLE.has(res.status));
  }
  return res.json();
}

function cruxParse(json, level) {
  const rec = json?.record;
  if (!rec) return null;
  const field = {};
  for (const [k, id] of Object.entries(CRUX_FIELD)) {
    const m = rec.metrics?.[k];
    if (!m) continue;
    field[id] = { p75: Number(m.percentiles?.p75), good: m.histogram?.[0]?.density ?? null };
  }
  const cp = rec.collectionPeriod;
  const fmt = (d) => d ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null;
  return { level, field, period: cp ? { from: fmt(cp.firstDate), to: fmt(cp.lastDate) } : null };
}

/** Returns { data, cached, fetchedAt } where data may be null if Google has no data for this page. */
export async function getCrux(url, formFactor, apiKey, cacheHours = 24, onApiCall = () => {}) {
  const key = `crux:${url}:${formFactor}`;
  const hit = get('SELECT fetched_at, value FROM cache WHERE key = ?', key);
  if (hit && Date.now() - Date.parse(hit.fetched_at) < cacheHours * 3600e3) {
    return { data: parse(hit.value), cached: true, fetchedAt: hit.fetched_at };
  }
  const data = await withRetries(async () => {
    onApiCall();
    addUsage('crux');
    const page = await cruxQuery({ url, formFactor }, apiKey);
    if (page) return cruxParse(page, 'page');
    onApiCall();
    addUsage('crux');
    const origin = await cruxQuery({ origin: new URL(url).origin, formFactor }, apiKey);
    return origin ? cruxParse(origin, 'origin') : null;
  });
  const fetchedAt = now();
  run('INSERT INTO cache(key, fetched_at, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fetched_at = excluded.fetched_at, value = excluded.value', key, fetchedAt, JSON.stringify(data));
  return { data, cached: false, fetchedAt };
}
