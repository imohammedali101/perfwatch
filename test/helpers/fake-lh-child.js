// Stand-in for src/tools/lh-child.js. Speaks the same IPC protocol, so the real parent code
// (timeouts, Stop, killTree, PID tracking, temp cleanup) runs unchanged.
// Behaviour comes from the audited URL's query string:
//   fake=ok (default) | fail | crash | hang | flaky (fails while the marker file is absent, then succeeds)
//   lcp, tbt, cls, score, fcp, si, ttfb, bench : metric values for ok runs
//   slow=<ms>                                  : delay before answering
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const send = (msg) => { try { process.send?.(msg); } catch { /* parent gone */ } };
const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const q = new URL(job.url).searchParams;
const mode = q.get('fake') || 'ok';
const n = (k, d) => (q.has(k) ? Number(q.get(k)) : d);

// A real long-lived process standing in for Chrome; its command line carries the profile folder,
// exactly like real Chrome, so orphan detection can be tested.
const chrome = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', job.userDataDir], { stdio: 'ignore', detached: false, windowsHide: true });
send({ type: 'chrome', pid: chrome.pid });
fs.appendFileSync(path.join(path.dirname(job.userDataDir), 'fake-chrome-pids.txt'), `${chrome.pid}\n`);
process.on('disconnect', () => { try { chrome.kill('SIGKILL'); } catch { /* gone */ } process.exit(1); });

const finish = (code) => { try { chrome.kill('SIGKILL'); } catch { /* gone */ } setTimeout(() => process.exit(code), 50); };

setTimeout(() => {
  if (mode === 'hang') return; // never answers; the parent must time out or be stopped
  if (mode === 'crash') { try { chrome.kill('SIGKILL'); } catch { /* gone */ } process.exit(3); }
  let fail = mode === 'fail';
  if (mode === 'flaky') {
    const marker = path.join(path.dirname(job.userDataDir), `flaky-${q.get('id') || 'x'}`);
    if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); fail = true; }
  }
  if (fail) { send({ type: 'done', ok: false, error: 'Scripted failure' }); return finish(1); }
  const metrics = { score: n('score', 90), fcp: n('fcp', 1200), lcp: n('lcp', 2000), tbt: n('tbt', 100), cls: n('cls', 0.05), si: n('si', 2500), tti: 3000, ttfb: n('ttfb', 200), bytes: 900, requests: 30 };
  const env = { lighthouseVersion: q.get('lhv') || '13.5.0', benchmarkIndex: n('bench', 2000), chromeVersion: q.get('chrome') || '141.0.0.0', throttlingMethod: 'simulate', throttling: job.config?.settings?.throttling ?? null, screen: job.config?.settings?.screenEmulation ?? null };
  fs.writeFileSync(job.outPath, zlib.gzipSync(JSON.stringify({ schemaVersion: 1, metrics, env, issues: [] })));
  send({ type: 'done', ok: true, error: null, metrics, env });
  finish(0);
}, n('slow', 20));
