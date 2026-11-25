// Network path probe: what happens before the page's own code runs, measured from this computer.
// DNS, TCP, TLS (version, certificate expiry and trust), HTTP version, redirects, compression,
// CDN cache state, and the origin's own response time (via a cache-busting request).
// Built-ins only; at most 3 small requests and 1 TLS handshake per page.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const UA = 'Mozilla/5.0 (compatible; PerfWatch-probe/1.0)';
const MAX_REDIRECTS = 5;
const ms = (a, b) => (a != null && b != null ? Math.round((b - a) * 10) / 10 : null);

/**
 * One request with a timing breakdown. Never throws; returns { error } on failure.
 * Two limits: `timeoutMs` is the idle limit (a dead socket is noticed quickly), `totalMs` is an absolute deadline for the
 * whole request including the body. The idle limit alone is reset by every byte, so a server dripping bytes held it for ever.
 */
function timedRequest(url, timeoutMs, totalMs = timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve({ error: 'Invalid URL' }); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const t = { start: performance.now() };
    let done = false, hard;
    const finish = (r) => { if (!done) { done = true; clearTimeout(hard); resolve(r); } };
    const req = mod.request(u, {
      method: 'GET', agent: false, rejectUnauthorized: false, // certificate problems are reported, not fatal
      headers: { 'user-agent': UA, accept: 'text/html,*/*', 'accept-encoding': 'br, gzip, deflate' },
    }, (res) => {
      t.firstByte = performance.now();
      const sock = res.socket;
      const cert = sock.getPeerCertificate?.();
      const security = u.protocol === 'https:' ? {
        tlsVersion: sock.getProtocol?.() ?? null,
        trusted: sock.authorized === true,
        trustError: sock.authorized ? null : String(sock.authorizationError || 'unknown'),
        certValidTo: cert?.valid_to ? new Date(cert.valid_to).toISOString() : null,
        certIssuer: cert?.issuer?.O || cert?.issuer?.CN || null,
      } : null;
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; if (bytes > 5 * 1048576) res.destroy(); }); // body is discarded
      res.on('close', () => finish({
        status: res.statusCode, location: res.headers.location ?? null, headers: res.headers, security,
        dnsMs: ms(t.start, t.lookup), tcpMs: ms(t.lookup ?? t.start, t.connect), tlsMs: ms(t.connect, t.secure),
        ttfbMs: ms(t.start, t.firstByte), totalMs: ms(t.start, performance.now()), bytes,
      }));
    });
    req.on('socket', (s) => {
      s.once('lookup', () => { t.lookup = performance.now(); });
      s.once('connect', () => { t.connect = performance.now(); });
      s.once('secureConnect', () => { t.secure = performance.now(); });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`)));
    hard = setTimeout(() => req.destroy(new Error(`Timed out after ${Math.round(totalMs / 1000)}s`)), totalMs);
    req.on('error', (e) => finish({ error: e.code ? `${e.code}: ${e.message}` : e.message }));
    req.end();
  });
}

/** Which protocol the server offers (h2 or http/1.1), via a bare TLS handshake. */
function alpn(url, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(url);
    if (u.protocol !== 'https:') { resolve(null); return; }
    const s = tls.connect({ host: u.hostname, port: Number(u.port) || 443, servername: u.hostname, ALPNProtocols: ['h2', 'http/1.1'], rejectUnauthorized: false });
    const hard = setTimeout(() => done(null), timeoutMs); // absolute: a handshake that drips must not hold the probe either
    const done = (v) => { clearTimeout(hard); s.destroy(); resolve(v); };
    s.once('secureConnect', () => done(s.alpnProtocol || 'http/1.1'));
    s.once('error', () => done(null));
  });
}

/** Reads CDN cache headers into 'hit' | 'miss' | 'bypass' | 'unknown'. */
export function cacheState(headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).toLowerCase()]));
  const v = ['cf-cache-status', 'x-cache', 'x-cache-status', 'x-vercel-cache', 'x-nf-cache-status', 'cdn-cache', 'x-proxy-cache', 'x-served-by-cache'].map((k) => h[k]).find(Boolean) || '';
  if (/\bhit\b|stale|revalidated|updating/.test(v)) return 'hit';
  if (/\bmiss\b|expired/.test(v)) return 'miss';
  if (/dynamic|bypass|pass|no-cache/.test(v)) return 'bypass';
  if (Number(h.age) > 0) return 'hit';
  return 'unknown';
}

export const certDaysLeft = (validTo, now = Date.now()) => (validTo ? Math.floor((Date.parse(validTo) - now) / 86400e3) : null);

/** Adds a random query parameter, so a CDN must ask the origin. */
function cacheBusted(url) {
  const u = new URL(url);
  u.searchParams.set('_pwprobe', Math.random().toString(36).slice(2, 10));
  return u.href;
}

/**
 * @param timeoutMs idle limit per request; requestMs absolute limit per request; budgetMs absolute limit for the whole
 * probe (redirects, repeat view, origin check and TLS check share it). Without a total limit one page could hold a batch.
 */
export async function probeUrl(url, { timeoutMs = 15000, requestMs = 20000, budgetMs = 60000 } = {}) {
  const hops = [];
  const end = performance.now() + budgetMs, left = () => Math.max(0, end - performance.now());
  const request = (u) => (left() < 300 ? Promise.resolve({ error: `Probe budget of ${Math.round(budgetMs / 1000)}s used up` }) : timedRequest(u, timeoutMs, Math.min(requestMs, left())));
  let cur = url, last = null;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const r = await request(cur);
    if (r.error) return { url, ok: false, error: r.error, redirects: hops };
    last = r;
    if (r.status >= 300 && r.status < 400 && r.location) {
      hops.push({ url: cur, status: r.status, ms: r.totalMs });
      cur = new URL(r.location, cur).href;
      continue;
    }
    break;
  }
  if (last.status >= 300 && last.status < 400) return { url, ok: false, error: `More than ${MAX_REDIRECTS} redirects`, redirects: hops };
  const repeat = await request(cur); // second view of the same page: the CDN should now hit
  const origin = await request(cacheBusted(cur));
  const proto = left() < 300 ? null : await alpn(cur, Math.min(timeoutMs, left()));
  const h = last.headers;
  return {
    url, finalUrl: cur, ok: last.status < 400, status: last.status, error: last.status >= 400 ? `HTTP ${last.status}` : null,
    dnsMs: last.dnsMs, tcpMs: last.tcpMs, tlsMs: last.tlsMs, ttfbMs: last.ttfbMs, totalMs: last.totalMs, // connection to the page itself; redirects are timed separately
    redirects: hops, redirectMs: hops.reduce((a, x) => a + (x.ms || 0), 0),
    httpVersion: proto === 'h2' ? 'HTTP/2' : proto ? 'HTTP/1.1' : (new URL(cur).protocol === 'https:' ? null : 'HTTP/1.1 (no TLS)'),
    http3Advertised: /h3/.test(String(h['alt-svc'] || '')),
    security: last.security,
    certDaysLeft: certDaysLeft(last.security?.certValidTo),
    compression: h['content-encoding'] || null,
    bytes: last.bytes,
    cache: { first: cacheState(h), repeat: repeat.error ? null : cacheState(repeat.headers), age: h.age ? Number(h.age) : null, control: h['cache-control'] || null },
    edgeTtfbMs: repeat.error ? null : repeat.ttfbMs,
    originTtfbMs: origin.error ? null : origin.ttfbMs,
    server: h.server || h['x-powered-by'] || null,
  };
}

/** Plain-language findings for the report. */
export function probeFlags(p) {
  if (!p) return [];
  if (!p.ok) return [{ level: 'bad', text: `Could not load the page: ${p.error}` }];
  const f = [];
  if (p.security && !p.security.trusted) f.push({ level: 'bad', text: `TLS certificate is not trusted (${p.security.trustError})` });
  if (p.certDaysLeft != null && p.certDaysLeft < 7) f.push({ level: 'bad', text: `TLS certificate expires in ${p.certDaysLeft} days` });
  else if (p.certDaysLeft != null && p.certDaysLeft < 21) f.push({ level: 'warn', text: `TLS certificate expires in ${p.certDaysLeft} days` });
  if (p.redirects.length > 2) f.push({ level: 'warn', text: `${p.redirects.length} redirects before the page (${Math.round(p.redirectMs)} ms)` });
  else if (p.redirects.length) f.push({ level: 'info', text: `${p.redirects.length} redirect${p.redirects.length === 1 ? '' : 's'} before the page (${Math.round(p.redirectMs)} ms)` });
  if (!p.compression && p.bytes > 1400) f.push({ level: 'warn', text: 'HTML is sent without compression (no gzip or brotli)' });
  if (p.dnsMs != null && p.dnsMs > 200) f.push({ level: 'warn', text: `DNS lookup took ${Math.round(p.dnsMs)} ms` });
  if (p.cache.repeat === 'miss') f.push({ level: 'warn', text: 'The CDN missed its cache even on a repeat request' });
  if (p.httpVersion === 'HTTP/1.1') f.push({ level: 'info', text: 'Server does not offer HTTP/2' });
  return f;
}
