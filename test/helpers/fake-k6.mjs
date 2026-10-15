// Stand-in for the k6 binary, loaded with NODE_OPTIONS=--import=<this file> while k6Path is the
// node executable. Every node process with that NODE_OPTIONS loads it, so it only acts when the
// process looks like a k6 invocation:
//   node version                         -> prints a version, like `k6 version`
//   node run ... <path>/k6-script.js     -> pretends to run a load test
// Behaviour: prints progress lines, serves k6's REST API on --address (PATCH /v1/status stops the
// test gracefully and writes the summary, like real k6), writes the summary and exits after
// FAKE_K6_SECONDS. Its PID is written next to the summary file so tests can check it.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(1);
const SUMMARY_FIXTURE = new URL('../fixtures/k6-summary.json', import.meta.url);

if (path.basename(args[0] || '') === 'version') {
  console.log('k6 v1.8.1 (fake)');
  process.exit(0);
}

if (args.some((a) => a.endsWith('k6-script.js'))) {
  // Keep running when the parent dies and the output pipes close: the worst case for orphan cleanup.
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
  process.on('uncaughtException', (e) => { if (e.code !== 'EPIPE') throw e; });
  const sumPath = process.env.PW_SUMMARY;
  const dir = path.dirname(sumPath);
  fs.writeFileSync(path.join(dir, 'fake-k6.pid'), String(process.pid));
  const writeSummary = () => fs.writeFileSync(sumPath, fs.readFileSync(SUMMARY_FIXTURE));
  // Like real k6 against a failing site: one warning per failed request.
  for (let i = 0; i < Number(process.env.FAKE_K6_WARN_LINES || 0); i++) process.stderr.write(`time="2026-01-01T00:00:00Z" level=warning msg="Request Failed" error="Get \"http://127.0.0.1:1/\": dial tcp 127.0.0.1:1: connect: connection refused (attempt ${i})"
`);
  const started = Date.now();
  const tick = setInterval(() => {
    const s = (Date.now() - started) / 1000;
    try { process.stdout.write(`running (0m${s.toFixed(1).padStart(4, '0')}s), 2/2 VUs, ${Math.floor(s)} complete and 0 interrupted iterations
`); } catch { /* parent gone: keep running */ }
  }, 300);
  const end = (code) => { clearInterval(tick); writeSummary(); setTimeout(() => process.exit(code), 50); };

  const addr = args[args.indexOf('--address') + 1];
  if (args.includes('--address') && addr) {
    const [host, port] = addr.split(':');
    http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.method === 'PATCH' && req.url === '/v1/status' && JSON.parse(body || '{}')?.data?.attributes?.stopped === true) {
          fs.writeFileSync(path.join(dir, 'stopped-via-api'), '1');
          res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
          end(105); // real k6 exits with 105 (external abort) after running handleSummary
        } else { res.writeHead(404); res.end(); }
      });
    }).listen(Number(port), host);
  }
  process.on('SIGINT', () => end(105)); // graceful on POSIX, like k6; Windows cannot deliver it
  setTimeout(() => end(0), Number(process.env.FAKE_K6_SECONDS || 60) * 1000);
  // Keep the process alive without running the (missing) main module named "run".
  await new Promise(() => {});
}
