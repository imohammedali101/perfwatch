// Breadth-first page discovery. Depth 1 = the start pages plus the pages they link to;
// depth 2 = one more level of links, and so on. Stops at the page limit.
import { fetchWithTimeout, sleep } from '../util.js';

const UA = 'Mozilla/5.0 (compatible; PerfWatch-crawler/1.0)';
const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|zip|gz|tgz|rar|7z|tar|mp4|m4v|mp3|wav|ogg|webm|avi|mov|docx?|xlsx?|pptx?|odt|csv|css|js|mjs|json|xml|rss|atom|txt|woff2?|ttf|otf|eot|exe|msi|dmg|apk|iso)$/i;
const LINK = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/').trim();

function normalize(raw, base, ignoreQuery) {
  let u;
  try { u = new URL(raw, base); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  if (ignoreQuery) u.search = '';
  u.hostname = u.hostname.toLowerCase();
  return u;
}

const folderOf = (u) => u.pathname.endsWith('/') ? u.pathname : u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);

// ---------- robots.txt (User-agent: * rules, longest match wins) ----------
// The cache lives for one crawl, so rule changes are picked up by the next batch.
async function robotsFor(origin, robotsCache) {
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  let rules = [];
  try {
    const res = await fetchWithTimeout(`${origin}/robots.txt`, { headers: { 'user-agent': UA } }, 10000);
    if (res.ok) {
      let applies = false, sawRule = false;
      for (const line of (await res.text()).split(/\r?\n/)) {
        const [k, ...rest] = line.replace(/#.*/, '').split(':');
        const key = k.trim().toLowerCase(), val = rest.join(':').trim();
        if (key === 'user-agent') { if (sawRule) { applies = false; sawRule = false; } if (val === '*') applies = true; }
        else if ((key === 'disallow' || key === 'allow') && applies) { sawRule = true; if (val) rules.push({ allow: key === 'allow', path: val }); }
      }
    }
  } catch { rules = []; }
  robotsCache.set(origin, rules);
  return rules;
}
function robotsAllows(rules, u) {
  const p = u.pathname + u.search;
  let best = null;
  for (const r of rules) {
    const pattern = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (pattern.test(p) && (!best || r.path.length > best.path.length)) best = r;
  }
  return !best || best.allow;
}

/**
 * @returns {Promise<{ urls: string[], discovered: number, fetched: number, truncated: boolean, maxDepthReached: number, skipped: object }>}
 * Start pages are always kept, even if they fail to load, so the batch reports the failure.
 */
export async function crawl(starts, opts, { log = () => {}, isCancelled = () => false } = {}) {
  const depth = Math.max(0, Math.min(10, opts.depth ?? 2));
  const maxPages = Math.max(1, opts.maxPages ?? 20);
  const exclude = (opts.exclude || []).map((x) => x.toLowerCase()).filter(Boolean);
  const maxFetches = maxPages * 4 + 20;
  const out = [], seen = new Set(), queue = [];
  const skipped = { outOfScope: 0, robots: 0, excluded: 0, notHtml: 0, failed: 0 };
  const scopes = [];

  for (const s of starts) {
    const u = normalize(s, undefined, false);
    if (!u) continue;
    scopes.push({ host: u.hostname, folder: folderOf(u) });
    if (!seen.has(u.href)) { seen.add(u.href); queue.push({ url: u.href, d: 0, start: true }); }
  }
  const inScope = (u) => scopes.some((sc) => u.hostname === sc.host && (opts.scope === 'site' || u.pathname.startsWith(sc.folder)));
  const robotsCache = new Map();
  /** Why a discovered URL may not be tested (a skipped-counter key), or null if it may. */
  const reject = async (u) => {
    if (SKIP_EXT.test(u.pathname)) return 'notHtml';
    if (!inScope(u)) return 'outOfScope';
    if (exclude.some((x) => u.href.toLowerCase().includes(x))) return 'excluded';
    if (opts.respectRobots !== false && !robotsAllows(await robotsFor(u.origin, robotsCache), u)) return 'robots';
    return null;
  };

  let fetched = 0, maxDepthReached = 0, truncated = false;
  while (queue.length) {
    if (isCancelled()) break;
    if (out.length >= maxPages) { truncated = true; break; }
    if (fetched >= maxFetches) { truncated = true; break; }
    const { url, d, start } = queue.shift();
    let html = null, finalUrl = url;
    try {
      fetched++;
      const res = await fetchWithTimeout(url, { redirect: 'follow', headers: { 'user-agent': UA, accept: 'text/html' } }, 15000);
      const type = res.headers.get('content-type') || '';
      finalUrl = normalize(res.url || url, undefined, opts.ignoreQuery !== false)?.href || url;
      if (!res.ok) { skipped.failed++; if (start) out.push(url); continue; }
      if (!type.includes('html')) { skipped.notHtml++; await res.body?.cancel?.(); if (start) out.push(url); continue; }
      html = (await res.text()).slice(0, 3_000_000);
    } catch (e) {
      skipped.failed++;
      if (start) out.push(url);
      log(`Could not fetch ${url}: ${e.message}`);
      continue;
    }
    if (!start && finalUrl !== url) {
      // A redirect can land on a page we already have, or somewhere we must not test (another host, robots).
      if (seen.has(finalUrl) && out.includes(finalUrl)) continue;
      const why = await reject(new URL(finalUrl));
      if (why) { skipped[why]++; continue; }
    }
    seen.add(finalUrl);
    if (!out.includes(start ? url : finalUrl)) out.push(start ? url : finalUrl);
    maxDepthReached = Math.max(maxDepthReached, d);
    if (d >= depth) continue;

    let m;
    LINK.lastIndex = 0;
    while ((m = LINK.exec(html))) {
      const raw = decode(m[1] ?? m[2] ?? m[3] ?? '');
      if (!raw || raw.startsWith('#') || /^(mailto|tel|javascript|data):/i.test(raw)) continue;
      const u = normalize(raw, finalUrl, opts.ignoreQuery !== false);
      if (!u || seen.has(u.href)) continue;
      seen.add(u.href);
      const why = await reject(u);
      if (why) { skipped[why]++; continue; }
      queue.push({ url: u.href, d: d + 1 });
    }
    await sleep(150); // be gentle with the server
  }
  if (queue.length && out.length >= maxPages) truncated = true;
  return { urls: out.slice(0, Math.max(maxPages, starts.length)), discovered: seen.size, fetched, truncated, maxDepthReached, skipped };
}
