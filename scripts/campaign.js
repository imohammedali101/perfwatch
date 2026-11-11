#!/usr/bin/env node
// The full unattended campaign (about 4 hours). Runs five phases one after another against local
// fixture sites only, and writes a report with ranked findings.
//
//   accuracy   real Chrome   comparison accuracy: false alarms and detection, 5 vs 7 runs
//   endurance  real Chrome   back-to-back real batches: leftovers, drift, failures
//   k6         real k6       capacity and counters against a server of known behaviour
//   faults     real stack    kill -9, Stop, site outage, second server
//   soak       fake Chrome   production-like soak with dashboard polling and an open browser
//
// Usage: npm run campaign -- [--smoke] [--only accuracy,k6] [--out folder]
//   --smoke   shortened phases (about 25 minutes) to prove the orchestration and the report
//   --verify  only endurance (2 h) and soak (1 h), for checking a fix to what they measure (about 3 h)
// Results: campaign-results/<timestamp>/{report.md, findings.json, summary.json, <phase>/...}
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildReport, exitCodeFor } from './campaign-report.js';
import { killTree } from '../src/util.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const flag = (k) => process.argv.includes(`--${k}`);
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const SMOKE = flag('smoke');
const VERIFY = flag('verify'); // only the endurance and soak phases, longer: checks fixes to what they measure
const ONLY = arg('only') ? arg('only').split(',') : null;
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const OUT = path.resolve(arg('out', path.join(ROOT, 'campaign-results', `${SMOKE ? 'smoke-' : VERIFY ? 'verify-' : ''}${stamp}`)));
fs.mkdirSync(OUT, { recursive: true });
const startedAt = new Date().toISOString();
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); fs.appendFileSync(path.join(OUT, 'campaign.log'), line + '\n'); };
const min = (m) => m * 60000;

const PHASES = [
  { id: 'accuracy', name: 'Accuracy (real Chrome)', script: 'validate-accuracy.js', needs: 'chrome',
    args: SMOKE ? ['--batches', '2', '--runs', '1'] : ['--batches', '12', '--runs', '7'], timeout: min(SMOKE ? 15 : 90) },
  { id: 'endurance', name: 'Real endurance (real Chrome, back to back)', script: 'soak.js', needs: 'chrome',
    args: SMOKE ? ['--real', '--asap', '--hours', '0.1', '--sample', '20', '--runs', '2', '--pages', '2'] : ['--real', '--asap', '--hours', VERIFY ? '2' : '1', '--sample', '60', '--runs', '5', '--pages', '3'], timeout: min(SMOKE ? 15 : VERIFY ? 145 : 85) },
  { id: 'k6', name: 'k6 capacity and counters (real k6)', script: 'k6-capacity.js', needs: 'k6',
    args: SMOKE ? ['--quick'] : [], timeout: min(SMOKE ? 12 : 30) },
  { id: 'faults', name: 'Real-stack fault injection', script: 'faults-real.js', needs: 'chrome,k6',
    args: [], timeout: min(SMOKE ? 15 : 20) },
  { id: 'soak', name: 'Production-like soak (dashboard open, polling)', script: 'soak.js', needs: 'chrome',
    args: SMOKE ? ['--poll', '--browser', '--hours', '0.1', '--sample', '20'] : ['--poll', '--browser', '--hours', VERIFY ? '1' : '1.67', '--sample', '60'], timeout: min(SMOKE ? 12 : VERIFY ? 85 : 125) },
].filter((p) => (!ONLY || ONLY.includes(p.id)) && (!VERIFY || ['endurance', 'soak'].includes(p.id)));

// ---------- keep Windows awake for the whole run (no system setting is changed) ----------
let awake = null;
if (process.platform === 'win32') {
  const ps = path.join(OUT, 'keep-awake.ps1');
  fs.writeFileSync(ps, [
    "Add-Type -Namespace W -Name P -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
    '$end = (Get-Date).AddHours(8)', // never outlives a crashed campaign by more than this
    'while ((Get-Date) -lt $end) { [W.P]::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep -Seconds 30 }',
  ].join('\n'));
  awake = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps], { stdio: 'ignore', windowsHide: true });
  awake.unref();
}
const stopAwake = () => { if (awake?.pid) killTree(awake.pid); };
process.on('exit', stopAwake);

// ---------- environment ----------
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim(); } catch { return null; } };
async function environment() {
  const { Launcher } = await import('chrome-launcher');
  const chrome = Launcher.getInstallations()[0] || null;
  const chromeVersion = chrome ? (process.platform === 'win32' ? sh('powershell.exe', ['-NoProfile', '-Command', `(Get-Item '${chrome}').VersionInfo.ProductVersion`]) : sh(chrome, ['--version'])) : null;
  const k6 = sh('k6', ['version']);
  const st = fs.statfsSync(ROOT);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lh = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'lighthouse', 'package.json'), 'utf8')).version;
  return {
    env: {
      'PerfWatch commit': sh('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD']) || '–', Node: process.version, Lighthouse: lh, Chrome: chromeVersion || 'not found', k6: k6?.split('\n')[0] || 'not found',
      OS: `${os.platform()} ${os.release()} (${os.arch()})`, CPU: `${os.cpus()[0]?.model.trim()} × ${os.cpus().length}`, RAM: `${(os.totalmem() / 2 ** 30).toFixed(1)} GB (${(os.freemem() / 2 ** 30).toFixed(1)} GB free at start)`,
      'Free disk': `${((st.bavail * st.bsize) / 2 ** 30).toFixed(0)} GB`, 'Power plan': process.platform === 'win32' ? (sh('powercfg', ['/getactivescheme']) || '–').replace(/^Power Scheme GUID:\s*\S+\s*/, '') : '–',
      Mode: SMOKE ? 'smoke' : VERIFY ? 'verify' : 'full',
    },
    has: { chrome: !!chrome, k6: !!k6 },
  };
}

// ---------- running one phase ----------
function runPhase(p) {
  const dir = path.join(OUT, p.id); fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, 'summary.json'), logPath = path.join(dir, 'output.log');
  const args = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', p.script), ...p.args, '--json', jsonPath];
  if (p.id === 'endurance' || p.id === 'soak') args.push('--out', path.join(dir, 'samples.csv'));
  const t0 = Date.now();
  return new Promise((resolve) => {
    const fd = fs.openSync(logPath, 'w');
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', fd, fd], windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid, { wait: true }); }, p.timeout);
    child.on('exit', (code) => {
      clearTimeout(timer); fs.closeSync(fd);
      let json = null; try { json = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { /* none */ }
      const seconds = (Date.now() - t0) / 1000;
      const status = timedOut ? 'TIMEOUT' : json?.verdict || (code === 0 ? 'PASS' : 'ERROR');
      resolve({ id: p.id, name: p.name, status, seconds, json, log: path.relative(OUT, logPath), fails: json?.fails || (status === 'ERROR' ? [`exited with code ${code} and no summary`] : status === 'TIMEOUT' ? [`no result after ${Math.round(p.timeout / 60000)} min`] : []) });
    });
  });
}

// ---------- run ----------
const { env, has } = await environment();
log(`Campaign ${SMOKE ? '(smoke) ' : ''}starting: ${PHASES.map((p) => p.id).join(', ')}\nResults: ${OUT}`);
log(Object.entries(env).map(([k, v]) => `${k}: ${v}`).join(' | '));
const results = [];
const statePath = path.join(OUT, 'state.json');
if (fs.existsSync(statePath) && ONLY === null && flag('resume')) results.push(...JSON.parse(fs.readFileSync(statePath, 'utf8')));
const write = (final) => {
  const rep = buildReport({ env, phases: results, startedAt, finishedAt: new Date().toISOString(), mode: SMOKE ? 'smoke' : 'full' });
  fs.writeFileSync(path.join(OUT, 'report.md'), rep.markdown);
  fs.writeFileSync(path.join(OUT, 'findings.json'), JSON.stringify({ verdict: final ? rep.verdict : 'IN PROGRESS', findings: rep.findings }, null, 2));
  fs.writeFileSync(statePath, JSON.stringify(results));
  return rep;
};
for (const p of PHASES) {
  if (results.some((r) => r.id === p.id)) { log(`${p.id}: already done, skipping`); continue; }
  const missing = p.needs.split(',').filter((n) => !has[n]);
  if (missing.length) { results.push({ id: p.id, name: p.name, status: 'SKIPPED', seconds: 0, fails: [`${missing.join(' and ')} not installed`] }); log(`${p.id}: SKIPPED (${missing.join(', ')} not installed)`); write(false); continue; }
  log(`${p.id}: started (limit ${Math.round(p.timeout / 60000)} min)`);
  const r = await runPhase(p);
  results.push(r);
  log(`${p.id}: ${r.status} in ${(r.seconds / 60).toFixed(1)} min${r.fails.length ? `; ${r.fails[0]}` : ''}`);
  write(false);
}
const rep = write(true);
log(`Campaign finished: ${rep.verdict}; ${rep.findings.filter((f) => f.severity === 'high').length} high, ${rep.findings.filter((f) => f.severity === 'medium').length} medium findings`);
log(`Report: ${path.join(OUT, 'report.md')}`);
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), verdict: rep.verdict, phases: results.map(({ id, status, seconds }) => ({ id, status, seconds })) }, null, 2));
stopAwake();
process.exit(exitCodeFor(rep.verdict));
