import '../helpers/tmpdata.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlan, normalizeSchedule, normalizeCrawl, describeSchedule, validTimezone, scheduleFit, runsPerDay, capacityWarnings } from '../../src/plans.js';
import { validUrl } from '../../src/util.js';

const S = { regions: [{ id: 'eu' }], defaultTimezone: 'UTC' };
const ok = { urls: ['https://a.test/'], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 5 };

test('normalizePlan: valid plan, totals and estimate', () => {
  const p = normalizePlan({ ...ok, devices: ['moto-g-power', 'desktop-1350'] }, S);
  assert.deepEqual(p.errors, []);
  assert.equal(p.totalRuns, 1 * 2 * 1 * 1 * 6); // runs + warm-up
  assert.equal(p.config.method, 'simulate');
  assert.deepEqual(p.config.regions, ['local']);
});

test('normalizePlan: errors at the boundaries', () => {
  const errs = (input) => normalizePlan({ ...ok, ...input }, S).errors;
  assert.match(errs({ urls: [] })[0], /at least one page/);
  assert.match(errs({ urls: Array.from({ length: 21 }, (_, i) => `https://a.test/${i}`) })[0], /20 URLs or fewer/);
  assert.match(errs({ urls: ['ftp://a.test/'] })[0], /not a full http/);
  assert.match(errs({ urls: ['javascript:alert(1)'] })[0], /not a full http/);
  assert.match(errs({ devices: ['nope'] })[0], /device/);
  assert.match(errs({ networks: [] })[0], /network/);
  assert.match(errs({ runs: 0 })[0], /between 1 and 10/);
  assert.match(errs({ runs: 11 })[0], /between 1 and 10/);
  assert.deepEqual(errs({ runs: 10 }), []);
  assert.deepEqual(errs({ urls: Array.from({ length: 20 }, (_, i) => `https://a.test/${i}`) }), []);
});

test('normalizePlan: unknown regions fall back to local; warnings for even and low runs', () => {
  assert.deepEqual(normalizePlan({ ...ok, regions: ['mars'] }, S).config.regions, ['local']);
  assert.deepEqual(normalizePlan({ ...ok, regions: ['eu', 'mars'] }, S).config.regions, ['eu']);
  const w = normalizePlan({ ...ok, runs: 2 }, S).warnings.join(' ');
  assert.match(w, /odd number/);
  assert.match(w, /Fewer than 3/);
  assert.equal(normalizePlan({ ...ok, regionLabel: 'us east<script>' }, S).config.regionLabel, 'useastscript');
});

test('normalizeCrawl: bounds and defaults', () => {
  const e = [];
  normalizeCrawl({ enabled: true, depth: 11, maxPages: 0 }, e);
  assert.equal(e.length, 2);
  const c = normalizeCrawl({ enabled: true, depth: 3, maxPages: 200, exclude: '/logout\n\n/admin' }, []);
  assert.deepEqual([c.depth, c.maxPages, c.exclude], [3, 200, ['/logout', '/admin']]);
  assert.equal(normalizeCrawl({}).scope, 'path');
  const p = normalizePlan({ ...ok, crawl: { enabled: true, maxPages: 60 } }, S);
  assert.equal(p.pages, 60);
  assert.match(p.warnings.join(' '), /Up to 60 pages/);
});

test('normalizeSchedule and describeSchedule', () => {
  assert.match(normalizeSchedule({ timezone: 'Mars/Base' }, S).errors[0], /not a valid timezone/);
  assert.match(normalizeSchedule({ mode: 'times', times: ['24:00'] }, S).errors[0], /HH:MM/);
  assert.match(normalizeSchedule({ mode: 'times', times: [] }, S).errors[0], /at least one time/);
  const s = normalizeSchedule({ enabled: true, mode: 'times', times: ['17:00', '09:00', '09:00'], days: [5, 1, 1, 9] }, S).schedule;
  assert.deepEqual(s.times, ['09:00', '17:00']);
  assert.deepEqual(s.days, [1, 5]);
  assert.equal(normalizeSchedule({ intervalMin: 7 }, S).schedule.intervalMin, 60);
  assert.equal(describeSchedule(s), 'Daily at 09:00, 17:00 on Mon, Fri (UTC)');
  assert.equal(describeSchedule({ enabled: false }), 'Manual only');
  assert.equal(validTimezone('Asia/Kolkata'), true);
});

test('url helpers', () => {
  assert.equal(validUrl('https://a.test/x'), true);
  assert.equal(validUrl('file:///etc/passwd'), false);
});

test('a schedule with every weekday unticked is an error; all seven days are stored as "every day"', () => {
  const S = { defaultTimezone: 'UTC' };
  assert.match(normalizeSchedule({ enabled: true, days: [] }, S).errors.join(), /at least one day/);
  assert.deepEqual(normalizeSchedule({ enabled: false, days: [] }, S).errors, []);
  assert.deepEqual(normalizeSchedule({ enabled: true }, S).errors, []); // omitted = every day (API clients, the CLI)
  assert.deepEqual(normalizeSchedule({ enabled: true, days: [0, 1, 2, 3, 4, 5, 6] }, S).schedule.days, []);
  assert.deepEqual(normalizeSchedule({ enabled: true, days: [1, 3] }, S).schedule.days, [1, 3]);
});

test('the estimate includes an attached load test, and a batch that cannot fit its interval is warned about', () => {
  const base = normalizePlan(ok, S).estMin;
  assert.equal(normalizePlan(ok, S, 600).estMin, base + 10);
  assert.match(scheduleFit(40, { enabled: true, mode: 'interval', intervalMin: 15 }), /about 40 min.*repeats every 15 min.*skipped/);
  assert.equal(scheduleFit(14, { enabled: true, mode: 'interval', intervalMin: 15 }), null);
  assert.equal(scheduleFit(40, { enabled: false, mode: 'interval', intervalMin: 15 }), null);
  assert.equal(scheduleFit(40, { enabled: true, mode: 'times', times: ['09:00'] }), null);
});

test('priority is critical, normal or low; anything else is normal', () => {
  for (const [given, want] of [['critical', 'critical'], ['low', 'low'], ['normal', 'normal'], [undefined, 'normal'], ['urgent', 'normal'], [5, 'normal']]) {
    assert.equal(normalizePlan({ ...ok, priority: given }, S).config.priority, want, String(given));
  }
});

test('runsPerDay: intervals and set times, scaled by the weekdays chosen', () => {
  const sched = (o) => ({ enabled: true, mode: 'interval', intervalMin: 15, times: [], days: [], ...o });
  assert.equal(runsPerDay(sched()), 96);
  assert.equal(runsPerDay(sched({ mode: 'times', times: ['03:00', '15:00'] })), 2);
  assert.equal(runsPerDay(sched({ mode: 'times', times: ['03:00'], days: [1, 3] })), 2 / 7);
  assert.equal(runsPerDay(sched({ enabled: false })), 0);
});

test('capacityWarnings: a long plan that keeps a frequent one waiting, and a day that is overbooked', () => {
  const every = (intervalMin) => ({ enabled: true, mode: 'interval', intervalMin, times: [], days: [] });
  const daily = { enabled: true, mode: 'times', intervalMin: 60, times: ['02:00'], days: [] };
  const w = capacityWarnings([{ name: 'Critical pages', estMin: 5, schedule: every(15) }, { name: 'Full sweep', estMin: 300, schedule: daily }]); // 96 x 5 + 300 min = 54% of the day: only the blocking warning
  assert.equal(w.length, 1);
  assert.match(w[0], /"Full sweep" takes about 5\.0 h per run, longer than "Critical pages" repeats \(every 15 min\)/);
  assert.match(w[0], /about 20 of its slots are skipped/);
  // Nothing to say when everything fits.
  assert.deepEqual(capacityWarnings([{ name: 'A', estMin: 10, schedule: every(60) }, { name: 'B', estMin: 20, schedule: daily }]), []);
  // Overbooked: 96 batches of 12 min is 19.2 h of the day, plus a 5 h sweep, is over 80% of 24 h.
  const total = capacityWarnings([{ name: 'A', estMin: 12, schedule: every(15) }, { name: 'B', estMin: 300, schedule: daily }]).find((x) => /of every 24 h/.test(x));
  assert.match(total, /about 24\.2 h of every 24 h \(101%\)/);
  // Plans or load tests that do not run on a schedule are not part of the load.
  assert.deepEqual(capacityWarnings([{ name: 'Manual', estMin: 600, schedule: { enabled: false, mode: 'interval', intervalMin: 15, times: [], days: [] } }]), []);
});

test('psi.everyHours: 0 (every batch) by default, whole hours up to a week, nonsense is 0', () => {
  const at = (v) => normalizePlan({ ...ok, psi: { enabled: true, everyHours: v } }, S).config.psi.everyHours;
  assert.deepEqual([at(undefined), at(6), at(500), at(-3), at('x')], [0, 6, 168, 0, 0]);
});
