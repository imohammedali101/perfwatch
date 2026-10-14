import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES, NETWORKS } from '../presets.js';
import { DIRS } from '../db.js';
import { killTree, safeRm } from '../util.js';
import { trackChild } from './procs.js';

// PERFWATCH_LH_CHILD swaps in a scripted stand-in (tests) that speaks the same IPC protocol.
const CHILD = process.env.PERFWATCH_LH_CHILD || path.join(path.dirname(fileURLToPath(import.meta.url)), 'lh-child.js');

export function buildConfig(deviceId, networkId, method = 'simulate') {
  const d = DEVICES[deviceId];
  const n = NETWORKS[networkId];
  if (!d) throw new Error(`Unknown device "${deviceId}"`);
  if (!n) throw new Error(`Unknown network "${networkId}"`);
  const none = networkId === 'none';
  return {
    extends: 'lighthouse:default',
    settings: {
      onlyCategories: ['performance'],
      formFactor: d.mobile ? 'mobile' : 'desktop',
      screenEmulation: { mobile: d.mobile, width: d.width, height: d.height, deviceScaleFactor: d.dpr, disabled: false },
      ...(d.ua ? { emulatedUserAgent: d.ua } : {}),
      throttlingMethod: none ? 'provided' : method,
      throttling: {
        rttMs: n.rttMs,
        throughputKbps: n.downKbps,
        requestLatencyMs: n.rttMs * 3.75,
        downloadThroughputKbps: n.downKbps * 0.9,
        uploadThroughputKbps: n.upKbps * 0.9,
        cpuSlowdownMultiplier: none ? 1 : d.cpu,
      },
      disableFullPageScreenshot: true,
    },
  };
}

/**
 * Runs one audit. Resolves to { ok, error, metrics, env }. Never rejects.
 * `control.kill()` is attached so a Stop request can end the run immediately.
 */
export function runLighthouse({ url, deviceId, networkId, method, outPath, chromePath, timeoutSec = 150, control = {} }) {
  return new Promise((resolve) => {
    let config;
    try { config = buildConfig(deviceId, networkId, method); } catch (e) { resolve({ ok: false, error: e.message }); return; }

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const userDataDir = path.join(DIRS.tmp, `perfwatch-chrome-${stamp}`);
    const jobFile = path.join(DIRS.tmp, `job-${stamp}.json`);
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(jobFile, JSON.stringify({ url, config, outPath, chromePath, userDataDir }));

    let chromePid = null, result = null, finished = false;
    const child = fork(CHILD, [jobFile], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--disable-warning=ExperimentalWarning'] });
    let stderr = '';
    child.stderr.on('data', (b) => { stderr = (stderr + b.toString()).slice(-2000); });
    child.on('message', (m) => {
      if (m?.type === 'chrome') { chromePid = m.pid; trackChild(chromePid, true); }
      if (m?.type === 'done') result = m;
    });

    const finish = (fallbackError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      killTree(child.pid);
      if (chromePid) { killTree(chromePid); trackChild(chromePid, false); }
      setTimeout(() => { safeRm(userDataDir); safeRm(jobFile); }, 1500);
      if (result) resolve({ ok: !!result.ok, error: result.error || null, metrics: result.metrics, env: result.env });
      else resolve({ ok: false, error: fallbackError || stderr.trim().split('\n').pop() || 'Lighthouse exited without a result' });
    };

    const timer = setTimeout(() => finish(`Timed out after ${timeoutSec}s`), timeoutSec * 1000);
    control.kill = () => finish('Stopped by user');
    child.on('exit', () => setTimeout(() => finish(), 150));
    child.on('error', (e) => finish(e.message));
  });
}
