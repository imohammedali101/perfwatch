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

// The Results table with the longest realistic cells (every quality flag, "Needs improvement" ratings): found on a real site, where
// a pill spilled over the next column and a long flag text became a circle. Nothing may leave its cell at any width.
test('the Results table keeps every pill inside its cell at desktop, laptop and phone widths', { skip: !chromePath && 'Chrome is not installed', timeout: 120000 }, async () => {
  const page = await browser.newPage();
  const bad = [];
  try {
    await page.evaluateOnNewDocument(() => {
      const real = window.fetch;
      const flags = [
        { level: 'bad', short: 'Unstable', text: 'Unstable: LCP varies 12.5% between runs (limit 10%)' },
        { level: 'warn', short: 'Busy host', text: '1 run with test machine speed more than 20% from the median (busy host)' },
        { level: 'warn', short: 'Mixed Lighthouse', text: 'Mixed Lighthouse versions (13.4.0, 13.5.0)' },
        { level: 'warn', short: 'Retries', text: '2 of 8 attempts failed and were retried or excluded' },
      ];
      window.fetch = async (...a) => {
        const res = await real(...a);
        if (!String(a[0]).includes('/api/results?')) return res;
        const j = await res.json();
        for (const g of j.groups) { g.flags = flags; for (const m of ['lcp', 'tbt', 'cls']) g.metrics[m].rating = 'ni'; }
        return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    });
    for (const [w, h] of [[1500, 900], [1100, 800], [390, 844]]) {
      await page.setViewport({ width: w, height: h });
      await page.goto(`${srv.base}/?token=${srv.token}#/results`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('table.tests tbody td .pill');
      const found = await page.evaluate(() => {
        const out = [];
        for (const row of document.querySelectorAll('table.tests tbody tr')) {
          const cells = [...row.children];
          cells.forEach((td, i) => {
            const box = td.getBoundingClientRect();
            for (const el of td.querySelectorAll('.pill, .flags')) {
              const r = el.getBoundingClientRect();
              if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`cell ${i}: "${el.textContent.trim().slice(0, 30)}" leaves its cell`);
              if (el.classList.contains('pill') && r.height > 34) out.push(`cell ${i}: pill "${el.textContent.trim().slice(0, 30)}" is ${Math.round(r.height)}px tall (wrapped)`);
            }
            const next = cells[i + 1];
            if (next && td.scrollWidth > td.clientWidth + 1) out.push(`cell ${i}: content wider than the cell`);
          });
        }
        return out;
      });
      for (const f of found) bad.push(`${w}px ${f}`);
    }
    assert.deepEqual(bad, []);
  } catch (e) { await saveEvidence(page, 'results-overlap', bad, e); throw e; }
  await page.close();
});

// The guide cannot drift from the screens: on every page each non-optional step must still find its element, the panel must
// open, Highlight on/off must add/remove the numbered marks, the tour must reach its end, and Esc must close it.
test('the Guide: every step finds its element, highlight toggles, the tour completes, nothing breaks at phone width', { skip: !chromePath && 'Chrome is not installed', timeout: 240000 }, async () => {
  const page = await browser.newPage();
  const problems = [];
  let at = 'start';
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${at} console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${at} page error: ${e.message}`));
  try {
    for (const [w, h] of [[1350, 900], [390, 844]]) {
      await page.setViewport({ width: w, height: h });
      await page.goto(`${srv.base}/?token=${srv.token}`, { waitUntil: 'networkidle0' });
      for (const r of [...routes(), '/guide']) {
        at = `${w}px ${r}`;
        const prev = await page.$eval('#view', (el) => el.dataset.ready || '');
        await page.evaluate((x) => { location.hash = x; }, `#${r}`);
        await page.waitForFunction((p) => { const v = document.querySelector('#view'); return v.dataset.ready && v.dataset.ready !== p; }, { timeout: 30000 }, prev);
        const info = await page.evaluate(() => {
          const path = (location.hash || '#/').slice(1).split('?')[0];
          const pg = window.PWGuide.pages.find((p) => p.re.test(path));
          const seen = (n) => n && n.getClientRects().length > 0;
          return { has: !!pg, missing: pg ? pg.steps.filter((s) => !s.optional && !seen(document.querySelector(s.sel))).map((s) => s.sel) : [], total: pg ? pg.steps.filter((s) => seen(document.querySelector(s.sel))).length : 0,
            shortText: pg ? pg.steps.filter((s) => s.title.length > 40 || s.text.length > 260).map((s) => s.title) : [] };
        });
        assert.ok(info.has, `${at}: no guide for this page`);
        assert.deepEqual(info.missing, [], `${at}: guide steps whose element is missing`);
        assert.deepEqual(info.shortText, [], `${at}: guide text too long`);
        assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), true, `${at}: no tour until one is asked for`);
        assert.equal(await page.$eval('#guide-btn', (b) => b.hidden), true, `${at}: no Tour button until one is asked for`);
        if (info.total) {
          await page.evaluate(() => window.PWGuide.startTour()); // what Take a Tour does, from the page under test
          assert.equal(await page.$eval('#guide-btn', (b) => b.getAttribute('aria-expanded')), 'true');
          if (!(await page.$eval('#guide-panel input[data-g="hl"]', (i) => i.checked))) await page.click('#guide-panel input[data-g="hl"]');
          assert.equal(await page.$$eval('.guide-badge', (b) => b.length), info.total, `${at}: one badge per visible step`);
          await page.click('#guide-panel input[data-g="hl"]'); // off
          assert.equal(await page.$$eval('.guide-badge', (b) => b.length), 0, `${at}: highlight off removes the marks`);
          assert.equal(await page.$$eval('.guide-hl', (b) => b.length), 0);
          await page.click('#guide-panel input[data-g="hl"]'); // on again
          for (let i = 0; i < info.total - 1; i++) await page.click('#guide-panel [data-g="next"]');
          assert.equal(await page.$eval('#guide-spot', (s) => s.hidden), false, `${at}: the tour spotlights the current step`);
          if (w === 390) assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1, `${at}: guide open makes the page scroll sideways`);
          await page.keyboard.press('Escape');
          assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), true, `${at}: Esc ends the tour`);
          assert.equal(await page.$eval('#guide-btn', (b) => b.hidden), true, `${at}: the Tour button goes with the tour`);
          assert.equal(await page.$$eval('.guide-badge', (b) => b.length), 0);
        }
      }
    }
    // One tour across the pages: where it starts, how it moves, how it ends
    at = 'tour';
    await page.setViewport({ width: 1350, height: 900 });
    assert.equal(await page.$eval('#guide-btn', (b) => b.hidden), true, 'no Tour button until a tour is asked for');
    const visit = async (h) => {
      const prev = await page.$eval('#view', (el) => el.dataset.ready || '');
      await page.evaluate((x) => { location.hash = x; }, h);
      if (prev) await page.waitForFunction((p) => { const v = document.querySelector('#view'); return v.dataset.ready && v.dataset.ready !== p; }, { timeout: 30000 }, prev);
    };
    const label = () => page.$eval('#guide-panel .guide-card .muted', (n) => n.textContent).catch(() => '');
    const until = (re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector('#guide-panel .guide-card .muted') || {}).textContent || ''), { timeout: 30000 }, re.source);
    const hash = () => page.evaluate(() => location.hash);
    assert.equal(await page.$$eval('.guide-manual #g-run', (n) => n.length), 0, 'no Starting and stopping section');
    assert.equal(await hash(), '#/guide');
    assert.equal(await page.$eval('[data-act="guide-tour"]', (b) => b.textContent.trim()), 'Take a Tour');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('[data-act="guide-tour"]'); // the Guide page starts the walk from the Overview
    await until(/Step 1 of \d+ on Overview \(page 1 of 10\)/);
    assert.equal(await hash(), '#/');
    await page.keyboard.press('ArrowRight'); await until(/Step 2 of/);
    await page.keyboard.press('ArrowLeft'); await until(/Step 1 of/);
    await page.keyboard.press('ArrowLeft'); assert.match(await label(), /Step 1 of/, 'Left stops at the very first step');
    // from Plans: starts at step 1 of Plans, the button restarts it, Next crosses into the next page and Back returns
    await visit('#/plans');
    await page.evaluate(() => window.PWGuide.startTour()); await until(/Step 1 of \d+ on Plans \(page 1 of 9\)/);
    assert.match(await page.$eval('#guide-btn', (b) => b.textContent), /Tour/);
    await page.click('#guide-btn'); await until(/Step 1 of \d+ on Plans/);
    assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), false, 'pressing the Tour button again does not close it');
    const n = Number((await label()).match(/of (\d+) on/)[1]);
    for (let i = 0; i < n - 1; i++) await page.click('#guide-panel [data-g="next"]');
    await until(new RegExp(`Step ${n} of ${n} on Plans`));
    await page.click('#guide-panel [data-g="next"]'); await until(/Step 1 of \d+ on Plan form \(page 2 of 9\)/);
    assert.equal(await hash(), '#/plans/new');
    await page.click('#guide-panel [data-g="prev"]'); await until(new RegExp(`Step ${n} of ${n} on Plans`));
    assert.equal(await hash(), '#/plans');
    // a hand-made page change ends the tour
    await visit('#/settings');
    assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), true, 'leaving by hand ends the tour');
    // the whole walk reaches the Guide page and Done ends it
    await visit('#/');
    await page.evaluate(() => window.PWGuide.startTour()); await until(/on Overview/);
    for (let i = 0; i < 150 && !(await page.$('#guide-panel [data-g="end"].primary')); i++) { await page.keyboard.press('ArrowRight'); await new Promise((r) => setTimeout(r, 120)); }
    await until(/on Guide \(page 10 of 10\)/);
    assert.equal(await hash(), '#/guide');
    await page.click('#guide-panel [data-g="end"].primary');
    assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), true, 'Done ends the tour');
    assert.equal(await page.$('[data-g="end"]:not(.primary)'), null, 'no separate Stop tour button');
    for (const sel of ['.guide-head button.small[data-g="close"]', '.guide-head .guide-x']) {
      await page.evaluate(() => window.PWGuide.startTour()); await until(/on Guide/);
      await page.click('#guide-panel ' + sel);
      assert.equal(await page.$eval('#guide-panel', (p) => p.hidden), true, sel + ' ends the tour');
      assert.equal(await page.$eval('#guide-btn', (b) => b.hidden), true, sel + ': the Tour button goes with the tour');
    }
    assert.equal(await page.$$eval('.guide-badge', (b) => b.length), 0);
    assert.equal(await page.$eval('#guide-spot', (x) => x.hidden), true);
    assert.deepEqual(problems, []);
  } catch (e) { await saveEvidence(page, 'guide', problems, e); throw e; }
  await page.close();
});
