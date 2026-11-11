// One report request as plain data in and plain data out, so the same code runs on the main thread (small reports) and
// in a worker thread (large ones) and gives the same bytes either way.
import { buildReport, buildCsv, buildCompareReport, csvFromMeasurements } from './reports.js';

/** @param task { scope, id, query, format } @returns { kind: 'csv'|'json', text } or { kind: 'md', markdown, verdict, reportId } */
export function reportTask({ scope, id, query, format }) {
  let rep;
  if (scope === 'compare') {
    try { rep = buildCompareReport(query); } catch (e) { throw Object.assign(new Error(e.message), { status: 400, expected: true }); }
    if (format === 'csv') return { kind: 'csv', text: csvFromMeasurements(rep.measurements) };
  } else {
    if (format === 'csv') return { kind: 'csv', text: buildCsv(scope, id, query) };
    rep = buildReport(scope, id, query);
  }
  if (format === 'json') return { kind: 'json', text: JSON.stringify(rep.json, null, 2) };
  return { kind: 'md', markdown: rep.markdown, verdict: rep.verdict, reportId: rep.reportId };
}
