import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { probeUrl, probeFlags, cacheState, certDaysLeft } from '../../src/tools/probe.js';
import http from 'node:http';
import { startSite } from '../helpers/site.js';

const fx = (f) => fs.readFileSync(new URL(`../fixtures/tls/${f}`, import.meta.url));
let site, secure;
before(async () => { site = await startSite(); secure = await startSite({ tls: { key: fx('key.pem'), cert: fx('cert.pem') } }); });
after(async () => { await site.close(); await secure.close(); });

test('cache headers of common CDNs are read correctly', () => {
  assert.equal(cacheState({ 'CF-Cache-Status': 'HIT' }), 'hit');
  assert.equal(cacheState({ 'x-cache': 'Hit from cloudfront' }), 'hit');
  assert.equal(cacheState({ 'x-cache': 'MISS, MISS' }), 'miss');
  assert.equal(cacheState({ 'cf-cache-status': 'DYNAMIC' }), 'bypass');
  assert.equal(cacheState({ 'x-vercel-cache': 'STALE' }), 'hit');
  assert.equal(cacheState({ age: '120' }), 'hit');
  assert.equal(cacheState({ server: 'nginx' }), 'unknown');
  assert.equal(certDaysLeft('2026-01-11T00:00:00Z', Date.parse('2026-01-01T00:00:00Z')), 10);
});

test('redirect chain, timings and the CDN cache are measured', async () => {
  const p = await probeUrl(`${site.origin}/r1`);
  assert.equal(p.ok, true);
  assert.equal(p.redirects.length, 3);
  assert.deepEqual(p.redirects.map((r) => r.status), [301, 302, 307]);
  assert.match(p.finalUrl, /\/docs\/a$/);
  assert.ok(p.ttfbMs > 0 && p.tcpMs >= 0);
  assert.equal(p.httpVersion, 'HTTP/1.1 (no TLS)');
  assert.match(probeFlags(p).map((f) => f.text).join(), /3 redirects/);

  const c = await probeUrl(`${site.origin}/cdn`);
  assert.deepEqual([c.cache.first, c.cache.repeat], ['miss', 'hit']);
  assert.ok(c.originTtfbMs >= 140, `origin ${c.originTtfbMs} ms`); // the cache-busted request reached the "origin"
  assert.ok(c.originTtfbMs > c.edgeTtfbMs);
});

test('compression is detected, and its absence is flagged', async () => {
  assert.equal((await probeUrl(`${site.origin}/gz`)).compression, 'gzip');
  const plain = await probeUrl(`${site.origin}/plain-big`);
  assert.equal(plain.compression, null);
  assert.match(probeFlags(plain).map((f) => f.text).join(), /without compression/);
});

test('HTTPS: TLS version, certificate expiry and trust problems are reported', async () => {
  const p = await probeUrl(`${secure.origin}/docs/a`);
  assert.equal(p.ok, true);
  assert.match(p.security.tlsVersion, /^TLSv1\.[23]$/);
  assert.equal(p.security.trusted, false); // self-signed
  assert.equal(p.security.certIssuer, 'PerfWatch Test');
  assert.ok(p.certDaysLeft > 3000);
  assert.equal(p.httpVersion, 'HTTP/1.1'); // Node's https server does not offer h2
  assert.ok(p.tlsMs > 0);
  const flags = probeFlags(p);
  assert.ok(flags.some((f) => f.level === 'bad' && /not trusted/.test(f.text)));
  assert.match(probeFlags({ ...p, security: { ...p.security, trusted: true }, certDaysLeft: 5 }).map((f) => f.text).join(), /expires in 5 days/);
});

test('unreachable pages are reported, not thrown', async () => {
  const p = await probeUrl('http://127.0.0.1:1/', { timeoutMs: 3000 });
  assert.equal(p.ok, false);
  assert.match(p.error, /ECONNREFUSED/);
  assert.equal(probeFlags(p)[0].level, 'bad');
});

// A server that answers and then sends one byte every 100 ms for ever. The probe used an idle timeout only, which every
// byte resets, so such a page held the whole batch (and the one-batch-at-a-time queue) until something killed it.
test('a response that drips for ever is cut off by the request deadline, not held open', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); const iv = setInterval(() => res.write('x'), 100); res.on('close', () => clearInterval(iv)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const outcome = await Promise.race([
      probeUrl(`http://127.0.0.1:${server.address().port}/`, { requestMs: 700, budgetMs: 2000 }),
      new Promise((r) => setTimeout(() => r('HUNG'), 5000)),
    ]);
    assert.notEqual(outcome, 'HUNG', 'the probe was still waiting after 5 s');
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /Timed out|budget/);
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  } finally { server.closeAllConnections(); server.close(); }
});

test('the whole probe shares one budget: a page that answers slowly each time stops when the budget is spent', async () => {
  const server = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('ok'); }, 700); }); // 700 ms per request, 3 requests would take 2.1 s
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const p = await probeUrl(`http://127.0.0.1:${server.address().port}/`, { requestMs: 5000, budgetMs: 1200 });
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms against a 1.2 s budget`);
    assert.equal(p.ok, true, 'the page itself loaded, so the probe reports it');
    assert.equal(p.originTtfbMs, null, 'the origin check did not fit in the budget and is left out, not faked');
  } finally { server.closeAllConnections(); server.close(); }
});
