// Opens every dashboard page in real Chrome, in light and dark mode, and fails on any console
// error, page error or failed request. Seeds hostile text to prove it is shown as plain text.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Launcher } from 'chrome-launcher';
import { startServer } from '../helpers/server.js';
import { startSite } from '../helpers/site.js';
import { sleep } from '../../src/util.js';
import fs from 'node:fs';
import path from 'node:path';

// On failure, evidence goes to test-results/ (uploaded by CI) so a rare failure can be diagnosed.
const RESULTS = path.join(import.meta.dirname, '..', '..', 'test-results');
async function saveEvidence(page, name, problems, err) {
  try {
    fs.mkdirSync(RESULTS, { recursive: true });
    const base = path.join(RESULTS, `${name}-${Date.now()}`);
    fs.writeFileSync(`${base}.txt`, [`error: ${err?.stack || err}`, `url: ${page.url()}`, 'problems:', ...problems].join('\n'));
    fs.writeFileSync(`${base}.html`, await page.$eval('#view', (el) => el.outerHTML).catch(() => '(no #view)'));
    await page.screenshot({ path: `${base}.png`, fullPage: true });
  } catch { /* evidence is best effort */ }
}

const chromePath = Launcher.getInstallations()[0];
const XSS = '<img src=x onerror="window.__xss=1">';
let srv, site, browser, ids = {};

before(async () => {
  if (!chromePath) return;
  site = await startSite();
  srv = await startServer();
  const plan = (await srv.api('POST', '/api/plans', { name: `Plan ${XSS}`, config: { urls: [`${site.origin}/?fake=ok`, `${site.origin}/?fake=ok&x=${encodeURIComponent(XSS)}`], devices: ['moto-g-power'], networks: ['slow-4g'], runs: 3, warmup: false }, schedule: { enabled: true, mode: 'times', times: ['09:00'] } })).json.plan;
  const runBatch = async () => {
    const { batchId } = (await srv.api('POST', `/api/plans/${plan.id}/run`, {})).json;
    for (let i = 0; i < 300; i++) { const b = (await srv.api('GET', `/api/batches/${batchId}`)).json.batch; if (!['queued', 'running'].includes(b.status)) return batchId; await sleep(200); }
    throw new Error('batch did not finish');
  };
  const b1 = await runBatch();
  const b2 = await runBatch();
  const k6 = (await srv.api('POST', '/api/k6profiles', { name: `Load ${XSS}`, profile: { type: 'smoke', permission: true, journey: [{ name: 'Home', url: site.origin }] } })).json;
  const phase = (await srv.api('POST', '/api/phases', { name: `Phase ${XSS}`, batchIds: [b1, b2] })).json;
  ids = { plan: plan.id, b1, b2, k6: k6.id, phase: phase.id };
  const puppeteer = (await import('puppeteer-core')).default;
  browser = await puppeteer.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); await srv?.stop(); await site?.close(); });

const routes = () => ['/', `/batch/${ids.b2}`, '/plans', '/plans/new', `/plans/${ids.plan}`, '/results', '/load', '/load/new', `/load/${ids.k6}`,
  '/reports', '/phases/new', `/phases/${ids.phase}`, `/report/batch/${ids.b2}`, `/report/phase/${ids.phase}`, '/report/overall/all', `/report/compare/x?batches=${ids.b1},${ids.b2}`, '/settings'];

for (const scheme of ['light', 'dark']) {
  test(`every page renders without errors (${scheme} mode)`, { skip: !chromePath && 'Chrome is not installed', timeout: 180000 }, async () => {
    const page = await browser.newPage();
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    const problems = [];
    let at = 'start';
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`${at} console: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`${at} page error: ${e.stack || e.message}`));
    page.on('requestfailed', (r) => problems.push(`${at} request failed: ${r.url()} ${r.failure()?.errorText}`));
    page.on('response', (r) => { if (r.status() >= 400) problems.push(`${at} HTTP ${r.status()}: ${r.url()}`); });
    try {
    await page.goto(`${srv.base}/?token=${srv.token}`, { waitUntil: 'networkidle0' });
    // Hash changes do not reload the page; wait for the dashboard to finish drawing the new route.
    const go = async (r) => {
      at = r;
      const prev = await page.$eval('#view', (el) => el.dataset.ready || '');
      await page.evaluate((h) => { location.hash = h; }, `#${r}`);
      await page.waitForFunction((p) => { const v = document.querySelector('#view'); return v.dataset.ready && v.dataset.ready !== p; }, { timeout: 30000 }, prev)
        .catch((e) => { throw new Error(`${r} did not finish rendering within 30 s: ${e.message}`); });
      return page.$eval('#view', (el) => el.textContent);
    };
    for (const r of routes()) {
      const text = await go(r);
      assert.doesNotMatch(text, /could not load|could not start/i, `${r}: ${text.slice(0, 200)}`);
      assert.ok(text.trim().length > 20, `${r} rendered nothing`);
    }
    // Clone: the form opens prefilled from the source, with a '(copy)' name.
    await go(`/plans/new?from=${ids.plan}`);
    assert.match(await page.$eval('#name', (el) => el.value), /\(copy\)$/);
    await go(`/load/new?from=${ids.k6}`);
    assert.match(await page.$eval('#k-name', (el) => el.value), /\(copy\)$/);
    await go(`/results?site=${encodeURIComponent(site.origin)}&plan=${ids.plan}`);
    assert.ok((await go('/plans')).includes(XSS), 'hostile plan name should appear as text');
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'injected markup ran');
    assert.deepEqual(problems, []);
    } catch (e) { await saveEvidence(page, `smoke-${scheme}`, problems, e); throw e; }
    await page.close();
  });
}

test('login page renders and rejects a wrong token', { skip: !chromePath && 'Chrome is not installed' }, async () => {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${srv.base}/`, { waitUntil: 'networkidle0' });
  assert.match(page.url(), /\/login$/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// A phone is 390 px wide: no page may scroll sideways (a wide table scrolls inside its own box; a long URL wraps).
// Found on a real site: the one-row navigation widened the whole page, and long script URLs in a report did the same.
test('no page scrolls sideways at phone width', { skip: !chromePath && 'Chrome is not installed', timeout: 180000 }, async () => {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844 });
  const wide = [];
  try {
    await page.goto(`${srv.base}/?token=${srv.token}`, { waitUntil: 'networkidle0' });
    for (const r of routes()) {
      const prev = await page.$eval('#view', (el) => el.dataset.ready || '');
      await page.evaluate((h) => { location.hash = h; }, `#${r}`);
      await page.waitForFunction((p) => { const v = document.querySelector('#view'); return v.dataset.ready && v.dataset.ready !== p; }, { timeout: 30000 }, prev);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (over > 1) {
        const who = await page.evaluate(() => [...document.querySelectorAll('#view *')].filter((el) => !el.closest('.table-wrap') && (el.getBoundingClientRect().right > window.innerWidth + 1 || el.scrollWidth > el.clientWidth + 1))
          .slice(0, 4).map((el) => `${el.tagName}.${el.className}#${el.id} "${(el.textContent || '').trim().slice(0, 40)}"`));
        wide.push(`${r}: ${over}px ${who.join(' | ')}`);
      }
    }
    assert.deepEqual(wide, []);
  } catch (e) { await saveEvidence(page, 'phone-overflow', wide, e); throw e; }
  await page.close();
});
