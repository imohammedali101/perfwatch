#!/usr/bin/env node
// Usage:
//   node src/cli.js run --plan agent-plan.json --region github-us --out bundle.json
//   node src/cli.js import bundle.json [more.json ...]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name, fallback) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : fallback; };

async function runAgent() {
  const planFile = arg('plan');
  const out = arg('out', 'perfwatch-bundle.json');
  const region = arg('region', 'agent');
  if (!planFile) throw new Error('Pass --plan <file.json>');
  // A throwaway data folder keeps the agent fully separate from any real install.
  process.env.PERFWATCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'perfwatch-agent-'));
  const { saveSettings, writeLocalConfig, LOCAL_KEYS, run, now } = await import('./db.js');
  const { normalizePlan, normalizeSchedule } = await import('./plans.js');
  const { queuePlan, runBatchById } = await import('./runner.js');
  const { exportBundle } = await import('./reports.js');

  const input = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const settings = input.settings || {};
  saveSettings(settings);
  const local = Object.fromEntries(Object.entries(settings).filter(([k]) => LOCAL_KEYS.includes(k)));
  if (Object.keys(local).length) writeLocalConfig(local);
  const { getSettings } = await import('./db.js');
  const s = getSettings();
  // Remote agents test their own location only. PSI, CrUX, VPN and k6 run from the main install.
  const p = normalizePlan({ ...input, regions: ['local'], regionLabel: region, psi: { enabled: false }, crux: { enabled: false }, k6ProfileId: null }, s);
  if (p.errors.length) throw new Error(p.errors.join('\n'));
  const sc = normalizeSchedule({ enabled: false }, s);
  const planId = Number(run('INSERT INTO plans(name, config, schedule, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    `${input.name || 'Remote agent'} [${region}]`, JSON.stringify(p.config), JSON.stringify(sc.schedule), now(), now()).lastInsertRowid);
  const batchId = queuePlan(planId, 'agent');
  console.log(`Running ${p.totalRuns} audits as region "${region}" (about ${p.estMin} min)...`);
  await runBatchById(batchId);
  const bundle = exportBundle(batchId);
  fs.writeFileSync(out, JSON.stringify(bundle));
  const ok = bundle.measurements.filter((m) => m.ok && !m.warmup).length;
  console.log(`Done: ${bundle.batch.status}. ${ok} successful runs. Bundle written to ${out}`);
  if (!ok) process.exitCode = 1;
}

async function runImport() {
  if (!rest.length) throw new Error('Pass one or more bundle files');
  const { importBundle } = await import('./maintenance.js');
  for (const f of rest) {
    const r = importBundle(JSON.parse(fs.readFileSync(f, 'utf8')));
    console.log(r.duplicate ? `${f}: already imported as batch #${r.id}` : `${f}: imported as batch #${r.id} (${r.measurements} measurements)`);
  }
}

const commands = { run: runAgent, import: runImport };
if (!commands[cmd]) {
  console.log('Usage:\n  npm run agent -- run --plan agent-plan.json --region github-us --out bundle.json\n  npm run agent -- import bundle.json');
  process.exit(cmd ? 1 : 0);
}
commands[cmd]().catch((e) => { console.error(e.message); process.exit(1); });
