// Starts the real server (`node src/server.js`) as a child process on a free port with its own data folder.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FAKE_CHILD = path.join(ROOT, 'test', 'helpers', 'fake-lh-child.js');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

export async function startServer({ dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-srv-')), env = {} } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT, env: { ...process.env, PERFWATCH_DATA: dataDir, PERFWATCH_LH_CHILD: FAKE_CHILD, PORT: String(port), HOST: '127.0.0.1', GOOGLE_API_KEY: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 15000);
    const check = setInterval(() => { if (output.includes('PerfWatch is running')) { clearInterval(check); clearTimeout(t); resolve(); } }, 50);
    child.on('exit', (code) => { clearInterval(check); clearTimeout(t); reject(new Error(`Server exited (${code}):\n${output}`)); });
  });
  child.removeAllListeners('exit');
  const token = fs.readFileSync(path.join(dataDir, 'access-token'), 'utf8').trim();
  const base = `http://127.0.0.1:${port}`;
  /** fetch with auth + CSRF header by default; pass { auth: false } or custom headers to test the guards. */
  const api = async (method, p, body, { auth = true, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method, redirect: 'manual',
      headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(method !== 'GET' ? { 'x-perfwatch': '1', 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, headers: res.headers, text, json };
  };
  const stop = (signal = 'SIGTERM') => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(); // already exited (or killed by a signal)
    child.once('exit', () => resolve());
    child.kill(signal);
  });
  return { base, port, token, dataDir, api, stop, child, output: () => output };
}
