// Emulation presets. CPU slowdown is relative to the machine running the test,
// so record benchmarkIndex and keep the same machine for comparable results.

const UA = {
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  androidLow: 'Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  desktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
};

export const DEVICES = {
  'moto-g-power': { label: 'Moto G Power (Lighthouse default)', group: 'Phone', mobile: true, width: 412, height: 823, dpr: 1.75, cpu: 4, ua: null, cruxFormFactor: 'PHONE' },
  'galaxy-a15': { label: 'Galaxy A15 (low-end Android)', group: 'Phone', mobile: true, width: 384, height: 854, dpr: 2, cpu: 6, ua: UA.androidLow, cruxFormFactor: 'PHONE' },
  'pixel-8': { label: 'Pixel 8 (mid-range Android)', group: 'Phone', mobile: true, width: 412, height: 915, dpr: 2.625, cpu: 3, ua: UA.android, cruxFormFactor: 'PHONE' },
  'galaxy-s24': { label: 'Galaxy S24 (flagship Android)', group: 'Phone', mobile: true, width: 360, height: 780, dpr: 3, cpu: 2, ua: UA.samsung, cruxFormFactor: 'PHONE' },
  'iphone-se': { label: 'iPhone SE (small screen)', group: 'Phone', mobile: true, width: 375, height: 667, dpr: 2, cpu: 3, ua: UA.iphone, cruxFormFactor: 'PHONE' },
  'iphone-15': { label: 'iPhone 15', group: 'Phone', mobile: true, width: 393, height: 852, dpr: 3, cpu: 2, ua: UA.iphone, cruxFormFactor: 'PHONE' },
  'ipad-10': { label: 'iPad (10th gen)', group: 'Tablet', mobile: true, width: 820, height: 1180, dpr: 2, cpu: 2, ua: UA.ipad, cruxFormFactor: 'TABLET' },
  'laptop-1366': { label: 'Laptop (1366 × 768)', group: 'Desktop', mobile: false, width: 1366, height: 768, dpr: 1, cpu: 1, ua: UA.desktop, cruxFormFactor: 'DESKTOP' },
  'desktop-1350': { label: 'Desktop (Lighthouse default)', group: 'Desktop', mobile: false, width: 1350, height: 940, dpr: 1, cpu: 1, ua: UA.desktop, cruxFormFactor: 'DESKTOP' },
  'desktop-1920': { label: 'Desktop Full HD (1920 × 1080)', group: 'Desktop', mobile: false, width: 1920, height: 1080, dpr: 1, cpu: 1, ua: UA.desktop, cruxFormFactor: 'DESKTOP' },
};

// rttMs = round trip, down/up in Kbps. Values are editable approximations, not carrier guarantees.
export const NETWORKS = {
  'slow-3g': { label: 'Slow 3G', rttMs: 400, downKbps: 400, upKbps: 400 },
  '3g': { label: '3G', rttMs: 300, downKbps: 750, upKbps: 250 },
  'slow-4g': { label: 'Slow 4G (Lighthouse mobile default)', rttMs: 150, downKbps: 1638.4, upKbps: 750 },
  'fast-4g': { label: 'Fast 4G', rttMs: 60, downKbps: 9000, upKbps: 1500 },
  '5g': { label: '5G', rttMs: 25, downKbps: 50000, upKbps: 15000 },
  'cable': { label: 'Cable (Lighthouse desktop default)', rttMs: 40, downKbps: 10240, upKbps: 10240 },
  'wifi': { label: 'Fast Wi‑Fi', rttMs: 30, downKbps: 30000, upKbps: 15000 },
  'none': { label: 'No throttling (raw connection)', rttMs: 0, downKbps: 0, upKbps: 0 },
};

// Lab metric definitions with Core Web Vitals style thresholds (good <= good, poor > poor).
// mde: smallest change worth calling better or worse (absolute units). Starting values; tune them
// with scripts/validate-accuracy.js on your own machine.
export const METRICS = {
  score: { label: 'Performance score', unit: 'pts', mde: 3, good: 90, poor: 50, higherBetter: true },
  fcp: { label: 'First Contentful Paint', unit: 's', mde: 100, good: 1800, poor: 3000 },
  lcp: { label: 'Largest Contentful Paint', unit: 's', mde: 100, good: 2500, poor: 4000 },
  tbt: { label: 'Total Blocking Time', unit: 'ms', mde: 50, good: 200, poor: 600 },
  cls: { label: 'Cumulative Layout Shift', unit: '', mde: 0.02, good: 0.1, poor: 0.25 },
  si: { label: 'Speed Index', unit: 's', mde: 200, good: 3400, poor: 5800 },
  tti: { label: 'Time to Interactive', unit: 's', mde: 200, good: 3800, poor: 7300 },
  ttfb: { label: 'Server response time', unit: 'ms', mde: 50, good: 800, poor: 1800 },
  bytes: { label: 'Page weight', unit: 'KB' },
  requests: { label: 'Requests', unit: '' },
};
export const CORE_METRICS = ['score', 'lcp', 'tbt', 'cls', 'fcp', 'si', 'ttfb'];

// Field (real-user) metrics reported at the 75th percentile.
export const FIELD_METRICS = {
  lcp: { label: 'Largest Contentful Paint', unit: 's', good: 2500, poor: 4000 },
  inp: { label: 'Interaction to Next Paint', unit: 'ms', good: 200, poor: 500 },
  cls: { label: 'Cumulative Layout Shift', unit: '', good: 0.1, poor: 0.25 },
  fcp: { label: 'First Contentful Paint', unit: 's', good: 1800, poor: 3000 },
  ttfb: { label: 'Time to First Byte', unit: 'ms', good: 800, poor: 1800 },
};

export const K6_TYPES = {
  smoke: { label: 'Smoke', help: 'One or two users for one minute. Checks that the journey works before a bigger test.' },
  load: { label: 'Load', help: 'Ramps up to your target users, holds, then ramps down. Measures normal peak traffic.' },
  stress: { label: 'Stress', help: 'Steps through 50%, 100%, 150% and 200% of target users to find where things degrade.' },
  spike: { label: 'Spike', help: 'Jumps suddenly from a small baseline to the target, holds, then drops. Tests sudden bursts.' },
  soak: { label: 'Soak', help: 'Holds steady load for a long period to expose memory leaks and slow degradation.' },
  'constant-rate': { label: 'Constant rate', help: 'Sends a fixed number of journeys per second regardless of response time. Precise throughput test. The rate sets the pace, so no pauses are added between steps.' },
  breakpoint: { label: 'Breakpoint', help: 'Raises the request rate until the error or latency limits fail, then stops. Reports capacity as the highest rate the site actually completed. No pauses between steps.' },
};

export function estimateRunSeconds(method) { return method === 'devtools' ? 45 : 25; }

// Statuses a batch or step can end in, and the ones that count as a problem in reports and on the dashboard.
export const FINAL_STATUSES = ['done', 'partial', 'failed', 'interrupted', 'cancelled', 'skipped'];
export const PROBLEM_STEPS = ['failed', 'skipped', 'interrupted', 'cancelled'];
