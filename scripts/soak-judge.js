// Decides whether a soak run is flat. Pure functions, so the rules are tested on real recorded data.
//
// Why not a least-squares line: memory moves in steps (the allocator keeps or returns blocks), and a
// line fitted through one step reads as steady growth. The median of all pairwise slopes (Theil–Sen)
// is not moved by a step, but still follows a real leak, which keeps climbing.

/** Median slope between all pairs of points, per hour. rows: [{ minute, <key> }]. */
export function theilSenPerHour(rows, key, maxPoints = 240) {
  const step = Math.max(1, Math.ceil(rows.length / maxPoints));
  const pts = rows.filter((_, i) => i % step === 0).map((r) => [r.minute / 60, r[key]]).filter((p) => Number.isFinite(p[1]));
  const slopes = [];
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) if (pts[j][0] > pts[i][0]) slopes.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
  if (!slopes.length) return { abs: 0, rel: 0 };
  slopes.sort((a, b) => a - b);
  const abs = slopes[Math.floor(slopes.length / 2)];
  const level = [...pts.map((p) => p[1])].sort((a, b) => a - b)[Math.floor(pts.length / 2)];
  return { abs, rel: level ? abs / level : 0 };
}

/** The largest rise between consecutive samples, if it is big enough to explain a jump in a chart. */
export function largestStep(rows, key, minRelative = 0.05) {
  let best = null;
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i][key] - rows[i - 1][key];
    if (!best || d > best.mb) best = { minute: rows[i].minute, mb: d, at: i };
  }
  return best && best.mb / (rows[best.at - 1][key] || 1) >= minRelative ? best : null;
}

const LIMIT = 0.01; // 1 % per hour
// Memory readings have noise of a few hundred KB, and a young process is still compiling code and filling bounded caches
// (a heap-snapshot comparison of 30 minutes of real audits found a heap that shrank by 369 KB while the soak's
// retained-memory reading drifted +0.38 MB/h). A trend only counts once it adds up to more than this.
const NOISE_FLOOR_MB = 1;
const MIN_SPAN_MIN = 60; // a trend over less than an hour is indistinguishable from noise

/**
 * Trend of a series, judged either side of a one-off step. A step (a jump of 5 % or more between two
 * samples) is not a trend; what matters is whether memory keeps climbing before or after it.
 * @returns {{ rel: number, abs: number, step: object|null }} the worse of the two sides.
 */
export function trendIgnoringStep(rows, key) {
  const step = largestStep(rows, key);
  if (!step) return { ...theilSenPerHour(rows, key), step: null };
  const long = (x) => x.length >= 12 && x.at(-1).minute - x[0].minute >= MIN_SPAN_MIN;
  const sides = [rows.slice(0, step.at), rows.slice(step.at + 1)].filter(long).map((x) => theilSenPerHour(x, key));
  const worst = sides.sort((p, q) => q.rel - p.rel)[0] || { abs: 0, rel: 0 };
  return { ...worst, step };
}

/**
 * @returns {{ fails: string[], notes: string[] }}
 * Memory is judged two ways. Retained memory (after a forced collection) is the leak signal: a leak is
 * memory the program still holds. Process memory (RSS) is what the operating system sees; it can step
 * because the allocator keeps blocks, which is reported as a note unless it keeps climbing.
 */
export function judgeMemory(rows) {
  const fails = [], notes = [];
  const half = rows.slice(Math.floor(rows.length / 2));
  const check = (key, label) => {
    if (!rows.some((r) => r[key] != null)) return null;
    const t = trendIgnoringStep(half, key);
    const hours = (half.at(-1).minute - half[0].minute) / 60, total = t.abs * hours;
    if (t.rel > LIMIT && total >= NOISE_FLOOR_MB) fails.push(`${label} keeps climbing: ${(t.rel * 100).toFixed(2)}%/h (${t.abs.toFixed(2)} MB/h, ${total.toFixed(1)} MB in total) over the second half`);
    else if (t.rel > LIMIT) notes.push(`${label} drifted ${t.abs.toFixed(2)} MB/h, which adds up to only ${total.toFixed(2)} MB over the second half: below the ${NOISE_FLOOR_MB} MB noise floor, so not judged. A run of ${Math.ceil(NOISE_FLOOR_MB / t.abs)} hours or more would show whether it continues.`);
    return t;
  };
  const rss = check('rss_mb', 'process memory (RSS)');
  check('retained_mb', 'retained memory after garbage collection');
  check('heap_mb', 'JS heap');
  if (rss?.step && !fails.length) {
    notes.push(`process memory stepped up ${rss.step.mb.toFixed(1)} MB at minute ${rss.step.minute}, then stayed level (${rss.abs.toFixed(2)} MB/h worst side). A one-off step, not growth.`);
  }
  return { fails, notes };
}
