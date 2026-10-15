import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { probeUrl, probeFlags, cacheState, certDaysLeft } from '../../src/tools/probe.js';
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
