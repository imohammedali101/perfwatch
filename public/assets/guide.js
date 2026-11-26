// In-app tour: a Tour button (bottom right) that explains the page you are on, can outline the controls it talks about
// (Highlight on/off), and walks through them one by one (Start tour; Right/Left arrow keys go next/back). The full manual is the #/guide page.
// Content is data below. A step whose element is absent on the current data (empty page, hidden field) is skipped.
// A test (test/e2e/browser-smoke.test.js) opens every page and checks that each non-optional step still finds its element.
(() => {
  const STORE = 'pw-guide';
  const view = document.getElementById('view');

  /** @type {{ re: RegExp, name: string, intro: string, steps: { sel: string, title: string, text: string, optional?: boolean }[] }[]} */
  const PAGES = [
    { re: /^\/?$/, name: 'Overview', intro: 'What is running now, what runs next, and how recent batches went.', steps: [
      { sel: '#sched', title: 'Scheduling', text: 'Pause or resume every scheduled run. Manual runs still work while paused.' },
      { sel: '#live', title: 'Running now', text: 'Live progress of the current batch, with a Stop button. Appears only while something runs.', optional: true },
      { sel: '#next', title: 'Up next', text: 'The queue and the next scheduled runs. One batch runs at a time, so nothing distorts anything else.' },
      { sel: '#quick', title: 'Run now', text: 'Start any plan or load test by hand. A plan that is already queued is not queued twice.' },
      { sel: '#recent', title: 'Recent batches', text: 'Open a batch for its report. Complete means every step worked; Partial means something was skipped or failed.' },
    ] },
    { re: /^\/plans$/, name: 'Plans', intro: 'A plan is a set of pages tested on chosen devices and networks, a fixed number of times, on a schedule.', steps: [
      { sel: '.page-head a.btn.primary', title: 'New plan', text: 'Create a plan. Start small: one page, one device, one network, 5 runs.' },
      { sel: '#view table', title: 'Your plans', text: 'Audits per batch and the time one batch takes. Use the switch to turn a plan\'s schedule on or off, or Run now.', optional: true },
    ] },
    { re: /^\/plans\/(new|\d+)$/, name: 'Plan form', intro: 'Every combination of page, device and network is tested, several times each, and the median is reported.', steps: [
      { sel: '#name', title: 'Name', text: 'Shown in lists and reports.' },
      { sel: '#urls', title: 'Pages', text: 'One full URL per line, http or https.' },
      { sel: '#cr-on', title: 'Discover pages', text: 'Optionally follow links from your start pages to test more of the site, within a depth and page limit.' },
      { sel: '#runs', title: 'Runs per test', text: '5 is recommended. Odd numbers give a clean median. Fewer than 5 marks results low confidence.' },
      { sel: '#method', title: 'Throttling', text: 'Simulated is the most consistent. Applied is slower and closer to a real slow connection.' },
      { sel: '#warmup', title: 'Warm-up run', text: 'One extra first run that warms server caches. It is stored but not counted.' },
      { sel: '#psi', title: 'PageSpeed Insights', text: 'Google\'s own lab run. Needs a free API key in Settings.' },
      { sel: '#probe', title: 'Network path check', text: 'DNS, connection, TLS, certificate, HTTP version, compression and CDN. About one second per page.' },
      { sel: '#crux', title: 'Real-user data (CrUX)', text: 'What real visitors experienced over 28 days. Low-traffic pages may have none.' },
      { sel: '#k6', title: 'Attached load test', text: 'Optionally run a saved load test after the audits. Load tests can also run on their own schedule.' },
      { sel: '#priority', title: 'Priority', text: 'Decides which waiting batch runs next. A running batch is never interrupted.' },
      { sel: '#sched-on', title: 'Schedule', text: 'A fixed interval or set times of day, in any timezone. Missed slots are recorded.' },
      { sel: '#summary', title: 'Summary', text: 'How many audits and about how long one batch takes. Check it against your schedule.' },
    ] },
    { re: /^\/results$/, name: 'Results', intro: 'Medians across batches, with the spread and number of runs behind every figure.', steps: [
      { sel: '#f-days', title: 'Period', text: 'How far back to look.' },
      { sel: '#f-tool', title: 'Source', text: 'Lighthouse on this computer, or PageSpeed Insights.' },
      { sel: 'table.tests', title: 'Tests', text: 'One row per page, device and network. Click a row to see its trend. Ratings follow Google\'s thresholds.' },
      { sel: 'table.tests .flags', title: 'Data quality', text: 'Reliable means enough clean runs. Anything else says why to trust the row less: Unstable, Busy host, Retries, Low confidence. Hover a label for the full sentence.' },
      { sel: '#f-metric', title: 'Metric', text: 'Which metric the trend chart shows.' },
      { sel: 'svg.chart', title: 'Trend', text: 'One point per batch (its median) with the min–max band. Dotted lines are the Good and Poor thresholds.', optional: true },
    ] },
    { re: /^\/batch\/\d+$/, name: 'Batch', intro: 'One run of a plan or load test, with its full report.', steps: [
      { sel: '.page-head .row', title: 'Report downloads', text: 'The report as Markdown, JSON or CSV. All three are rebuilt from the raw runs.', optional: true },
      { sel: '#phase-pick', title: 'Add to a phase', text: 'Group this batch with others (for example "before the redesign") to compare periods.', optional: true },
      { sel: '.report', title: 'Report', text: 'Summary, data quality, results, comparison with earlier batches, failures, configuration and every run.' },
    ] },
    { re: /^\/load$/, name: 'Load tests', intro: 'k6 sends simulated users through a journey and reports response times and errors.', steps: [
      { sel: '.page-head a.btn.primary', title: 'New load test', text: 'Start with Smoke (1–2 users, one minute) before anything bigger.' },
      { sel: '#view table', title: 'Your load tests', text: '"Within limits" means the test respects your safety limits in Settings, not that the site passed.', optional: true },
    ] },
    { re: /^\/load\/(new|\d+)$/, name: 'Load test form', intro: 'Each simulated user walks through the journey, pausing like a visitor.', steps: [
      { sel: '#k-type', title: 'Test type', text: 'Smoke checks the journey. Load holds normal traffic. Stress and Spike go beyond it. Constant rate holds a request rate. Breakpoint raises the rate until a limit fails.' },
      { sel: '#type-help', title: 'What this type does', text: 'A plain description of the chosen type.' },
      { sel: '#journey', title: 'Journey', text: 'The requests each user makes, in order, with the status and text expected.' },
      { sel: '#k-minRpsPct', title: 'Target rate reached', text: 'Constant rate only. Below this share of the target the result is Inconclusive: this computer could not offer the load.', optional: true },
      { sel: '#k-perm', title: 'Permission', text: 'Tick only for sites you own or may load test. Required before the test can be saved or run.' },
      { sel: '#k-summary', title: 'Summary', text: 'Peak users and duration, checked against the limits in Settings.' },
    ] },
    { re: /^\/reports$/, name: 'Reports and phases', intro: 'A phase is a named group of batches. Reports are rebuilt from the raw runs whenever you open them.', steps: [
      { sel: '.page-head a.btn.primary', title: 'New phase', text: 'Tick the batches that belong together, for example "Baseline" or "After image optimisation".' },
      { sel: '#cmp-rows', title: 'Compare', text: 'Put 2 to 12 batches or phases side by side. A batch is judged against earlier batches of its plan.', optional: true },
      { sel: '#overall', title: 'Overall report', text: 'Every finished batch in a date range, with a side-by-side table of phases.' },
    ] },
    { re: /^\/phases\/(new|\d+)$/, name: 'Phase form', intro: 'Tick the batches that belong to this phase. A batch can be in several phases.', steps: [
      { sel: '#p-name', title: 'Name', text: 'Shown in comparisons and reports.' },
      { sel: '#p-base', title: 'Known-good baseline', text: 'Mark one phase as the baseline. Batch reports are then also judged against it, so a slow decline cannot become the new normal. Needs at least 4 batches measured the same way.' },
      { sel: '#p-rows', title: 'Batches', text: 'Tick the batches. Filter by plan; complete and partial batches only by default.' },
      { sel: '#p-count', title: 'Selected', text: 'How many batches are in the phase.' },
    ] },
    { re: /^\/report\/(batch|phase|overall|compare)\/\w+$/, name: 'Report', intro: 'A report for one batch, a phase, a period or a side-by-side comparison.', steps: [
      { sel: '.page-head .pill', title: 'Verdict', text: 'Overall data quality of what is in the report: Reliable, Needs attention or Unreliable. It is about trust in the data, not about speed.', optional: true },
      { sel: '.page-head .row', title: 'Downloads', text: 'Markdown, JSON or CSV of this exact report.' },
      { sel: '.report', title: 'The report', text: 'Better and Worse are only said when a change beats the normal variation. "Within noise" is not "no change": the line under a table says how big a change could have been seen. "(indicative)" means too few earlier batches to be sure.' },
    ] },
    { re: /^\/settings$/, name: 'Settings', intro: 'Keys, limits, and where things are stored.', steps: [
      { sel: '#s-key', title: 'Google API key', text: 'Needed only for PageSpeed Insights and CrUX. Stored on this computer.' },
      { sel: '#s-chrome', title: 'Chrome path', text: 'Read-only here: set chromePath in data/local-config.json if Chrome is not found.' },
      { sel: '#s-k6', title: 'k6 path', text: 'Read-only here: set k6Path in data/local-config.json if k6 is not on PATH.' },
      { sel: '#s-tz', title: 'Default timezone', text: 'Used for new schedules and for the dates in reports.' },
      { sel: '[data-act="backup"]', title: 'Backup', text: 'Writes a complete, valid copy of the database now. A daily backup is also kept.' },
    ] },
    { re: /^\/guide$/, name: 'Guide', intro: 'The full manual. The tour walks through its sections. On any other page the Tour button explains that page.', steps: [
      { sel: '#g-quick', title: 'Quick start', text: 'Four steps from a new plan to your first report.' },
      { sel: '#g-read', title: 'Reading a result', text: 'What each Data quality label means and what to do about it.' },
      { sel: '#g-verdict', title: 'Reading a verdict', text: 'Within noise, Better, Worse, indicative and Not comparable explained.' },
      { sel: '#g-base', title: 'Baseline', text: 'How a known-good phase stops a slow decline from becoming normal.' },
      { sel: '#g-load', title: 'Load tests', text: 'Valid, Failed and Inconclusive, and which test type to use when.' },
      { sel: '#g-gloss', title: 'Glossary', text: 'Median, CV, P95, LCP, TBT, CLS, phase, CDN and ICC in plain words.' },
    ] },
  ];

  const MANUAL = `
<div class="panel report guide-manual">
<h2 id="g-quick">Quick start</h2>
<ol>
<li><strong>Plans &rarr; New plan.</strong> One page, one device, one network, 5 runs. Save.</li>
<li><strong>Overview &rarr; Run now.</strong> A batch takes a few minutes; progress shows on the Overview.</li>
<li><strong>Open the batch</strong> for its report. Read the Summary and Data quality first.</li>
<li><strong>Run it a few more times</strong> (or turn on a schedule). Comparisons need history: 3 earlier batches for a calibrated verdict, 4 per phase.</li>
</ol>
<h2 id="g-read">Reading a result</h2>
<p>Every figure is a <em>median</em> of the runs, shown with its spread. A rating colour follows Google's thresholds. The <strong>Data quality</strong> label says how far to trust the row:</p>
<div class="table-wrap"><table><thead><tr><th>Label</th><th>Meaning</th><th>What to do</th></tr></thead><tbody>
<tr><td>Reliable</td><td>Enough clean runs with normal variation.</td><td>Trust it.</td></tr>
<tr><td>Low confidence</td><td>Fewer than 3 successful runs.</td><td>Run again or raise runs per test.</td></tr>
<tr><td>Many failures / Retries</td><td>Some audits failed (many: over 20%) or were retried.</td><td>Check the batch's Steps and log.</td></tr>
<tr><td>Unstable</td><td>LCP varies more than 10% between runs.</td><td>Use more runs, and judge by trend, not one batch.</td></tr>
<tr><td>Busy host</td><td>A run happened while this computer was busy (speed 20% off the median).</td><td>Leave the computer idle during batches.</td></tr>
<tr><td>Mixed Lighthouse / Mixed Chrome</td><td>Versions changed inside the period.</td><td>Compare before and after the change separately.</td></tr>
<tr><td>Page moved</td><td>The final address changed (a redirect appeared).</td><td>Check the page is the one you meant.</td></tr>
<tr><td>Outliers / Score varies</td><td>A few extreme runs, or the score swings.</td><td>Read the median, not the max.</td></tr>
</tbody></table></div>
<h2 id="g-verdict">Reading a verdict</h2>
<div class="table-wrap"><table><thead><tr><th>You see</th><th>It means</th></tr></thead><tbody>
<tr><td>Within noise</td><td>The change is not bigger than the normal variation. This is not "no change": the note under the table says how big a change could have been seen.</td></tr>
<tr><td>Better / Worse</td><td>Outside the Expected range <em>and</em> bigger than the metric's minimum meaningful change.</td></tr>
<tr><td>Expected range</td><td>Where this metric normally falls, from the batch-to-batch variation of your own earlier batches (95% prediction interval).</td></tr>
<tr><td>(indicative)</td><td>Fewer than 3 comparable earlier batches: one batch against one can be a coincidence. Never counted in a headline.</td></tr>
<tr><td>(conditions differ)</td><td>Something that can move the numbers differs (Chrome version, machine speed, warm-up). Direction shown, not proof.</td></tr>
<tr><td>Not comparable</td><td>The measurement itself differs (device, throttling, Lighthouse major version). No verdict is given.</td></tr>
<tr><td>Batches needed</td><td>How many batches per side a phase comparison needs to show the minimum change.</td></tr>
</tbody></table></div>
<h2 id="g-base">Baseline</h2>
<p>The rolling reference follows your page, so a slow decline can become its "normal". Mark one phase of known-good batches as the <strong>baseline</strong> (Reports and phases &rarr; phase &rarr; "Use as the known-good baseline", at least 4 batches measured alike). Every batch report then has an <em>Against the baseline</em> section, including a "Gradual decline" note when recent batches have drifted.</p>
<h2 id="g-load">Load tests</h2>
<div class="table-wrap"><table><thead><tr><th>Verdict</th><th>Meaning</th></tr></thead><tbody>
<tr><td>Valid</td><td>The site was measured and every limit held.</td></tr>
<tr><td>Failed</td><td>The site was measured and a limit (response time, errors, checks) was not met, or a breakpoint test stopped the ramp.</td></tr>
<tr><td>Inconclusive</td><td>Something other than the site shaped the result: this computer's CPU was saturated, journeys could not be started, the target rate was not reached, the host refused requests (403/429), or a CDN answered most of them. No capacity figure is given.</td></tr>
</tbody></table></div>
<p>Use <strong>Smoke</strong> first, <strong>Load</strong> regularly, <strong>Constant rate</strong> to check a target throughput, <strong>Breakpoint</strong> to find the limit, and Stress, Spike and Soak only when needed. Only test sites you own or have permission to test.</p>
<h2 id="g-gloss">Glossary</h2>
<div class="table-wrap"><table><thead><tr><th>Term</th><th>Plain meaning</th></tr></thead><tbody>
<tr><td>Median</td><td>The middle value: half the runs were faster, half slower. Not thrown off by one bad run.</td></tr>
<tr><td>CV</td><td>How much runs vary, as a percent of the median. Lower is steadier.</td></tr>
<tr><td>P95</td><td>95% of responses were faster than this.</td></tr>
<tr><td>LCP / TBT / CLS</td><td>Time until the main content shows / time the page was too busy to respond / how much the layout jumps.</td></tr>
<tr><td>Phase</td><td>A named group of batches, such as "before the redesign".</td></tr>
<tr><td>CDN</td><td>A network that serves cached copies of your site from nearby. A load test answered by the CDN measures the CDN, not your server.</td></tr>
<tr><td>ICC</td><td>How much of the variation is shared by all runs in one batch (same machine load, same server state). High means one batch is weak evidence.</td></tr>
</tbody></table></div>
</div>`;

  // ---------- state ----------
  const load = () => { try { return JSON.parse(localStorage.getItem(STORE) || '{}'); } catch { return {}; } };
  const save = (patch) => { try { localStorage.setItem(STORE, JSON.stringify({ ...load(), ...patch })); } catch { /* storage unavailable */ } };
  const st = { open: !!load().open, highlight: load().highlight !== false, steps: [], page: null, tour: -1, tourPages: [], tourAt: 0, moving: 0 };
  // One tour across the pages that need no database id, in menu order. It starts on the page you are on.
  const TOUR = ['/', '/plans', '/plans/new', '/results', '/load', '/load/new', '/reports', '/phases/new', '/settings', '/guide'];

  // ---------- elements ----------
  const el = (tag, attrs = {}, html = '') => { const n = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.innerHTML = html; return n; };
  const btn = el('button', { type: 'button', id: 'guide-btn', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'guide-panel', title: 'Tour (press ?)' }, '<span aria-hidden="true">?</span> Tour');
  const panel = el('section', { id: 'guide-panel', role: 'dialog', 'aria-label': 'Tour', 'aria-modal': 'false', tabindex: '-1', hidden: '' });
  const marks = el('div', { id: 'guide-marks', 'aria-hidden': 'true' });
  const spot = el('div', { id: 'guide-spot', 'aria-hidden': 'true', hidden: '' });
  document.body.append(marks, spot, panel, btn);
  try { if (!localStorage.getItem(STORE + '-seen')) { btn.classList.add('pulse'); localStorage.setItem(STORE + '-seen', '1'); } } catch { /* ignore */ }

  const visible = (n) => n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
  const pathOf = () => (location.hash || '#/').slice(1).split('?')[0];
  const routeNow = () => pathOf() || '/';
  const escText = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  /** Steps of the current page whose element is on screen now. */
  function currentSteps() {
    const page = PAGES.find((p) => p.re.test(pathOf()));
    st.page = page || null;
    if (!page) return [];
    return page.steps.map((s) => ({ ...s, node: document.querySelector(s.sel) })).filter((s) => visible(s.node));
  }

  // ---------- highlight layer ----------
  function clearMarks() {
    marks.innerHTML = '';
    document.querySelectorAll('.guide-hl').forEach((n) => n.classList.remove('guide-hl'));
  }
  function drawMarks() {
    clearMarks();
    if (!st.open || !st.highlight) return;
    st.steps.forEach((s, i) => {
      s.node.classList.add('guide-hl');
      const r = s.node.getBoundingClientRect();
      const b = el('span', { class: 'guide-badge' }, String(i + 1));
      b.style.left = `${Math.min(Math.max(4, r.left + window.scrollX - 10), document.documentElement.clientWidth - 30)}px`; // an element scrolled out of sight inside a table must not widen the page
      b.style.top = `${r.top + window.scrollY - 10}px`;
      marks.append(b);
    });
  }
  function placeSpot() {
    const s = st.tour >= 0 ? st.steps[st.tour] : null;
    if (!s || !st.highlight || !st.open) { spot.hidden = true; return; }
    const r = s.node.getBoundingClientRect(), pad = 6;
    Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
    spot.hidden = false;
  }
  let raf = 0;
  const reflow = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (st.open && st.highlight) { drawMarks(); } placeSpot(); }); };
  window.addEventListener('resize', reflow);
  window.addEventListener('scroll', () => { placeSpot(); }, { passive: true });

  function reveal(i) {
    const s = st.steps[i];
    if (!s) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const top = s.node.getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.22;
    window.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
    setTimeout(placeSpot, reduce ? 0 : 350);
  }

  // ---------- panel ----------
  function render() {
    btn.setAttribute('aria-expanded', String(st.open));
    panel.hidden = !st.open;
    btn.classList.toggle('on', st.open);
    if (!st.open) { clearMarks(); spot.hidden = true; return; }
    const page = st.page;
    const head = `<div class="guide-head"><strong>Tour${page ? `: ${escText(page.name)}` : ''}</strong><span class="guide-close"><button type="button" class="small" data-g="close">Close</button><button type="button" class="guide-x" data-g="close" aria-label="Close tour">&times;</button></span></div>`;
    const sw = `<label class="guide-switch"><input type="checkbox" role="switch" data-g="hl" ${st.highlight ? 'checked' : ''}><span>Highlight <b>${st.highlight ? 'on' : 'off'}</b></span></label>`;
    let body;
    if (st.moving) body = '<p class="muted small">Opening the next page…</p>';
    else if (!page) body = '<p class="muted small">No guide for this page. The full manual covers every screen.</p>';
    else if (st.tour >= 0 && st.steps[st.tour]) {
      const s = st.steps[st.tour], n = st.steps.length, multi = st.tourPages.length > 1, finish = st.tourAt >= st.tourPages.length - 1 && st.tour === n - 1;
      body = `<div class="guide-card"><div class="muted small">Step ${st.tour + 1} of ${n} on ${escText(page.name)}${multi ? ` (page ${st.tourAt + 1} of ${st.tourPages.length})` : ''}</div><h3>${escText(s.title)}</h3><p>${escText(s.text)}</p>
        <div class="guide-nav"><button type="button" class="small" data-g="prev" ${st.tour === 0 && st.tourAt === 0 ? 'disabled' : ''}>Back</button>
        <button type="button" class="small primary" data-g="${finish ? 'end' : 'next'}">${finish ? 'Done' : 'Next'}</button>
        <button type="button" class="small" data-g="end">Stop tour</button></div><p class="muted small">Tip: the &larr; and &rarr; keys go back and next.</p></div>`;
    } else {
      body = `<p class="small">${escText(page.intro)}</p>
        ${st.steps.length ? `<div class="guide-actions"><button type="button" class="small primary" data-g="tour">Start tour</button></div>
        <ol class="guide-list">${st.steps.map((s, i) => `<li><button type="button" data-g="step" data-i="${i}"><span class="guide-n">${i + 1}</span><span><strong>${escText(s.title)}</strong> ${escText(s.text)}</span></button></li>`).join('')}</ol>` : ''}`;
    }
    panel.innerHTML = `${head}<div class="guide-bar">${sw}<a href="#/guide" data-g="manual">Full guide</a></div>${body}`;
    drawMarks();
    placeSpot();
  }
  function setOpen(v, focus = true) {
    st.open = v; save({ open: v });
    if (v) { st.steps = currentSteps(); if (st.tour >= st.steps.length) st.tour = -1; }
    else resetTour();
    render();
    if (focus) (v ? panel : btn).focus({ preventScroll: true });
  }

  function resetTour() { st.tour = -1; st.tourPages = []; st.tourAt = 0; st.moving = 0; }
  function endTour() { resetTour(); render(); }
  /** Starts the tour at step 1 of a page (default: this one) and carries on through the pages after it. */
  function startTour(from) {
    const here = routeNow(), i = TOUR.indexOf(from || here);
    st.open = true; save({ open: true });
    st.tourPages = i >= 0 ? TOUR.slice(i) : [here];
    st.tourAt = 0; st.moving = 0; st.tour = -1;
    if (st.tourPages[0] !== here) { st.moving = 1; location.hash = '#' + st.tourPages[0]; render(); return; }
    st.steps = currentSteps();
    if (!st.steps.length) { render(); return go(1); } // nothing to show here: pass on to the next page
    st.tour = 0; render(); reveal(0);
  }
  /** One step forward (dir 1) or back (-1); at a page's edge it moves to the neighbouring page of the tour. */
  function go(dir) {
    const t = st.tour + dir;
    if (t >= 0 && t < st.steps.length) { st.tour = t; render(); reveal(t); return; }
    const at = st.tourAt + dir;
    if (at < 0) return;
    if (at >= st.tourPages.length) return endTour();
    st.tourAt = at; st.moving = dir; st.tour = -1;
    location.hash = '#' + st.tourPages[at];
    render();
  }
  /** A page of the tour is drawn: show its first (or last) step, or pass over a page with nothing to show. */
  function arrive() {
    st.steps = currentSteps();
    const dir = st.moving;
    if (!st.steps.length) {
      const at = st.tourAt + dir;
      if (at < 0 || at >= st.tourPages.length) return endTour();
      st.tourAt = at; location.hash = '#' + st.tourPages[at]; return;
    }
    st.moving = 0; st.tour = dir > 0 ? 0 : st.steps.length - 1;
    render(); reveal(st.tour);
  }

  btn.addEventListener('click', () => { if (st.steps.length) startTour(); else setOpen(true); });
  panel.addEventListener('click', (e) => {
    const t = e.target.closest('[data-g]');
    if (!t) return;
    const g = t.dataset.g;
    if (g === 'close') return setOpen(false);
    if (g === 'manual') { resetTour(); return; }
    if (g === 'tour') return startTour();
    if (g === 'next') return go(1);
    if (g === 'prev') return go(-1);
    if (g === 'end') return endTour();
    if (g === 'step') { const i = Number(t.dataset.i); if (!st.tourPages.length) st.tourPages = [routeNow()]; st.tour = i; render(); reveal(i); }
  });
  panel.addEventListener('change', (e) => {
    if (e.target.dataset.g === 'hl') { st.highlight = e.target.checked; save({ highlight: st.highlight }); render(); }
  });
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (e.key === 'Escape' && st.open) { setOpen(false); return; }
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && st.open && st.tour >= 0 && !e.ctrlKey && !e.metaKey && !e.altKey
      && !['input', 'textarea', 'select'].includes(tag) && !e.target.isContentEditable) {
      e.preventDefault();
      go(e.key === 'ArrowRight' ? 1 : -1); return;
    }
    if (e.key === '?' && !e.ctrlKey && !e.metaKey && !['input', 'textarea', 'select'].includes(tag) && !e.target.isContentEditable) { e.preventDefault(); setOpen(!st.open); }
  });

  // The router sets data-ready after drawing each page and removes it before the next: re-read the page then.
  new MutationObserver(() => {
    if (!view.dataset.ready) { st.steps = []; if (!st.moving) resetTour(); clearMarks(); spot.hidden = true; return; } // moving: the tour itself is changing page
    if (st.moving) return arrive();
    st.steps = currentSteps();
    if (st.open) render();
  }).observe(view, { attributes: true, attributeFilter: ['data-ready'] });
  if (view.dataset.ready) st.steps = currentSteps();
  if (st.open) { st.steps = currentSteps(); render(); }

  window.PWGuide = { manual: () => MANUAL, pages: PAGES, open: () => setOpen(true, false), startTour, steps: () => currentSteps().map((s) => ({ sel: s.sel, title: s.title })) };
})();
