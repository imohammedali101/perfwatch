import { runCommand, fetchWithTimeout, sleep } from '../util.js';

export async function exitInfo() {
  try {
    const res = await fetchWithTimeout('https://ipinfo.io/json', { headers: { accept: 'application/json' } }, 10000);
    if (!res.ok) return null;
    const j = await res.json();
    return { ip: j.ip || null, country: j.country || null, city: j.city || null, org: j.org || null };
  } catch { return null; }
}

/** Connects the VPN for a region and proves the exit country changed. Throws with a clear reason. */
export async function connectRegion(region, localIp, logFn) {
  if (!region.connect) throw new Error(`Region "${region.id}" has no connect command`);
  logFn(`Connecting region ${region.id}`);
  const r = await runCommand(region.connect, [], { shell: true, timeoutMs: (region.timeoutSec || 90) * 1000 });
  if (r.timedOut) throw new Error('VPN connect command timed out');
  if (r.code !== 0) throw new Error(`VPN connect command failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-200)}`);
  await sleep((region.settleSec ?? 8) * 1000);
  const info = await exitInfo();
  if (!info) throw new Error('Could not confirm the exit IP after connecting');
  if (localIp && info.ip === localIp) throw new Error('Exit IP did not change; the VPN is not routing traffic');
  if (region.country && info.country && info.country.toUpperCase() !== region.country.toUpperCase()) {
    throw new Error(`Exit country is ${info.country}, expected ${region.country.toUpperCase()}`);
  }
  logFn(`Region ${region.id} connected: ${info.country || '?'} ${info.city || ''} (${info.ip})`.trim());
  return info;
}

/** Always called after a region finishes, even on failure. Confirms we are back on the local IP. */
export async function disconnectRegion(region, localIp, logFn) {
  if (region.disconnect) {
    const r = await runCommand(region.disconnect, [], { shell: true, timeoutMs: 60000 });
    if (r.code !== 0) logFn(`VPN disconnect command failed (exit ${r.code})`, 'warn');
  }
  await sleep(3000);
  const info = await exitInfo();
  if (localIp && info && info.ip !== localIp) {
    throw new Error(`Still not back on the local connection (exit IP ${info.ip}). Later local results would be wrong, so the batch stops here.`);
  }
}

// Strong markers only; a page that merely loads reCAPTCHA on a form is not flagged.
const BLOCK_MARKERS = ['cf-challenge', 'challenge-platform', 'attention required! | cloudflare', 'are you a robot', 'verify you are human'];

/** Detects block or challenge pages, which would otherwise be measured as if they were your site. */
export async function checkReachable(url) {
  try {
    const res = await fetchWithTimeout(url, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 PerfWatch-preflight' } }, 20000);
    const body = (await res.text()).slice(0, 200000).toLowerCase();
    if (res.status >= 400) return { ok: false, reason: `HTTP ${res.status}` };
    const hit = BLOCK_MARKERS.find((m) => body.includes(m));
    if (hit && body.length < 60000) return { ok: false, reason: `Looks like a block or challenge page ("${hit}")` };
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
