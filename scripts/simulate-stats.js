#!/usr/bin/env node
// Known-truth simulation of PerfWatch's comparison rules. No Lighthouse, no database: it feeds synthetic runs with a
// known batch effect and run noise to the real assessChange / mannWhitneyU from src/stats.js, and measures
//   false alarms  how often identical conditions are called Better or Worse (target: 5% or less)
//   power         how often a real shift of k times the metric's minimum change is called Worse
// for the three ways PerfWatch compares: two single batches (their runs pooled), two phases (one median per batch),
// and the report's headline over several tests.
//
//   y(batch i, run j) = baseline + shift + batchEffect_i + runNoise_ij,   ICC = batch variance / total variance
//
// ICC is the share of the variance that all runs of one batch have in common (machine load, server state, CDN). Runs of
// one batch are NOT independent when it is above zero, which is what pooling them assumes.
//
// Usage: node scripts/simulate-stats.js [--trials 2000] [--seed 1] [--json out.json]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assessChange, median } from '../src/stats.js';
import { METRICS } from '../src/presets.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function normalFrom(rand) {
  return () => { let u = 0; while (u === 0) u = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); };
}

/** Two kinds of metric: LCP-like (noisy and bimodal, like simulated LCP) and tight (spread far below the minimum change). */
export const PROFILES = {
  'lcp-like': { def: METRICS.lcp, base: 2500, sigma: 240, bimodal: true },
  tight: { def: METRICS.ttfb, base: 300, sigma: 15, bimodal: false },
};

/** One batch of runs. `batchEffect` is the batch's shared shift in sigma units already scaled by the caller. */
function runsOf(profile, icc, batchEffect, runs, rand, norm, shift = 0) {
  const sw = Math.sqrt(1 - icc) * profile.sigma;
  return Array.from({ length: runs }, () => {
    const noise = profile.bimodal ? ((rand() < 0.5 ? -0.6 : 0.6) + 0.8 * norm()) * sw : norm() * sw; // both have variance sw^2
    return profile.base + shift + batchEffect + noise;
  });
}
const newBatchEffect = (profile, icc, norm) => norm() * Math.sqrt(icc) * profile.sigma;
const isCall = (r) => r && (r.assessment === 'Worse' || r.assessment === 'Better');

/** Two single batches, runs pooled (what 'Compare' and the batch report do). Returns the share called Worse / called anything. */
export function singleBatch({ profile, icc, runs, multiple, trials, seed }) {
  const rand = mulberry32(seed), norm = normalFrom(rand);
  let worse = 0, any = 0;
  for (let t = 0; t < trials; t++) {
    const a = runsOf(profile, icc, newBatchEffect(profile, icc, norm), runs, rand, norm);
    const b = runsOf(profile, icc, newBatchEffect(profile, icc, norm), runs, rand, norm, multiple * profile.def.mde);
    const r = assessChange(profile.def, a, b, 5);
    if (r.assessment === 'Worse') worse++;
    if (isCall(r)) any++;
  }
  return { worse: worse / trials, any: any / trials };
}

/** Two phases of `batches` batches each, one median per batch (what the phase comparison does). */
export function phases({ profile, icc, runs, batches, multiple, trials, seed }) {
  const rand = mulberry32(seed), norm = normalFrom(rand);
  const side = (shift) => Array.from({ length: batches }, () => median(runsOf(profile, icc, newBatchEffect(profile, icc, norm), runs, rand, norm, shift)));
  let worse = 0, any = 0;
  for (let t = 0; t < trials; t++) {
    const r = assessChange(profile.def, side(0), side(multiple * profile.def.mde), 4);
    if (r.assessment === 'Worse') worse++;
    if (isCall(r)) any++;
  }
  return { worse: worse / trials, any: any / trials };
}

// 97.5th percentile of Student's t for 1..12 degrees of freedom (beyond that, close to the normal 1.96).
const T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179];
const t975 = (df) => (df <= T975.length ? T975[df - 1] : 1.96 + 2.4 / df);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); };

/**
 * A batch against the medians of the `history` batches before it. The reference is a prediction interval built from the
 * batches' own spread (center +/- t * s * sqrt(1 + 1/k)), so the batch-to-batch variation is measured instead of assumed
 * away, and it is never narrower than the metric's minimum change.
 */
export function againstHistory({ profile, icc, runs, history, multiple, trials, seed }) {
  const rand = mulberry32(seed), norm = normalFrom(rand);
  const batchMedian = (shift) => median(runsOf(profile, icc, newBatchEffect(profile, icc, norm), runs, rand, norm, shift));
  let worse = 0, any = 0;
  for (let t = 0; t < trials; t++) {
    const prev = Array.from({ length: history }, () => batchMedian(0)), now = batchMedian(multiple * profile.def.mde);
    const center = mean(prev), half = t975(history - 1) * sd(prev) * Math.sqrt(1 + 1 / history);
    const diff = now - center;
    if (Math.abs(diff) > Math.max(profile.def.mde, 0.05 * Math.abs(center), half)) { any++; if (diff > 0) worse++; }
  }
  return { worse: worse / trials, any: any / trials };
}

/**
 * The report's headline over `tests` tests measured in the same two batches (their batch effects share `shared` of their
 * variance, since one batch's machine load hits all its tests). 'current' is today's rule: tests whose LCP row is Worse
 * against tests that are Better, `worse > better`. 'counted' is the candidate: the label needs a meaningful lead.
 */
export function headline({ profile, icc, runs, tests, shared, multiple, trials, seed }) {
  const rand = mulberry32(seed), norm = normalFrom(rand);
  const lead = Math.max(2, Math.ceil(0.2 * tests));
  const batchEffects = (commons) => Array.from({ length: tests }, () => Math.sqrt(shared) * commons + Math.sqrt(1 - shared) * norm());
  const label = (worse, better, rule) => (rule === 'current' ? (worse > better ? 'worse' : better > worse ? 'better' : 'same') : worse - better >= lead ? 'worse' : better - worse >= lead ? 'better' : 'same');
  const out = { current: { worse: 0, wrong: 0 }, counted: { worse: 0, wrong: 0 } };
  for (let t = 0; t < trials; t++) {
    const ca = norm(), cb = norm(), ea = batchEffects(ca), eb = batchEffects(cb);
    let worse = 0, better = 0;
    for (let k = 0; k < tests; k++) {
      const a = runsOf(profile, icc, ea[k] * Math.sqrt(icc) * profile.sigma, runs, rand, norm);
      const b = runsOf(profile, icc, eb[k] * Math.sqrt(icc) * profile.sigma, runs, rand, norm, multiple * profile.def.mde);
      const r = assessChange(profile.def, a, b, 5);
      if (r.assessment === 'Worse') worse++; else if (r.assessment === 'Better') better++;
    }
    for (const rule of ['current', 'counted']) {
      const l = label(worse, better, rule);
      if (l === 'worse') out[rule].worse++;
      if (l === 'better') out[rule].wrong++;
    }
  }
  const share = (n) => n / trials;
  return { current: { worse: share(out.current.worse), better: share(out.current.wrong) }, counted: { worse: share(out.counted.worse), better: share(out.counted.wrong) } };
}

// ---------- the report ----------
export const GRID = { icc: [0, 0.2, 0.5, 0.8], runs: [5, 7], multiples: [0, 1, 2, 3] };

export function runAll({ trials = 2000, seed = 1 } = {}) {
  const result = { trials, seed, single: [], phase: [], history: [], headline: [] };
  let s = seed;
  for (const [name, profile] of Object.entries(PROFILES)) {
    for (const icc of GRID.icc) for (const runs of GRID.runs) {
      const row = { profile: name, icc, runs };
      for (const m of GRID.multiples) row[m] = singleBatch({ profile, icc, runs, multiple: m, trials, seed: s++ });
      result.single.push(row);
    }
    for (const icc of GRID.icc) for (const batches of [4, 8]) {
      const row = { profile: name, icc, batches, runs: 5 };
      for (const m of GRID.multiples) row[m] = phases({ profile, icc, runs: 5, batches, multiple: m, trials, seed: s++ });
      result.phase.push(row);
    }
    for (const icc of GRID.icc) for (const history of [3, 5, 8]) {
      const row = { profile: name, icc, history, runs: 5 };
      for (const m of GRID.multiples) row[m] = againstHistory({ profile, icc, runs: 5, history, multiple: m, trials, seed: s++ });
      result.history.push(row);
    }
    for (const icc of GRID.icc) for (const shared of [0, 0.5]) {
      const row = { profile: name, icc, shared, tests: 10, runs: 5 };
      for (const m of [0, 2]) row[m] = headline({ profile, icc, runs: 5, tests: 10, shared, multiple: m, trials: Math.max(200, Math.round(trials / 4)), seed: s++ });
      result.headline.push(row);
    }
  }
  return result;
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
export function render(res) {
  const out = [`# Comparison rules under known truth (${res.trials} trials per cell, seed ${res.seed})`, '',
    'False alarm = identical conditions called Better or Worse (target 5% or less). Power = a real shift of k times the metric\'s minimum change called Worse.', ''];
  out.push('## Two single batches, runs pooled (5 or 7 runs each)', '', '| metric | ICC | runs | false alarm | power at 1x | power at 2x | power at 3x |', '|---|---|---|---|---|---|---|');
  for (const r of res.single) out.push(`| ${r.profile} | ${r.icc} | ${r.runs} | ${pct(r[0].any)} | ${pct(r[1].worse)} | ${pct(r[2].worse)} | ${pct(r[3].worse)} |`);
  out.push('', '## Two phases, one median per batch (5 runs per batch)', '', '| metric | ICC | batches per phase | false alarm | power at 1x | power at 2x | power at 3x |', '|---|---|---|---|---|---|---|');
  for (const r of res.phase) out.push(`| ${r.profile} | ${r.icc} | ${r.batches} | ${pct(r[0].any)} | ${pct(r[1].worse)} | ${pct(r[2].worse)} | ${pct(r[3].worse)} |`);
  out.push('', '## This batch against the medians of the previous batches (prediction interval, 5 runs per batch)', '', '| metric | ICC | previous batches | false alarm | power at 1x | power at 2x | power at 3x |', '|---|---|---|---|---|---|---|');
  for (const r of res.history) out.push(`| ${r.profile} | ${r.icc} | ${r.history} | ${pct(r[0].any)} | ${pct(r[1].worse)} | ${pct(r[2].worse)} | ${pct(r[3].worse)} |`);
  out.push('', '## Headline over 10 tests in the same two batches', '',
    'No real change: how often the headline says "worse" (wrongly), by rule. Every test shifted by 2x: how often it says "worse" (rightly). `current` = worse tests outnumber better tests; `counted` = lead of at least max(2, 20% of tests).', '',
    '| metric | ICC | shared load | current: false "worse" | counted: false "worse" | current: detects | counted: detects |', '|---|---|---|---|---|---|---|');
  for (const r of res.headline) out.push(`| ${r.profile} | ${r.icc} | ${r.shared} | ${pct(r[0].current.worse)} | ${pct(r[0].counted.worse)} | ${pct(r[2].current.worse)} | ${pct(r[2].counted.worse)} |`);
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
  const t0 = Date.now();
  const res = runAll({ trials: Number(arg('trials', 2000)), seed: Number(arg('seed', 1)) });
  console.log(render(res));
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (arg('json')) fs.writeFileSync(path.resolve(arg('json')), JSON.stringify(res, null, 2));
}
