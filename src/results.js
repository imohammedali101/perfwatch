// Everything the Results page shows, computed from a (read-only) database connection.
//
// Pure of the server's own state, so it can run in a worker thread: a year of history is hundreds of
// thousands of rows, and a request for it must not freeze the server or be able to run it out of memory.
// Rows stream past and only the numbers the statistics need are kept (see GroupAccumulator, TrendBuilder).
import { GroupAccumulator, TrendBuilder, fieldRecords, verdict } from './stats.js';
import { CORE_METRICS } from './presets.js';

const parse = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch { return fallback; } };

const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

/** @param db a node:sqlite DatabaseSync. @param q the request's query (days, tool, url, device, network, region, site, plan). */
export function computeResults(db, q, settings, nowMs = Date.now()) {
  const days = Math.min(3650, Math.max(1, Number(q.days) || 30));
  const since = new Date(nowMs - days * 86400e3).toISOString();
  const tool = q.tool === 'psi' ? 'psi' : 'lighthouse';
  // Warm-up runs are never measured, so they are not even read.
  const where = ['m.created_at >= ?', 'm.tool = ?', 'm.warmup = 0'], args = [since, tool];
  for (const k of ['url', 'device', 'network', 'region']) if (q[k]) { where.push(`m.${k} = ?`); args.push(q[k]); }
  if (q.site) { where.push('instr(m.url, ?) = 1'); args.push(`${String(q.site).replace(/\/+$/, '')}/`); } // one origin, every page under it
  if (q.plan) { where.push('b.plan_id = ?'); args.push(Number(q.plan)); }
  // The three environment values are read inside SQLite, so the large env JSON never becomes a JS string.
  const sql = `SELECT m.batch_id, m.tool, m.url, m.device, m.network, m.region, m.ok, m.warmup, m.metrics,
      CASE WHEN json_valid(m.env) THEN json_extract(m.env, '$.benchmarkIndex', '$.lighthouseVersion', '$.chromeVersion') END AS envx, b.created_at AS batch_at
    FROM measurements m JOIN batches b ON b.id = m.batch_id WHERE ${where.join(' AND ')} ORDER BY m.id`;
  const acc = new GroupAccumulator(), trendBuilder = new TrendBuilder(CORE_METRICS);
  for (const r of db.prepare(sql).iterate(...args)) {
    const e = r.envx ? JSON.parse(r.envx) : [];
    const row = { batch_id: r.batch_id, tool: r.tool, url: r.url, device: r.device, network: r.network, region: r.region, ok: r.ok, warmup: r.warmup,
      metrics: parse(r.metrics, {}) || {}, env: { benchmarkIndex: e[0], lighthouseVersion: e[1], chromeVersion: e[2] } };
    acc.add(row);
    trendBuilder.add(row, r.batch_at);
  }
  const groups = acc.finish(settings);
  const trend = trendBuilder.finish();
  const opts = db.prepare('SELECT DISTINCT url, device, network, region FROM measurements WHERE tool = ? AND created_at >= ?').all(tool, since);
  // Real-user rows follow the page and site filters, so one site's field data can be read alone.
  const fieldWhere = ["tool = 'crux'", 'ok = 1', 'created_at >= ?'], fieldArgs = [since];
  if (q.url) { fieldWhere.push('url = ?'); fieldArgs.push(q.url); }
  if (q.site) { fieldWhere.push('instr(url, ?) = 1'); fieldArgs.push(`${String(q.site).replace(/\/+$/, '')}/`); }
  const fieldRows = db.prepare(`SELECT * FROM measurements WHERE ${fieldWhere.join(' AND ')} ORDER BY id DESC LIMIT 200`).all(...fieldArgs).map((r) => ({ ...r, metrics: parse(r.metrics, {}) }));
  const urls = [...new Set(opts.map((o) => o.url))];
  return {
    groups, trend, field: fieldRecords(fieldRows), verdict: verdict(groups),
    options: {
      urls, devices: [...new Set(opts.map((o) => o.device))], networks: [...new Set(opts.map((o) => o.network))], regions: [...new Set(opts.map((o) => o.region))],
      sites: [...new Set(urls.map(originOf).filter(Boolean))].sort(), plans: db.prepare('SELECT id, name FROM plans ORDER BY name').all().map((p) => ({ id: p.id, name: p.name })),
    },
  };
}
