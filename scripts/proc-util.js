// Counting the programs PerfWatch starts, for the long-running scripts. A process counts only if it has
// the right program name AND carries something only PerfWatch puts on its command line, so neither a
// user's own Chrome or k6 nor a shell whose command line merely mentions the pattern is counted.
import { execFileSync } from 'node:child_process';

function count(winName, winFilter, posixName, posixPattern) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "Name='${winName}'" | Where-Object { $_.CommandLine -like '${winFilter}' } | Measure-Object).Count`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
      return Number(out.trim()) || 0;
    }
    // Match the program name in the first word of the command line; the [x] trick keeps this shell itself out.
    return Number(execFileSync('sh', ['-c', `ps -eo comm=,args= | grep -E '^${posixName}[ ]' | grep -c '${posixPattern}' || true`], { encoding: 'utf8' }).trim()) || 0;
  } catch { return null; }
}

/** PerfWatch's Chrome processes (they carry a perfwatch-chrome-* profile folder). */
export const chromeProcs = () => count('chrome.exe', '*perfwatch-chrome-*', '(chrome|chromium)', '[p]erfwatch-chrome-');
/** PerfWatch's k6 load tests (they run PerfWatch's own k6-script.js). */
export const k6Procs = () => count('k6.exe', '*k6-script.js*', 'k6', '[k]6-script.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls until `fn()` is truthy; returns the seconds it took (0 is a valid answer), or null on timeout. */
export async function waitFor(fn, timeoutMs, stepMs = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (await fn()) return (Date.now() - t0) / 1000; await sleep(stepMs); }
  return null;
}
