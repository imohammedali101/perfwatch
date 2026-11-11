import { DEVICES, NETWORKS, estimateRunSeconds } from './presets.js';
import { validUrl } from './util.js';

export const INTERVALS = [15, 30, 60, 120, 180, 240, 360, 720, 1440];

export function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** @param k6Seconds the attached load test's duration, so the estimate covers the whole batch (the server looks it up). */
export function normalizePlan(input = {}, settings, k6Seconds = 0) {
  const errors = [], warnings = [];
  const urls = [...new Set((input.urls || []).map((u) => String(u).trim()).filter(Boolean))];
  if (!urls.length) errors.push('Add at least one page URL.');
  if (urls.length > 20) errors.push('Use 20 URLs or fewer per plan.');
  for (const u of urls) if (!validUrl(u)) errors.push(`"${u}" is not a full http(s) URL.`);
  const devices = (input.devices || []).filter((d) => DEVICES[d]);
  if (!devices.length) errors.push('Choose at least one device.');
  const networks = (input.networks || []).filter((n) => NETWORKS[n]);
  if (!networks.length) errors.push('Choose at least one network.');

  const runs = Math.round(Number(input.runs ?? 5));
  if (!Number.isFinite(runs) || runs < 1 || runs > 10) errors.push('Runs per test must be between 1 and 10.');
  if (runs % 2 === 0) warnings.push('An odd number of runs gives a cleaner median.');
  if (runs < 3) warnings.push('Fewer than 3 runs is marked low confidence in reports.');

  const knownRegions = new Set(['local', ...(settings.regions || []).map((r) => r.id)]);
  let regions = (input.regions || ['local']).filter((r) => knownRegions.has(r));
  if (!regions.length) regions = ['local'];

  const strategies = (input.psi?.strategies || ['mobile']).filter((x) => x === 'mobile' || x === 'desktop');
  const config = {
    urls, devices, networks, runs,
    warmup: input.warmup !== false,
    method: input.method === 'devtools' ? 'devtools' : 'simulate',
    regions,
    regionLabel: input.regionLabel ? String(input.regionLabel).replace(/[^a-z0-9\-_]/gi, '').slice(0, 30) : null,
    psi: { enabled: !!input.psi?.enabled, strategies: strategies.length ? strategies : ['mobile'] },
    crux: { enabled: !!input.crux?.enabled },
    probe: { enabled: input.probe?.enabled !== false }, // network path check; on unless switched off
    k6ProfileId: input.k6ProfileId ? Number(input.k6ProfileId) : null,
    crawl: normalizeCrawl(input.crawl, errors),
  };
  const pages = config.crawl.enabled ? Math.max(config.crawl.maxPages, urls.length) : urls.length;
  if (config.crawl.enabled && config.crawl.maxPages > 50) warnings.push(`Up to ${config.crawl.maxPages} pages can make batches very long. Start with 10–30.`);
  const totalRuns = pages * devices.length * networks.length * regions.length * (runs + (config.warmup ? 1 : 0));
  const estMin = Math.ceil((totalRuns * estimateRunSeconds(config.method) + k6Seconds) / 60);
  if (totalRuns > 150) warnings.push(`This plan runs ${totalRuns} audits per batch (about ${estMin} minutes). Consider fewer combinations.`);
  return { errors, warnings, config, totalRuns, estMin, pages, upTo: config.crawl.enabled };
}

export function normalizeCrawl(c = {}, errors = []) {
  const depth = Math.round(Number(c.depth ?? 2));
  const maxPages = Math.round(Number(c.maxPages ?? 20));
  if (c.enabled) {
    if (!(depth >= 1 && depth <= 10)) errors.push('Crawl depth must be between 1 and 10.');
    if (!(maxPages >= 1 && maxPages <= 200)) errors.push('Maximum pages must be between 1 and 200.');
  }
  return {
    enabled: !!c.enabled,
    depth: Math.min(10, Math.max(1, depth || 2)),
    maxPages: Math.min(200, Math.max(1, maxPages || 20)),
    scope: c.scope === 'site' ? 'site' : 'path',
    ignoreQuery: c.ignoreQuery !== false,
    respectRobots: c.respectRobots !== false,
    exclude: (Array.isArray(c.exclude) ? c.exclude : String(c.exclude || '').split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, 50),
  };
}

export function normalizeSchedule(input = {}, settings) {
  const errors = [];
  const tz = input.timezone || settings.defaultTimezone || 'UTC';
  if (!validTimezone(tz)) errors.push(`"${tz}" is not a valid timezone.`);
  const mode = input.mode === 'times' ? 'times' : 'interval';
  const intervalMin = INTERVALS.includes(Number(input.intervalMin)) ? Number(input.intervalMin) : 60;
  const times = [...new Set((input.times || []).map((t) => String(t).trim()).filter(Boolean))];
  for (const t of times) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) errors.push(`"${t}" is not a time in HH:MM (24-hour) format.`);
  if (mode === 'times' && !times.length) errors.push('Add at least one time of day, for example 09:00.');
  // Omitted days mean every day (API clients, the CLI). An explicit empty list is a form with every weekday unticked.
  const days = [...new Set((input.days || []).map(Number).filter((d) => d >= 0 && d <= 6))].sort();
  if (input.enabled && Array.isArray(input.days) && !input.days.length) errors.push('Choose at least one day.');
  return {
    errors,
    schedule: { enabled: !!input.enabled, mode, intervalMin, times: times.sort(), days: days.length === 7 ? [] : days, timezone: tz, missed: input.missed === 'catch-up' ? 'catch-up' : 'skip' },
  };
}

/** A batch that takes longer than its interval produces skipped slots; say so before it is saved. */
export function scheduleFit(estMin, schedule) {
  if (!schedule?.enabled || schedule.mode !== 'interval' || !(estMin > schedule.intervalMin)) return null;
  return `A batch takes about ${estMin} min but the plan repeats every ${schedule.intervalMin} min; slots will be skipped. Widen the interval or make the batch smaller.`;
}

export function describeSchedule(s) {
  if (!s?.enabled) return 'Manual only';
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = s.days?.length && s.days.length < 7 ? ` on ${s.days.map((d) => dayNames[d]).join(', ')}` : '';
  if (s.mode === 'times') return `Daily at ${s.times.join(', ')}${days} (${s.timezone})`;
  const label = s.intervalMin < 60 ? `Every ${s.intervalMin} minutes` : s.intervalMin === 60 ? 'Hourly' : s.intervalMin === 1440 ? 'Daily at 00:00' : `Every ${s.intervalMin / 60} hours`;
  return `${label}${days} (${s.timezone})`;
}
