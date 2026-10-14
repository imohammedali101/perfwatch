// Builds synthetic measurement rows shaped like reports.collect() output (metrics/env already parsed).
let nextId = 1;

export function lhRun({ batch = 1, url = 'https://a.test/', device = 'moto-g-power', network = 'slow-4g', region = 'local', ok = true, warmup = false, env = {}, ...metrics } = {}) {
  return {
    id: nextId++, batch_id: batch, step_id: null, tool: 'lighthouse', url, device, network, region, run_index: 0, warmup: warmup ? 1 : 0, ok: ok ? 1 : 0,
    metrics: ok ? { score: 90, fcp: 1200, lcp: 2000, tbt: 100, cls: 0.05, si: 2500, tti: 3000, ttfb: 200, bytes: 900, requests: 30, ...metrics } : {},
    env: { lighthouseVersion: '13.5.0', chromeVersion: '141.0.1.2', benchmarkIndex: 2000, ...env },
    artifact: null, error: ok ? null : 'failed', created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, nextId)).toISOString(),
  };
}

/** n runs of one test whose metric `id` takes the given values in turn. */
export function runsOf(values, id, base = {}) {
  return values.map((v) => lhRun({ ...base, [id]: v }));
}

export function batchRow(id, extra = {}) {
  return { id, name: `b${id}`, kind: 'audit', status: 'done', config: { plan: { runs: 5, method: 'simulate', devices: ['moto-g-power'], networks: ['slow-4g'] } }, env: {}, created_at: '2026-01-01T00:00:00.000Z', ...extra };
}

/** A comparison column as reports.compareColumns expects it. */
export function column(label, measurements, { kind = 'batch', batches } = {}) {
  const ids = [...new Set(measurements.map((m) => m.batch_id))];
  return { label, kind, id: label, data: { measurements, batches: batches || ids.map((i) => batchRow(i)), steps: [] } };
}
