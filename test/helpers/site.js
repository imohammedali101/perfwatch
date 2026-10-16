// Local fixture website for crawler, pre-flight and real-Lighthouse tests.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

const page = (title, links = [], extra = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body><h1>${title}</h1>${links.map((l) => `<a href="${l}">${l}</a>`).join(' ')}${extra}</body></html>`;

/** Starts the site on a free port. `other`: another origin for cross-host redirects. `tls`: { key, cert } serves HTTPS. */
export function startSite({ robots = 'User-agent: *\nDisallow: /private/\nAllow: /private/open\n', other = null, host = '127.0.0.1', tls = null, port = 0 } = {}) {
  const hits = [];
  const state = { robots };
  const seen = new Map(); // per path, for the fake CDN cache
  const handler = (req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push(u.pathname + u.search);
    const delay = Number(u.searchParams.get('delay') || 0);
    const html = (body, status = 200) => setTimeout(() => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); }, delay);
    const go = (loc, status = 302) => { res.writeHead(status, { location: loc }); res.end(); };
    switch (u.pathname) {
      case '/robots.txt': res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(state.robots);
      case '/': return html(page('Home', ['/docs/', '/docs/a', '/about', '/private/secret', '/private/open', '/file.pdf', '/data.json', '/docs/a?x=1', '/docs/a#frag', 'mailto:x@y.z', 'javascript:void(0)', 'https://elsewhere.invalid/']));
      case '/docs/': return html(page('Docs', ['/docs/a', '/docs/b', '/docs/deep/1', '/']));
      case '/docs/a': return html(page('A', ['/docs/b', '/docs/']));
      case '/docs/b': return html(page('B', ['/docs/a', '/docs/moved', '/docs/away', '/docs/to-private']));
      case '/docs/moved': return go('/docs/a');
      case '/docs/away': return go(other ? `${other}/landing` : 'https://elsewhere.invalid/');
      case '/docs/to-private': return go('/private/secret');
      case '/about': return html(page('About', ['/']));
      case '/private/secret': return html(page('Secret'));
      case '/private/open': return html(page('Open'));
      case '/landing': return html(page('Landing on another host'));
      case '/cdn': { // like a CDN: MISS first, HIT after; cache-busted requests go to the slower origin
        const busted = [...u.searchParams.keys()].some((k) => k.startsWith('_pw'));
        const n = busted ? 0 : (seen.get(u.pathname) || 0);
        if (!busted) seen.set(u.pathname, n + 1);
        return setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html', 'x-cache': n ? 'HIT' : 'MISS', age: n ? '30' : '0', 'cache-control': 'public, max-age=60' }); res.end(page('CDN')); }, busted ? 150 : 0);
      }
      case '/gz': { // large HTML, compressed when the client allows it
        const body = page('Big', [], 'x'.repeat(20000));
        if (/gzip/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); return res.end(zlib.gzipSync(body)); }
        res.writeHead(200, { 'content-type': 'text/html' }); return res.end(body);
      }
      case '/plain-big': res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page('Big', [], 'x'.repeat(20000)));
      case '/r1': return go('/r2', 301);
      case '/r2': return go('/r3', 302);
      case '/r3': return go('/docs/a', 307);
      case '/data.json': res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}');
      case '/plain': res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('hi');
      case '/broken': return html('nope', 500);
      case '/challenge': return html('<html><title>Attention Required! | Cloudflare</title>cf-challenge</html>', 200);
      case '/xss': return html(page('<script>alert(1)</script>'));
      case '/heavy': // main-thread busy loop after first paint (TBT only counts blocking time after FCP)
        return html(page('Heavy', [], `<script>addEventListener('load', () => setTimeout(() => { const t = performance.now(); while (performance.now() - t < ${Number(u.searchParams.get('busy') || 0)}) {} }, 50));</script>`));
      default: {
        const m = u.pathname.match(/^\/docs\/deep\/(\d+)$/);
        if (m) { const i = Number(m[1]); return html(page(`Deep ${i}`, i < 15 ? [`/docs/deep/${i + 1}`] : [])); }
        const loop = u.pathname.match(/^\/loop\/(\d+)$/);
        if (loop) return html(page('Loop', [`/loop/${(Number(loop[1]) + 1) % 3}`]));
        return html(page('Not found'), 404);
      }
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  return new Promise((resolve) => server.listen(port, host, () => {
    const origin = `${tls ? 'https' : 'http'}://${host}:${server.address().port}`;
    resolve({ origin, port: server.address().port, hits, setRobots: (t) => { state.robots = t; }, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
  }));
}
