// Tracks the external programs PerfWatch starts (Chrome, k6), so that after a crash or a
// hard kill they can be found and stopped on the next start instead of running on unsupervised.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DIRS } from '../db.js';
import { killTree, isAlive, safeRmSync } from '../util.js';

const PID_FILE = path.join(DIRS.tmp, 'chrome-pids.json'); // name kept so files from older versions are still read

// A tracked PID is only killed if its command line carries one of these PerfWatch-only markers,
// so a PID reused by an unrelated program is never touched.
const MARKERS = [
  ['perfwatch-chrome-', 'Chrome'], // Chrome's profile folder
  ['k6-script.js', 'k6 load test'], // PerfWatch's k6 script path
];

export function trackChild(pid, add) {
  if (!pid) return;
  let pids = [];
  try { pids = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { /* none */ }
  pids = add ? [...new Set([...pids, pid])] : pids.filter((p) => p !== pid);
  try { fs.writeFileSync(PID_FILE, JSON.stringify(pids)); } catch { /* best effort */ }
}

/** Command line of each PID (missing if the process is gone or cannot be read). */
export function commandLines(pids) {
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

/** Kills Chrome and k6 processes left behind by a crash, and removes what the killed runs left in tmp. */
export function cleanupOrphans(logFn = () => {}) {
  let pids = [];
  try { pids = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { pids = []; }
  const alive = pids.filter((p) => Number.isInteger(p) && p > 0 && isAlive(p));
  const cmds = commandLines(alive);
  for (const pid of alive) {
    const hit = MARKERS.find(([m]) => cmds.get(pid)?.includes(m));
    if (hit) { killTree(pid, { wait: true }); logFn(`Killed leftover ${hit[1]} process ${pid}`); }
  }
  try { fs.writeFileSync(PID_FILE, '[]'); } catch { /* ignore */ }
  for (const name of fs.readdirSync(DIRS.tmp)) {
    // Chrome profiles, their job files and load-test work folders. Safe at start-up: nothing is running yet.
    if (/^(perfwatch-chrome-|job-.*\.json$|k6-\d+$)/.test(name)) safeRmSync(path.join(DIRS.tmp, name));
  }
}
