import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Splits a stream of text chunks into lines. A chunk can end in the middle of a line, so a line is held back until its end
 * arrives; call end() when the stream closes to flush the last one.
 */
export function lineSplitter(onLine) {
  let rest = '';
  return {
    push(chunk) { const lines = (rest + chunk).split(/\r?\n|\r/); rest = lines.pop(); for (const l of lines) onLine(l); },
    end() { if (rest) onLine(rest); rest = ''; },
  };
}

/** JSON.parse that returns a fallback instead of throwing (a damaged or empty column must not break a page). */
export const parse = (s, fallback = null) => {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

/** The origin of a URL, or null when it is not one. */
export const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

/** What makes two URLs the same page for comparison: origin and path, ignoring a trailing slash, the query string and the fragment. */
export const pageIdentity = (u) => { try { const x = new URL(u); return x.origin + (x.pathname.replace(/\/+$/, '') || '/'); } catch { return u; } };

/** host and path, for labels. */
export const shortUrl = (u) => { try { const x = new URL(u); return x.host + (x.pathname === '/' ? '' : x.pathname); } catch { return u; } };

const dateFormats = new Map();
/** The calendar parts of a moment in a named timezone. A repeated hour at a daylight-saving change has the same parts. */
export function partsIn(when, timeZone) {
  let f = dateFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    dateFormats.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(when)).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, hh: p.hour, mm: p.minute, dow, minuteOfDay: Number(p.hour) * 60 + Number(p.minute) };
}

/** fetch with a deadline that also covers reading the body: a server that sends headers and then stalls must not hang the caller. */
export async function fetchWithTimeout(url, opts = {}, ms = 15000) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
  } catch (e) {
    throw e?.name === 'TimeoutError' ? new Error(`Timed out after ${Math.round(ms / 1000)}s`) : e;
  }
}

// Runs a command with a hard timeout. Never throws; returns the outcome.
export function runCommand(cmd, args = [], { timeoutMs = 60000, shell = false, env, onLine } = {}) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', timedOut = false, settled = false;
    let child;
    try {
      child = spawn(cmd, args, { shell, env: env || process.env, windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout, stderr: String(e.message), timedOut });
      return;
    }
    const feed = (buf, which) => {
      const text = buf.toString();
      if (which === 'out') stdout += text; else stderr += text;
      if (stdout.length > 200000) stdout = stdout.slice(-100000);
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
      if (onLine) for (const l of text.split(/\r?\n|\r/)) if (l.trim()) onLine(l.trim());
    };
    child.stdout?.on('data', (b) => feed(b, 'out'));
    child.stderr?.on('data', (b) => feed(b, 'err'));
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on('error', (e) => { stderr += e.message; done(-1); });
    child.on('close', (code) => done(code ?? -1));
  });
}

/**
 * Kills a process and its children. On Windows this needs taskkill, which takes ~140 ms; it is
 * started without waiting so the server never stalls. Pass { wait: true } only where the caller
 * must know the process is gone (for example before deleting files it holds open).
 */
export function killTree(pid, { wait = false } = {}) {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') process.kill(pid, 'SIGKILL');
    else if (wait) execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } catch { /* already gone */ }
}

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function validUrl(u) {
  try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:'; } catch { return false; }
}

// Deleting can fail on Windows while Chrome still holds files. These never throw.
export async function safeRm(p, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    try { await fs.promises.rm(p, { recursive: true, force: true }); return true; } catch { await sleep(1000 * (i + 1)); }
  }
  return false; // left for the 6-hourly tmp cleanup
}
export function safeRmSync(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { return false; }
}
