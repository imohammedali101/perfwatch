// Runs exactly one Lighthouse audit in its own process, so a hang or crash
// can be killed cleanly without affecting the main app.
import fs from 'node:fs';
import zlib from 'node:zlib';
import lighthouse from 'lighthouse';
import * as chromeLauncher from 'chrome-launcher';
import { extractMetrics, extractEnv, extractIssues, extractProfile, runFailed } from './lhr.js';

const send = (msg) => { try { process.send?.(msg); } catch { /* parent gone */ } };

async function main() {
  const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const flags = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-dev-shm-usage', '--mute-audio'];
  if (typeof process.getuid === 'function' && process.getuid() === 0) flags.push('--no-sandbox');

  if (process.channel === undefined && process.send === undefined) throw new Error('Must be started by PerfWatch');
  const chrome = await chromeLauncher.launch({
    chromePath: job.chromePath || undefined,
    userDataDir: job.userDataDir,
    chromeFlags: flags,
    logLevel: 'silent',
  });
  send({ type: 'chrome', pid: chrome.pid });
  // If PerfWatch dies (crash, kill -9), close Chrome and exit instead of running on as an orphan.
  const orphaned = () => { try { process.kill(chrome.pid, 'SIGKILL'); } catch { /* gone */ } process.exit(1); };
  process.on('disconnect', orphaned);
  if (!process.connected) orphaned();

  try {
    const result = await lighthouse(job.url, { port: chrome.port, output: 'json', logLevel: 'error' }, job.config);
    const lhr = result?.lhr;
    const error = runFailed(lhr);
    const artifact = {
      schemaVersion: 1,
      requestedUrl: lhr?.requestedUrl,
      metrics: extractMetrics(lhr),
      env: extractEnv(lhr),
      issues: extractIssues(lhr),
      profile: extractProfile(lhr),
      timingMs: lhr?.timing?.total ?? null,
    };
    fs.writeFileSync(job.outPath, zlib.gzipSync(JSON.stringify(artifact)));
    send({ type: 'done', ok: !error, error, metrics: artifact.metrics, env: artifact.env });
  } finally {
    try { await chrome.kill(); } catch { /* parent will force-kill */ }
  }
}

main().then(
  () => setTimeout(() => process.exit(0), 50),
  (e) => { send({ type: 'done', ok: false, error: String(e?.message || e).slice(0, 500) }); setTimeout(() => process.exit(1), 50); },
);
