// k6 test script. All behaviour comes from the JSON file in PW_CONFIG,
// which PerfWatch builds and validates (limits, allowed hosts) before running.
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const cfg = JSON.parse(open(__ENV.PW_CONFIG));
export const options = cfg.options;
// Count a response as failed only when it differs from the status each step expects (a 404 test is not a failure).
const expected = cfg.journey.map((step) => http.expectedStatuses(step.expectStatus));

// What each response really was. Without server access these are the only signs that a result
// measured the CDN rather than the site, or that the host started refusing the test.
const counters = Object.fromEntries(['cache_hit', 'cache_miss', 'cache_unknown', 'status_2xx', 'status_3xx', 'status_403', 'status_429', 'status_4xx', 'status_5xx', 'status_network']
  .map((n) => [n, new Counter(`pw_${n}`)]));
function classify(res) {
  const s = res.status;
  counters[s === 0 ? 'status_network' : s === 429 ? 'status_429' : s === 403 ? 'status_403' : s >= 500 ? 'status_5xx' : s >= 400 ? 'status_4xx' : s >= 300 ? 'status_3xx' : 'status_2xx'].add(1);
  if (s === 0) return;
  const h = {};
  for (const k in res.headers) h[k.toLowerCase()] = String(res.headers[k]).toLowerCase();
  const v = h['cf-cache-status'] || h['x-cache'] || h['x-cache-status'] || h['x-vercel-cache'] || h['x-nf-cache-status'] || h['cdn-cache'] || '';
  const hit = /\bhit\b|stale|revalidated/.test(v) || (!v && Number(h.age) > 0);
  counters[hit ? 'cache_hit' : /\bmiss\b|expired/.test(v) ? 'cache_miss' : 'cache_unknown'].add(1);
}

function think() {
  const min = cfg.thinkMin || 0;
  const max = cfg.thinkMax || 0;
  if (max > 0) sleep(min + Math.random() * Math.max(0, max - min));
}

export default function () {
  cfg.journey.forEach((step, i) => {
    group(step.name, () => {
      const params = {
        headers: Object.assign({}, cfg.headers || {}, step.headers || {}),
        tags: { name: step.name },
        timeout: cfg.timeout || '30s',
        responseType: step.expectText ? 'text' : 'none',
        responseCallback: expected[i],
      };
      const res = http.request(step.method, step.url, step.body || null, params);
      classify(res);
      const checks = {};
      checks[`${step.name}: status ${step.expectStatus}`] = (r) => r.status === step.expectStatus;
      if (step.expectText) checks[`${step.name}: page contains expected text`] = (r) => typeof r.body === 'string' && r.body.indexOf(step.expectText) !== -1;
      check(res, checks);
    });
    think();
  });
}

export function handleSummary(data) {
  const out = { stdout: '\nPerfWatch: summary saved.\n' };
  out[__ENV.PW_SUMMARY] = JSON.stringify(data);
  return out;
}
