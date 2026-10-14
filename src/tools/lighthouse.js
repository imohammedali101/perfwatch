import { fork, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES, NETWORKS } from '../presets.js';
import { DIRS } from '../db.js';
import { killTree, isAlive, safeRm, safeRmSync } from '../util.js';

// PERFWATCH_LH_CHILD swaps in a scripted stand-in (tests) that speaks the same IPC protocol.
const CHILD = process.env.PERFWATCH_LH_CHILD || path.join(path.dirname(fileURLToPath(import.meta.url)), 'lh-child.js');
const PID_FILE = path.join(DIRS.tmp, 'chrome-pids.json');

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

function trackPid(pid, add) {
  let pids = [];
  try { pids = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { /* none */ }
  pids = add ? [...new Set([...pids, pid])] : pids.filter((p) => p !== pid);
  try { fs.writeFileSync(PID_FILE, JSON.stringify(pids)); } catch { /* best effort */ }
}

// Kill Chrome processes left behind by a crash. Only kills processes that were
// started with our own profile folder, so a reused PID is never touched.
export function cleanupOrphanChrome(logFn = () => {}) {
  let pids = [];
  try { pids = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { return; }
  const alive = pids.filter((p) => Number.isInteger(p) && p > 0 && isAlive(p));
  const cmds = commandLines(alive);
  for (const pid of alive) {
    if (cmds.get(pid)?.includes('perfwatch-chrome-')) { killTree(pid); logFn(`Killed leftover Chrome process ${pid}`); }
  }
  try { fs.writeFileSync(PID_FILE, '[]'); } catch { /* ignore */ }
  for (const name of fs.readdirSync(DIRS.tmp)) {
    if (name.startsWith('perfwatch-chrome-')) safeRmSync(path.join(DIRS.tmp, name));
  }
}

/** Command line of each PID (missing if the process is gone or cannot be read). */
function commandLines(pids) {
  const out = new Map();
  if (!pids.length) return out;
  try {
    if (process.platform === 'win32') {
      const filter = pids.map((p) => `ProcessId=${p}`).join(' OR ');
      const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
      for (const line of text.split(/\r?\n/)) { const i = line.indexOf('\t'); if (i > 0) out.set(Number(line.slice(0, i)), line.slice(i + 1)); }
    } else {
      for (const pid of pids) { try { out.set(pid, execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })); } catch { /* gone */ } }
    }
  } catch { /* cannot inspect processes: kill nothing */ }
  return out;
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
      if (m?.type === 'chrome') { chromePid = m.pid; trackPid(chromePid, true); }
      if (m?.type === 'done') result = m;
    });

    const finish = (fallbackError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      killTree(child.pid);
      if (chromePid) { killTree(chromePid); trackPid(chromePid, false); }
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
