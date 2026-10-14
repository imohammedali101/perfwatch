// PSI and CrUX clients against recorded response shapes, with fetch mocked (no API key, no network).
import '../helpers/tmpdata.js';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runPsi, getCrux, RETRY_DELAYS } from '../../src/tools/google.js';
import { usage, run } from '../../src/db.js';

RETRY_DELAYS.splice(0, RETRY_DELAYS.length, 0, 0);
const fixture = (f) => JSON.parse(fs.readFileSync(new URL(`../fixtures/${f}`, import.meta.url)));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Mocks fetch with a list of responses (or functions/errors), returned in order. */
function script(...responses) {
  const calls = [];
  mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r() : r;
  });
  return calls;
}
beforeEach(() => { mock.restoreAll(); run('DELETE FROM api_usage'); run('DELETE FROM cache'); });

test('PSI: parses lab metrics, environment and field data', async () => {
  const calls = script(json(fixture('psi-mobile.json')));
  const r = await runPsi('https://a.test/', 'mobile', 'KEY');
  assert.equal(r.ok, true);
  assert.equal(r.metrics.score, 72);
  assert.equal(r.metrics.lcp, 3100);
  assert.equal(r.metrics.field.cls.p75, 0.05); // CrUX CLS percentile is ×100 in PSI
  assert.equal(r.metrics.field.lcp.p75, 2400);
  assert.equal(r.metrics.field.lcp.good, 0.77);
  assert.equal(r.metrics.originField.inp.p75, 180);
  assert.equal(r.env.lighthouseVersion, '13.0.0');
  const u = new URL(calls[0].url);
  assert.equal(u.searchParams.get('strategy'), 'mobile');
  assert.equal(u.searchParams.get('key'), 'KEY');
  assert.equal(usage('psi'), 1);
});

test('PSI: 429 and 500 are retried, then succeed', async () => {
  const calls = script(json({ error: { message: 'Quota' } }, 429), json({}, 500), json(fixture('psi-mobile.json')));
  const r = await runPsi('https://a.test/', 'mobile', '');
  assert.equal(r.ok, true);
  assert.equal(calls.length, 3);
  assert.equal(usage('psi'), 3);
});

test('PSI: 400 is not retried; network errors are retried and then reported', async () => {
  let calls = script(json({ error: { message: 'Bad url' } }, 400));
  await assert.rejects(runPsi('https://a.test/', 'mobile', ''), /PSI returned 400: Bad url/);
  assert.equal(calls.length, 1);
  calls = script(new Error('socket hang up'));
  await assert.rejects(runPsi('https://a.test/', 'mobile', ''), /PSI request failed: socket hang up/);
  assert.equal(calls.length, 3);
});

test('PSI: retries stop at the daily budget', async () => {
  const calls = script(json({}, 503));
  await assert.rejects(runPsi('https://a.test/', 'mobile', '', 2), /Daily PSI budget used/);
  assert.equal(calls.length, 2);
  assert.equal(usage('psi'), 2);
});

test('PSI: a Lighthouse runtime error inside a 200 response is a failed run', async () => {
  const body = fixture('psi-mobile.json');
  body.lighthouseResult.runtimeError = { code: 'FAILED_DOCUMENT_REQUEST', message: 'net::ERR' };
  script(json(body));
  const r = await runPsi('https://a.test/', 'mobile', '');
  assert.equal(r.ok, false);
  assert.match(r.error, /FAILED_DOCUMENT_REQUEST/);
});

test('CrUX: page record parsed; 404 falls back to origin; no data at all returns null', async () => {
  let calls = script(json(fixture('crux-page.json')));
  let r = await getCrux('https://a.test/', 'PHONE', 'KEY');
  assert.equal(r.cached, false);
  assert.equal(r.data.level, 'page');
  assert.equal(r.data.field.lcp.p75, 2100);
  assert.equal(r.data.field.cls.p75, 0.04);
  assert.deepEqual(r.data.period, { from: '2026-09-01', to: '2026-09-28' });
  assert.deepEqual(calls[0].body, { url: 'https://a.test/', formFactor: 'PHONE' });

  calls = script(json({ error: { message: 'not found' } }, 404), json(fixture('crux-page.json')));
  r = await getCrux('https://b.test/x', 'DESKTOP', 'KEY');
  assert.equal(r.data.level, 'origin');
  assert.deepEqual(calls[1].body, { origin: 'https://b.test', formFactor: 'DESKTOP' });

  script(json({}, 404));
  r = await getCrux('https://c.test/', 'PHONE', 'KEY');
  assert.equal(r.data, null);
});

test('CrUX: results are cached; the budget hook can stop a call', async () => {
  const calls = script(json(fixture('crux-page.json')));
  await getCrux('https://a.test/', 'PHONE', 'KEY', 24);
  const again = await getCrux('https://a.test/', 'PHONE', 'KEY', 24);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
  await assert.rejects(getCrux('https://new.test/', 'PHONE', 'KEY', 24, () => { throw new Error('Daily CrUX budget used'); }), /budget/);
});
