// k6 test script. All behaviour comes from the JSON file in PW_CONFIG,
// which PerfWatch builds and validates (limits, allowed hosts) before running.
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const cfg = JSON.parse(open(__ENV.PW_CONFIG));
export const options = cfg.options;
// Count a response as failed only when it differs from the status each step expects (a 404 test is not a failure).
const expected = cfg.journey.map((step) => http.expectedStatuses(step.expectStatus));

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
