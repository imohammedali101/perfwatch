import '../helpers/tmpdata.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { crawl } from '../../src/tools/crawl.js';
import { startSite } from '../helpers/site.js';

let site, other;
before(async () => {
  other = await startSite({ host: 'localhost' }); // a different hostname for cross-host redirects
  site = await startSite({ other: other.origin });
});
after(async () => { await site.close(); await other.close(); });

const rel = (urls) => urls.map((u) => u.replace(site.origin, ''));
const opts = (o = {}) => ({ depth: 1, maxPages: 50, scope: 'path', ...o });

test('depth 1 from the home page: robots, files, fragments, queries, schemes and other hosts are filtered', async () => {
  const r = await crawl([`${site.origin}/`], opts());
  assert.deepEqual(rel(r.urls), ['/', '/docs/', '/docs/a', '/about', '/private/open']);
  assert.equal(r.skipped.robots, 1); // /private/secret
  assert.equal(r.skipped.notHtml, 2); // .pdf, .json
  assert.equal(r.skipped.outOfScope, 1); // elsewhere.invalid
  assert.equal(r.maxDepthReached, 1);
  assert.equal(r.truncated, false);
});

test('folder scope, in-scope redirect duplicates, and redirects that leave the scope', async () => {
  const r = await crawl([`${site.origin}/docs/`], opts({ depth: 2 }));
  // /docs/away redirects to another host and /docs/to-private to a robots-blocked page: neither may be audited.
  assert.deepEqual(rel(r.urls), ['/docs/', '/docs/a', '/docs/b', '/docs/deep/1', '/docs/deep/2']);
  assert.ok(!r.urls.some((u) => u.includes('/landing') || u.includes('/private/')), r.urls.join(' '));
  assert.equal(r.skipped.outOfScope, 3); // the home page link and both redirects (scope is checked before robots)
  const site2 = await crawl([`${site.origin}/docs/`], opts({ depth: 2, scope: 'site' }));
  assert.ok(!site2.urls.some((u) => u.includes('/private/secret') || u.includes('/landing')), site2.urls.join(' '));
  assert.ok(site2.skipped.robots >= 1); // whole-site scope: the redirect to /private/secret is blocked by robots.txt
});

test('depth 10 is reached exactly, and link loops terminate', async () => {
  const deep = await crawl([`${site.origin}/docs/deep/1`], opts({ depth: 10, scope: 'site' }));
  assert.equal(deep.urls.length, 11);
  assert.equal(deep.maxDepthReached, 10);
  const loop = await crawl([`${site.origin}/loop/0`], opts({ depth: 10, scope: 'site' }));
  assert.deepEqual(rel(loop.urls), ['/loop/0', '/loop/1', '/loop/2']);
});

test('page limit truncates', async () => {
  const r = await crawl([`${site.origin}/`], opts({ depth: 3, maxPages: 3, scope: 'site' }));
  assert.equal(r.urls.length, 3);
  assert.equal(r.truncated, true);
});

test('options: keep query strings, exclude patterns, ignore robots, whole site', async () => {
  assert.ok(rel((await crawl([`${site.origin}/`], opts({ ignoreQuery: false }))).urls).includes('/docs/a?x=1'));
  assert.ok(!rel((await crawl([`${site.origin}/`], opts({ exclude: ['/ABOUT'] }))).urls).includes('/about'));
  assert.ok(rel((await crawl([`${site.origin}/`], opts({ respectRobots: false }))).urls).includes('/private/secret'));
  assert.ok(rel((await crawl([`${site.origin}/docs/a`], opts({ scope: 'site', depth: 2 }))).urls).includes('/'));
});

test('start pages are kept even when they fail; cancellation stops the crawl', async () => {
  const r = await crawl([`${site.origin}/broken`], opts());
  assert.deepEqual(rel(r.urls), ['/broken']);
  assert.equal(r.skipped.failed, 1);
  const c = await crawl([`${site.origin}/`], opts({ depth: 5 }), { isCancelled: () => true });
  assert.equal(c.fetched, 0);
});

test('robots.txt is re-read on every crawl', async () => {
  site.setRobots('User-agent: *\nDisallow: /about\n');
  assert.ok(!rel((await crawl([`${site.origin}/`], opts())).urls).includes('/about'));
  site.setRobots('User-agent: *\nDisallow:\n');
  assert.ok(rel((await crawl([`${site.origin}/`], opts())).urls).includes('/about'));
  site.setRobots('User-agent: *\nDisallow: /private/\nAllow: /private/open\n');
});
