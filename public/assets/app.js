'use strict';
/* PerfWatch dashboard. Plain JavaScript, no build step. */

const S = { presets: null, settings: null, tz: 'UTC', timers: [], actions: {}, gen: 0 };
const view = document.getElementById('view');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const setHTML = (el, html) => { if (el && el._h !== html) { el.innerHTML = html; el._h = html; } };

// Thrown by GET requests that finish after the user moved to another page, so the old page's
// code stops instead of drawing over the new one.
const STALE = 'Navigated away';
async function api(method, path, body) {
  const gen = S.gen;
  const res = await fetch(path, {
    method,
    headers: { 'x-perfwatch': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const data = await res.json().catch(() => ({}));
  if (method === 'GET' && gen !== S.gen) throw new Error(STALE);
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.details = data.details; throw e; }
  return data;
}

function toast(msg, tone = '') {
  const t = document.createElement('div');
  t.className = `toast ${tone}`;
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), tone === 'bad' ? 7000 : 3500);
}
const fail = (e) => e.message !== STALE && toast(e.details?.length > 1 ? `${e.message} (+${e.details.length - 1} more)` : e.message, 'bad');

function confirmDialog({ title, body, confirm = 'Confirm', danger = false }) {
  const d = $('#dialog');
  d.className = danger ? 'danger' : '';
  d.innerHTML = `<h3>${esc(title)}</h3><p class="muted">${body}</p>
    <div class="form-foot"><button class="${danger ? 'danger solid' : 'primary'}" value="ok">${esc(confirm)}</button><button value="cancel">Cancel</button></div>`;
  return new Promise((resolve) => {
    d.onclick = (e) => { const b = e.target.closest('button'); if (b) { d.close(); resolve(b.value === 'ok'); } };
    d.oncancel = () => resolve(false);
    d.showModal();
    $('button[value="cancel"]', d).focus();
  });
}

function every(ms, fn) {
  let busy = false;
  const id = setInterval(async () => {
    if (busy || document.hidden) return;
    busy = true;
    try { await fn(); } catch { /* keep polling */ } finally { busy = false; }
  }, ms);
  S.timers.push(id);
}
// A debounced call is dropped if the user has moved to another page in the meantime.
const debounce = (fn, ms = 400) => { let t; return (...a) => { clearTimeout(t); const gen = S.gen; t = setTimeout(() => gen === S.gen && fn(...a), ms); }; };

// ---------- formatting ----------
function fmtDate(iso, opts = {}) {
  if (!iso) return '–';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: S.tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...opts }).format(new Date(iso));
  } catch { return iso; }
}
function dur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '–';
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, '0')} s`;
  return `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min`;
}
const between = (a, b) => (a ? ((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000 : null);
function fmtMetric(id, v, field = false) {
  if (v == null || Number.isNaN(v)) return '–';
  const def = (field ? S.presets.fieldMetrics : S.presets.metrics)[id] || {};
  switch (def.unit) {
    case 's': return `${(v / 1000).toFixed(2)} s`;
    case 'ms': return `${Math.round(v)} ms`;
    case 'KB': return v >= 1024 ? `${(v / 1024).toFixed(2)} MB` : `${Math.round(v)} KB`;
    case 'pts': return `${Math.round(v)}`;
    default: return id === 'cls' ? v.toFixed(3) : String(Math.round(v * 100) / 100);
  }
}
const shortUrl = (u) => { try { const x = new URL(u); return x.host + (x.pathname === '/' ? '' : x.pathname); } catch { return u; } };
const deviceLabel = (id) => S.presets.devices[id]?.label || (id?.startsWith('psi-') ? `PSI ${id.slice(4)}` : id);
const networkLabel = (id) => S.presets.networks[id]?.label || id;
const testLabel = (g) => `${shortUrl(g.url)}, ${deviceLabel(g.device)}, ${networkLabel(g.network)}${g.region && !['local', 'google'].includes(g.region) ? `, ${g.region}` : ''}`;

const STATUS = {
  done: ['Complete', 'ok'], partial: ['Partial', 'warn'], failed: ['Failed', 'bad'], interrupted: ['Interrupted', 'bad'],
  skipped: ['Skipped', ''], cancelled: ['Stopped', ''], queued: ['Queued', 'info'], running: ['Running', 'info'], pending: ['Waiting', ''],
};
const pill = (status) => { const [t, c] = STATUS[status] || [status, '']; return `<span class="pill ${c}">${esc(t)}</span>`; };
const RATING = { good: ['Good', 'ok'], ni: ['Needs improvement', 'warn'], poor: ['Poor', 'bad'] };
const ratingPill = (r) => (r ? `<span class="pill ${RATING[r][1]}">${RATING[r][0]}</span>` : '<span class="faint">–</span>');
const VERDICT_TONE = { ok: 'ok', warn: 'warn', bad: 'bad', muted: '' };

// ---------- markdown (reports) ----------
const CELL_PILLS = { Good: 'ok', 'Needs improvement': 'warn', Poor: 'bad', Unreliable: 'bad', 'Needs attention': 'warn', 'No data': '', Passed: 'ok', Failed: 'bad', OK: 'ok', 'Within noise': '', Better: 'ok', Worse: 'bad', 'Better (low confidence)': 'ok', 'Worse (low confidence)': 'warn', 'Better (conditions differ)': 'warn', 'Worse (conditions differ)': 'warn', 'Better (indicative)': 'warn', 'Worse (indicative)': 'warn', 'Not comparable': 'warn',
  done: 'ok', partial: 'warn', failed: 'bad', skipped: '', interrupted: 'bad', cancelled: '' };
function md(src) {
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_(.+?)_(?=[\s.,);:]|$)/g, '$1<em>$2</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>');
  const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  const lines = src.split('\n');
  let out = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^#{1,4} /.test(l)) { const n = l.match(/^#+/)[0].length; out += `<h${n}>${inline(l.slice(n + 1))}</h${n}>`; i++; continue; }
    if (l.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      const td = (c) => (c in CELL_PILLS ? `<td><span class="pill ${CELL_PILLS[c]}">${esc(c === 'done' ? 'Complete' : c === 'cancelled' ? 'Stopped' : c)}</span></td>` : `<td>${inline(c)}</td>`);
      out += `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map(td).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    if (l.startsWith('- ')) {
      out += '<ul>';
      while (i < lines.length && lines[i].startsWith('- ')) out += `<li>${inline(lines[i++].slice(2))}</li>`;
      out += '</ul>';
      continue;
    }
    if (l.trim()) out += `<p>${inline(l)}</p>`;
    i++;
  }
  return `<div class="report">${out}</div>`;
}

// ---------- trend chart (inline SVG, no library) ----------
function chart(points, metricId) {
  const def = S.presets.metrics[metricId];
  const pts = points.filter((p) => p.metrics[metricId]?.median != null);
  if (pts.length < 2) return `<p class="empty">A trend needs at least two batches for this test. ${pts.length ? 'One batch so far.' : ''}</p>`;
  const W = 760, H = 250, L = 64, R = 16, T = 14, B = 34;
  const vals = pts.flatMap((p) => [p.metrics[metricId].min, p.metrics[metricId].max, p.metrics[metricId].median]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  for (const t of [def.good, def.poor]) if (t != null && t <= hi * 1.6 && t >= lo * 0.5) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
  const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1;
  lo = Math.max(0, lo - pad);
  hi += pad;
  const x = (i) => L + (i * (W - L - R)) / (pts.length - 1);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const ticks = [0, 1, 2, 3, 4].map((k) => lo + ((hi - lo) * k) / 4);
  const band = pts.map((p, i) => `${x(i)},${y(p.metrics[metricId].max)}`).join(' ') + ' ' + pts.map((p, i) => `${x(i)},${y(p.metrics[metricId].min)}`).reverse().join(' ');
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.metrics[metricId].median).toFixed(1)}`).join(' ');
  const thr = (v, cls) => (v != null && v >= lo && v <= hi ? `<line class="${cls}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>` : '');
  const labelEvery = Math.ceil(pts.length / 6);
  const tick = (v) => (def.unit === 's' && hi - lo < 600 ? `${Math.round(v)} ms` : fmtMetric(metricId, v));
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(def.label)} median per batch">
    ${ticks.map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${esc(tick(t))}</text>`).join('')}
    ${thr(def.good, 'good')}${thr(def.poor, 'poor')}
    <polygon class="band" points="${band}"/>
    <path class="line" d="${line}"/>
    ${pts.map((p, i) => `<circle class="dot" cx="${x(i)}" cy="${y(p.metrics[metricId].median)}" r="3.5"><title>Batch #${p.batchId}, ${fmtDate(p.at)}: median ${fmtMetric(metricId, p.metrics[metricId].median)} (n=${p.metrics[metricId].n})</title></circle>`).join('')}
    ${pts.map((p, i) => (i % labelEvery === 0 || i === pts.length - 1 ? `<text x="${x(i)}" y="${H - 10}" text-anchor="middle">${esc(fmtDate(p.at, { hour: undefined, minute: undefined }))}</text>` : '')).join('')}
    <line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
  </svg>
  <div class="legend"><span>Median per batch</span><span class="l-band">Range (min to max)</span>${def.good != null ? '<span class="l-good">Good threshold</span><span class="l-poor">Poor threshold</span>' : ''}</div>`;
}

// ---------- router ----------
const routes = [];
const page = (re, fn, nav) => routes.push({ re, fn, nav });

async function render() {
  S.timers.forEach(clearInterval);
  S.timers = [];
  S.actions = {};
  const gen = ++S.gen;
  delete view.dataset.ready;
  const hash = location.hash || '#/';
  const [pathPart, qs] = hash.slice(1).split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  const r = routes.find((x) => x.re.test(pathPart)) || routes[0];
  $$('.nav a').forEach((a) => a.toggleAttribute('aria-current', false));
  const navLink = $(`.nav a[href="#${r.nav}"]`);
  if (navLink) navLink.setAttribute('aria-current', 'page');
  view.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const m = pathPart.match(r.re);
    await r.fn(...(m ? m.slice(1) : []), query);
  } catch (e) {
    if (gen !== S.gen || e.message === STALE) return;
    view.dataset.ready = String(gen);
    if (e.message !== 'Signed out') view.innerHTML = `<div class="notice bad"><strong>This page could not load.</strong> ${esc(e.message)}</div>`;
  }
  if (gen === S.gen) { view.focus({ preventScroll: true }); view.dataset.ready = String(gen); }
}

view.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || !S.actions[el.dataset.act]) return;
  if (el.tagName !== 'INPUT') e.preventDefault();
  Promise.resolve(S.actions[el.dataset.act](el, e)).catch(fail);
});

async function boot() {
  [S.presets, { settings: S.settings }] = await Promise.all([api('GET', '/api/presets'), api('GET', '/api/settings')]);
  S.tz = S.settings.defaultTimezone || 'UTC';
  window.addEventListener('hashchange', render);
  $('#signout').addEventListener('click', async () => { await api('POST', '/api/logout', {}); location.href = '/login'; });
  const side = async () => {
    const st = await api('GET', '/api/status');
    const stalled = st.runner.stalledSec > 0;
    $('#side-status').textContent = stalled ? 'Runner not responding' : st.current ? `Running batch #${st.current.id}` : st.paused ? 'Scheduling paused' : 'Idle';
    const errs = st.errors?.errors24h || 0;
    const badge = $('#side-errors');
    badge.hidden = !errs;
    badge.textContent = `${errs} error${errs === 1 ? '' : 's'} in 24 h`;
    badge.title = errs ? `Last at ${fmtDate(st.errors.lastErrorAt)}. Details are in the PerfWatch terminal output and batch logs.` : '';
  };
  side().catch(() => {});
  setInterval(() => !document.hidden && side().catch(() => {}), 5000);
  render();
}

// =====================================================================
// Live run panel (shared by Overview and the batch page)
// =====================================================================
function tallyHtml(step, progress, attempts) {
  const total = step.runs_total || 0;
  if (!total) return '';
  const mine = attempts.filter((a) => a.step_id === step.id);
  const ticks = [];
  for (let i = 0; i < total; i++) {
    const tries = mine.filter((a) => a.run_index === i);
    const warm = i === 0 && (progress.warmupPlan || !!tries[0]?.warmup);
    let cls = '';
    if (tries.some((a) => a.ok)) cls = 'ok';
    else if (progress.run - 1 === i && step.status === 'running') cls = 'run';
    else if (tries.length) cls = 'fail';
    const label = warm ? 'warm' : String(i + 1 - (progress.warmupPlan ? 1 : 0));
    ticks.push(`<div class="tick ${cls} ${warm ? 'warm' : ''}" title="${warm ? 'Warm-up run (excluded from statistics)' : `Run ${label}`}: ${cls === 'ok' ? 'finished' : cls === 'run' ? 'running' : cls === 'fail' ? 'failed' : 'waiting'}"><i></i>${esc(label)}</div>`);
  }
  return `<div class="tally" aria-label="Runs in this test">${ticks.join('')}</div>`;
}

function liveHtml(c, opts = {}) {
  const p = c.progress || {};
  const steps = c.stepList || [];
  const cur = steps.find((s) => s.id === p.stepId);
  const counted = steps.filter((s) => s.tool !== 'preflight');
  const finished = counted.filter((s) => !['pending', 'running'].includes(s.status)).length;
  let now = '';
  if (cur?.tool === 'lighthouse') {
    const off = p.warmupPlan ? 1 : 0;
    now = `<p class="live-now"><b>${esc(cur.label)}</b><br><span class="muted">${p.warmup ? 'Warm-up run (not counted)' : `Run ${p.run - off} of ${p.of - off}`}${p.attempt ? ', retrying after a failure' : ''}</span></p>${tallyHtml(cur, p, c.attempts || [])}`;
  } else if (cur?.tool === 'k6' && p.k6) {
    const k = p.k6, share = Math.min(100, (k.elapsedSec / k.plannedSec) * 100);
    now = `<p class="live-now"><b>${esc(cur.label)}</b><br><span class="muted">${dur(k.elapsedSec)} of about ${dur(k.plannedSec)}, ${k.vus} virtual users active, ${k.iterations.toLocaleString()} journeys completed</span></p>
      <div class="meter" role="progressbar" aria-valuenow="${Math.round(share)}" aria-valuemin="0" aria-valuemax="100"><div style="width:${share.toFixed(1)}%"></div></div>`;
  } else if (p.label) now = `<p class="live-now"><b>${esc(p.label)}</b></p>`;
  const stalled = opts.stalledSec > 0;
  return `<section class="panel live" aria-live="polite">
    <div class="live-title">
      <div><h2>${c.kind === 'load' ? 'Load test' : 'Batch'} #${c.id}: ${esc(c.name || '')}</h2>
        <p class="muted small">Started ${fmtDate(c.started_at)} (${esc(c.trigger)}), running for ${dur(between(c.started_at))}. Step ${Math.min(finished + 1, counted.length)} of ${counted.length}.</p></div>
      <div class="row">${pill('running')}<button class="danger" data-act="stop" data-id="${c.id}">Stop batch</button></div>
    </div>
    ${stalled ? `<div class="notice bad">This batch has made no progress for ${dur(opts.stalledSec)} longer than its step should ever take. Stop it, or restart PerfWatch: the batch will be marked as interrupted and nothing collected so far is lost.</div>` : ''}
    ${now}
    <ol class="ledger">${steps.map((s) => `<li>${pill(s.status)}<span>${esc(s.label)}</span><span class="runs">${s.tool === 'lighthouse' && s.runs_total ? `${s.runs_done} ok${s.runs_failed ? `, ${s.runs_failed} failed` : ''}` : ''}</span>${s.reason ? `<span class="why">${esc(s.reason)}</span>` : ''}</li>`).join('')}</ol>
    ${c.logs?.length ? `<div class="logbox">${c.logs.slice(-14).map((l) => `<div class="${l.level}"><time>${esc(fmtDate(l.ts, { day: undefined, month: undefined, second: '2-digit' }))}</time>${esc(l.msg)}</div>`).join('')}</div>` : ''}
  </section>`;
}

function stopAction() {
  S.actions.stop = async (el) => {
    const ok = await confirmDialog({ title: `Stop batch #${el.dataset.id}?`, body: 'The current run ends immediately. Everything measured so far is kept and the batch is marked as stopped.', confirm: 'Stop batch', danger: true });
    if (!ok) return;
    await api('POST', `/api/batches/${el.dataset.id}/cancel`, {});
    toast('Stopping. The current run is being ended.');
  };
}

function batchRows(list) {
  if (!list.length) return '<p class="empty">No batches yet.</p>';
  const kind = (b) => (b.trigger === 'import' ? 'Imported' : b.kind === 'load' ? 'Load test' : 'Audit');
  return `<div class="table-wrap"><table><thead><tr><th class="num">#</th><th>Name</th><th>Type</th><th>Started by</th><th>Started</th><th class="num">Duration</th><th class="num">Runs</th><th>Status</th></tr></thead><tbody>
    ${list.map((b) => `<tr class="clickable" data-act="open-batch" data-id="${b.id}" tabindex="0">
      <td class="num">${b.id}</td><td><a href="#/batch/${b.id}">${esc(b.name || '–')}</a>${b.phases?.length ? `<br><span class="faint small">${b.phases.map((p) => esc(p.name)).join(', ')}</span>` : ''}</td>
      <td>${kind(b)}</td><td>${esc(b.trigger)}</td><td>${fmtDate(b.started_at || b.created_at)}</td><td class="num">${b.started_at ? dur(between(b.started_at, b.finished_at)) : '–'}</td>
      <td class="num">${b.runs.ok || b.runs.failed ? `${b.runs.ok}${b.runs.failed ? ` <span class="faint">(${b.runs.failed} failed)</span>` : ''}` : '–'}</td>
      <td>${pill(b.status)}${b.error && b.status !== 'done' ? `<br><span class="faint small">${esc(b.error.slice(0, 90))}</span>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}
const openBatchAction = () => { S.actions['open-batch'] = (el, e) => { if (!e.target.closest('a')) location.hash = `#/batch/${el.dataset.id}`; else location.hash = e.target.closest('a').getAttribute('href'); }; };

// =====================================================================
// Overview
// =====================================================================
page(/^\/?$/, async () => {
  const [plans, profiles] = await Promise.all([api('GET', '/api/plans'), api('GET', '/api/k6profiles')]);
  view.innerHTML = `<div class="page-head"><div><h1>Overview</h1><p>What is running now, what runs next, and how recent batches went.</p></div><div class="row" id="sched"></div></div>
    <div id="live"></div>
    <div class="grid-2"><section class="panel" id="next"></section><section class="panel" id="quick"></section></div>
    <section class="panel"><div class="panel-head"><h2>Recent batches</h2><a href="#/results">See results and trends</a></div><div id="recent"></div></section>`;
  stopAction();
  openBatchAction();
  S.actions.pause = async (el) => { await api('POST', '/api/scheduler', { paused: el.dataset.paused !== '1' }); await draw(); };
  S.actions['run-plan'] = async (el) => { queuedToast(await api('POST', `/api/plans/${el.dataset.id}/run`, {})); await draw(); };
  S.actions['run-load'] = (el) => runLoadAction(el, draw);

  setHTML($('#quick'), `<div class="panel-head"><h2>Run now</h2></div>
    ${plans.length ? `<table><tbody>${plans.map((p) => `<tr><td><strong>${esc(p.name)}</strong><br><span class="faint small">${p.upTo ? 'Up to ' : ''}${p.totalRuns} audits, about ${p.estMin} min. ${esc(p.scheduleText)}</span></td><td class="num"><button class="small" data-act="run-plan" data-id="${p.id}">Run plan</button></td></tr>`).join('')}</tbody></table>`
    : '<p class="empty"><strong>No plans yet.</strong> A plan says which pages, devices and networks to test. <a href="#/plans/new">Create your first plan</a>.</p>'}
    ${profiles.length ? `<h3 style="margin-top:18px">Load tests</h3><table><tbody>${profiles.map((p) => `<tr><td><strong>${esc(p.name)}</strong><br><span class="faint small">${esc(S.presets.k6Types[p.profile.type]?.label)}, peak ${p.summary.peakVUs} users, about ${dur(p.summary.seconds)}</span></td><td class="num"><button class="small" data-act="run-load" data-id="${p.id}" data-name="${esc(p.name)}" data-users="${p.summary.peakVUs}" data-sec="${p.summary.seconds}">Run load test</button></td></tr>`).join('')}</tbody></table>` : ''}`);

  async function draw() {
    const st = await api('GET', '/api/status');
    setHTML($('#sched'), `${st.paused ? '<span class="pill warn">Scheduling paused</span>' : '<span class="pill ok">Scheduling active</span>'}
      <button data-act="pause" data-paused="${st.paused ? 1 : 0}">${st.paused ? 'Resume scheduling' : 'Pause scheduling'}</button>`);
    if (st.current) setHTML($('#live'), liveHtml(st.current, st.runner));
    else setHTML($('#live'), `<section class="panel"><div class="panel-head"><h2>Nothing running</h2></div>
      <p class="muted">${st.nextRuns[0] ? `Next scheduled run: <strong>${esc(st.nextRuns[0].name)}</strong> at ${fmtDate(st.nextRuns[0].at)} (${esc(S.tz)}).` : 'No scheduled runs. Start a plan from Run now, or add a schedule to a plan.'}
      ${st.paused ? ' Scheduling is paused, so scheduled runs will not start until you resume.' : ''}</p></section>`);
    setHTML($('#next'), `<div class="panel-head"><h2>Up next</h2></div>
      ${st.queue.length ? `<h3>Waiting in the queue</h3><table><tbody>${st.queue.map((q) => `<tr><td>#${q.id} ${esc(q.name)}</td><td class="faint small">${esc(q.trigger)}, queued ${fmtDate(q.created_at)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">The queue is empty.</p>'}
      <h3 style="margin-top:14px">Scheduled</h3>
      ${st.nextRuns.length ? `<table><tbody>${st.nextRuns.map((n) => `<tr><td>${esc(n.name)}${n.profileId ? ' <span class="faint small">(load test)</span>' : ''}</td><td class="num">${fmtDate(n.at)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing scheduled.</p>'}
      ${st.skipped?.total ? `<p class="notice warn" style="margin-top:14px">${st.skipped.total} scheduled run${st.skipped.total === 1 ? '' : 's'} skipped in the last 24 hours (${st.skipped.byName.map((x) => `${esc(x.name)}: ${x.n}`).join(', ')}). A batch was still running when its next slot came: shorten the plan or widen its interval.</p>` : ''}`);
    setHTML($('#recent'), batchRows(st.recent));
  }
  await draw();
  every(2000, draw);
}, '/');

async function runLoadAction(el, after) {
  const ok = await confirmDialog({
    title: `Run load test "${el.dataset.name}"?`,
    body: `This sends up to <strong>${esc(el.dataset.users)} virtual users</strong> at your site for about <strong>${esc(dur(Number(el.dataset.sec)))}</strong>. Only test sites you own or have written permission to test. You can stop it at any time from Overview.`,
    confirm: 'Start load test',
  });
  if (!ok) return;
  const r = await api('POST', `/api/k6profiles/${el.dataset.id}/run`, {});
  queuedToast(r);
  if (after) await after();
}
const queuedToast = (r) => toast(r.alreadyQueued ? `Already queued as batch #${r.batchId}. Follow it on Overview.` : `Queued as batch #${r.batchId}. Follow it on Overview.`);

// =====================================================================
// Batch detail
// =====================================================================
page(/^\/batch\/(\d+)$/, async (id) => {
  const [phases, recent] = await Promise.all([api('GET', '/api/phases'), api('GET', '/api/batches?limit=60')]);
  stopAction();
  S.actions.delete = async () => {
    const ok = await confirmDialog({ title: `Delete batch #${id}?`, body: 'Its runs, raw files and report are removed for good and it leaves every phase it belongs to. To keep the data but leave it out of a comparison, remove it from the phase instead.', confirm: 'Delete batch', danger: true });
    if (!ok) return;
    await api('DELETE', `/api/batches/${id}`);
    toast(`Batch #${id} deleted.`);
    location.hash = '#/';
  };
  S.actions['add-phase'] = async () => {
    const pid = $('#phase-pick').value;
    if (!pid) return toast('Choose a phase first.', 'bad');
    await api('POST', `/api/phases/${pid}/add`, { batchId: Number(id) });
    toast('Added. Phase reports include it right away.');
    await draw();
  };
  let wasLive = null;
  async function draw() {
    const d = await api('GET', `/api/batches/${id}`);
    const b = d.batch;
    const live = ['running', 'queued'].includes(b.status);
    if (wasLive === false && !live) return; // finished page is static
    const head = `<div class="page-head"><div><h1>${b.kind === 'load' ? 'Load test' : 'Batch'} #${b.id}: ${esc(b.name || '')}</h1>
      <p>${pill(b.status)} Started ${fmtDate(b.started_at || b.created_at)} by ${esc(b.trigger)}${b.finished_at ? `, took ${dur(between(b.started_at, b.finished_at))}` : ''}.</p></div>
      <div class="row">${live ? '' : `<a class="btn" href="/api/reports/batch/${b.id}?format=md&download=1">Download report</a><a class="btn" href="/api/reports/batch/${b.id}?format=json&download=1">JSON</a><a class="btn" href="/api/reports/batch/${b.id}?format=csv&download=1">CSV</a>`}</div></div>`;
    const sameP = b.plan_id ? recent.filter((x) => x.plan_id === b.plan_id && x.id !== b.id && ['done', 'partial'].includes(x.status)).slice(0, 4).map((x) => x.id) : [];
    if (live) {
      const st = { ...b, stepList: d.stepList, logs: d.logs.slice(-14), progress: b.progress, attempts: d.attempts };
      setHTML(view, head + (b.status === 'queued'
        ? `<section class="panel"><p>This batch is waiting in the queue. It starts as soon as the current batch finishes.</p><button class="danger" data-act="stop" data-id="${b.id}">Cancel batch</button></section>`
        : liveHtml(st, {})));
      wasLive = true;
      return;
    }
    wasLive = false;
    const inPhases = b.phases.map((p) => p.id);
    setHTML(view, `${head}
      ${b.error && b.status !== 'done' ? `<div class="notice ${b.status === 'partial' ? 'warn' : 'bad'}">${esc(b.error)}</div>` : ''}
      ${sameP.length ? `<section class="panel"><div class="row"><span class="muted">Compare this batch with the ${sameP.length} before it from the same plan, side by side.</span><span class="spacer"></span><a class="btn" href="#/report/compare/x?batches=${[...sameP, b.id].join(',')}">Compare with recent batches</a></div></section>` : ''}
      <section class="panel"><div class="panel-head"><h2>Phases</h2></div>
        <div class="row">${b.phases.length ? `In: ${b.phases.map((p) => `<a href="#/report/phase/${p.id}">${esc(p.name)}</a>`).join(', ')}.` : '<span class="muted">Not in any phase.</span>'}
        ${phases.filter((p) => !inPhases.includes(p.id)).length ? `<span class="spacer"></span><select id="phase-pick" style="width:auto"><option value="">Add to phase…</option>${phases.filter((p) => !inPhases.includes(p.id)).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select><button data-act="add-phase">Add</button>` : ''}</div>
      </section>
      <section class="panel">${d.report ? md(d.report.markdown) : '<p class="muted">No report.</p>'}</section>
      <section class="panel"><details><summary><strong>Steps and log</strong> <span class="muted small">(${d.stepList.length} steps, ${d.logs.length} log lines)</span></summary>
        <ol class="ledger">${d.stepList.map((s) => `<li>${pill(s.status)}<span>${esc(s.label)}</span><span class="runs">${s.tool === 'lighthouse' && s.runs_total ? `${s.runs_done} ok${s.runs_failed ? `, ${s.runs_failed} failed` : ''}` : ''}</span>${s.reason ? `<span class="why">${esc(s.reason)}</span>` : ''}</li>`).join('')}</ol>
        <div class="logbox">${d.logs.map((l) => `<div class="${l.level}"><time>${esc(fmtDate(l.ts, { second: '2-digit' }))}</time>${esc(l.msg)}</div>`).join('') || 'No log lines.'}</div>
      </details></section>
      <section class="panel"><div class="panel-head"><h2>Delete this batch</h2></div><p class="muted">Removes the batch, its raw files and its runs from every report.</p><button class="danger" data-act="delete">Delete batch</button></section>`);
  }
  await draw();
  every(2000, async () => { if (wasLive) await draw(); });
}, null);

// ---------- schedule editor, shared by plans and load tests ----------
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const newSchedule = () => ({ enabled: false, mode: 'interval', intervalMin: 60, times: ['09:00'], days: [], timezone: S.tz, missed: 'skip' });
function scheduleFields(sc) {
  const P = S.presets;
  return `<label class="check" style="margin-bottom:12px"><input type="checkbox" id="sched-on" ${sc.enabled ? 'checked' : ''}><span>Run on a schedule</span></label>
      <div class="fields">
        <div class="field"><label for="mode">Repeat</label><select id="mode"><option value="interval" ${sc.mode === 'interval' ? 'selected' : ''}>At a fixed interval</option><option value="times" ${sc.mode === 'times' ? 'selected' : ''}>At set times of day</option></select></div>
        <div class="field" data-mode="interval"><label for="interval">Every</label><select id="interval">${P.intervals.map((m) => `<option value="${m}" ${sc.intervalMin === m ? 'selected' : ''}>${m < 60 ? `${m} minutes` : m === 60 ? 'hour' : m === 1440 ? 'day (at midnight)' : `${m / 60} hours`}</option>`).join('')}</select></div>
        <div class="field" data-mode="times"><label for="times">Times (24-hour)</label><input type="text" id="times" value="${esc(sc.times.join(', '))}" placeholder="09:00, 15:00, 21:00"></div>
        <div class="field"><label for="tz">Timezone</label><input type="text" id="tz" list="tz-list" value="${esc(sc.timezone)}"><datalist id="tz-list">${P.timezones.map((t) => `<option value="${esc(t)}">`).join('')}</datalist></div>
        <div class="field"><label for="missed">If a run was missed (computer off)</label><select id="missed"><option value="skip" ${sc.missed === 'skip' ? 'selected' : ''}>Skip it</option><option value="catch-up" ${sc.missed === 'catch-up' ? 'selected' : ''}>Run the latest missed one at startup</option></select></div>
      </div>
      <div class="field"><label>Days</label><div class="row">${DAY_NAMES.map((d, i) => `<label class="check"><input type="checkbox" name="day" value="${i}" ${!sc.days.length || sc.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div></div>`;
}
// The full list of ticked days is sent; the server stores all seven as "every day" and refuses none.
const readSchedule = (form) => ({
  enabled: $('#sched-on', form).checked, mode: $('#mode', form).value, intervalMin: Number($('#interval', form).value),
  times: $('#times', form).value.split(/[\s,]+/).filter(Boolean), timezone: $('#tz', form).value.trim(), missed: $('#missed', form).value,
  days: $$('input[name="day"]:checked', form).map((x) => Number(x.value)),
});
const scheduleVis = (form) => $$('[data-mode]', form).forEach((el) => { el.hidden = el.dataset.mode !== $('#mode', form).value; });

// =====================================================================
// Plans
// =====================================================================
page(/^\/plans$/, async () => {
  const [plans, cap] = await Promise.all([api('GET', '/api/plans'), api('GET', '/api/capacity')]);
  view.innerHTML = `<div class="page-head"><div><h1>Plans</h1><p>A plan is a set of pages tested on chosen devices and networks, a fixed number of times, on a schedule or on demand.</p></div>
    <a class="btn primary" href="#/plans/new">New plan</a></div>
    <section class="panel">${plans.length ? `<div class="table-wrap"><table><thead><tr><th>Plan</th><th class="num">Audits per batch</th><th>Schedule</th><th>Next run</th><th>Active</th><th></th></tr></thead><tbody>
      ${plans.map((p) => `<tr><td><a href="#/plans/${p.id}"><strong>${esc(p.name)}</strong></a>${p.config.priority && p.config.priority !== 'normal' ? ` <span class="pill ${p.config.priority === 'critical' ? 'warn' : ''}">${esc(p.config.priority)}</span>` : ''}<br><span class="faint small">${p.config.urls.length} page${p.config.urls.length > 1 ? 's' : ''}, ${p.config.devices.length} device${p.config.devices.length > 1 ? 's' : ''}, ${p.config.networks.length} network${p.config.networks.length > 1 ? 's' : ''}, ${p.config.runs} runs each${p.config.crawl?.enabled ? `, discovers up to ${p.config.crawl.maxPages} pages ${p.config.crawl.depth} levels deep` : ''}</span></td>
        <td class="num">${p.upTo ? 'up to ' : ''}${p.totalRuns}<br><span class="faint small">about ${p.estMin} min</span></td><td>${esc(p.scheduleText)}</td><td>${p.nextRun ? fmtDate(p.nextRun) : '–'}</td>
        <td><label class="check"><input type="checkbox" data-act="toggle" data-id="${p.id}" ${p.enabled ? 'checked' : ''}> ${p.enabled ? 'On' : 'Off'}</label></td>
        <td class="num"><div class="row" style="justify-content:flex-end"><button class="small" data-act="run" data-id="${p.id}">Run now</button><a class="btn small" href="#/plans/${p.id}">Edit</a><a class="btn small" href="#/plans/new?from=${p.id}" title="New plan with these settings">Clone</a></div></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="empty"><strong>No plans yet.</strong> A plan says which pages, devices and networks to test, how often, and on what schedule. <a href="#/plans/new">Create your first plan</a>.</p>'}</section>`;
  if (cap.warnings.length) view.insertAdjacentHTML('beforeend', `<section class="panel"><div class="notice warn"><strong>These plans may not keep up with each other (${cap.busyPercent}% of the day is booked).</strong><ul>${cap.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div></section>`);
  S.actions.run = async (el) => queuedToast(await api('POST', `/api/plans/${el.dataset.id}/run`, {}));
  S.actions.toggle = async (el) => { await api('PATCH', `/api/plans/${el.dataset.id}`, { enabled: el.checked }); toast(el.checked ? 'Plan turned on. Its schedule is active.' : 'Plan turned off. It will not run on schedule.'); render(); };
}, '/plans');

page(/^\/plans\/(new|\d+)$/, async (id, q) => {
  const [plans, profiles, set] = await Promise.all([api('GET', '/api/plans'), api('GET', '/api/k6profiles'), api('GET', '/api/settings')]);
  const settings = set.settings;
  const isNew = id === 'new';
  const source = isNew && q.from ? plans.find((p) => String(p.id) === q.from) : null; // "Clone": a new plan prefilled from an existing one
  const plan = source ? { ...source, name: `${source.name} (copy)` } : isNew ? {
    name: '', enabled: true,
    config: { urls: [], devices: ['moto-g-power', 'desktop-1350'], networks: ['slow-4g'], runs: 5, warmup: true, method: 'simulate', regions: ['local'], psi: { enabled: false, strategies: ['mobile'], everyHours: 6 }, crux: { enabled: false }, k6ProfileId: null },
    schedule: newSchedule(),
  } : plans.find((p) => String(p.id) === id);
  if (!plan) throw new Error('Plan not found');
  const c = plan.config, sc = plan.schedule;
  const cr = { enabled: false, depth: 2, maxPages: 20, scope: 'path', ignoreQuery: true, respectRobots: true, exclude: [], ...(c.crawl || {}) };
  const P = S.presets;
  const groups = ['Phone', 'Tablet', 'Desktop'];
  const kbps = (k) => (k >= 1000 ? `${(k / 1000).toFixed(k >= 10000 ? 0 : 1)} Mbps` : `${Math.round(k)} Kbps`);
  view.innerHTML = `<div class="page-head"><div><h1>${isNew ? 'New plan' : esc(plan.name)}</h1><p>Every combination of page, device, network and region becomes one test, run the number of times you choose.</p></div></div>
  <form class="panel" id="plan-form" novalidate>
    <div class="fields"><div class="field" style="grid-column:1/-1"><label for="name">Plan name</label><input type="text" id="name" value="${esc(plan.name)}" placeholder="Home and checkout, mobile"></div></div>
    <div class="field"><label for="urls">Pages to test</label><textarea id="urls" placeholder="https://example.com/&#10;https://example.com/checkout">${esc(c.urls.join('\n'))}</textarea>
      <span class="hint">One full URL per line. Any site can be tested.</span></div>
    <fieldset><legend>Go deeper: discover linked pages</legend>
      <label class="check" style="margin-bottom:12px"><input type="checkbox" id="cr-on" ${cr.enabled ? 'checked' : ''}><span>Also test pages linked from these pages<span class="hint">Before each batch, PerfWatch follows links from the start pages and tests what it finds. New pages are picked up automatically every batch.</span></span></label>
      <div class="fields" data-crawl>
        <div class="field"><label for="cr-depth">Link depth</label><select id="cr-depth">${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => `<option value="${d}" ${cr.depth === d ? 'selected' : ''}>${d} level${d > 1 ? 's' : ''}</option>`).join('')}</select><span class="hint">1 = pages linked from the start page. 2 = pages linked from those, and so on.</span></div>
        <div class="field"><label for="cr-max">Maximum pages</label><input type="number" id="cr-max" min="1" max="200" value="${cr.maxPages}"><span class="hint">Discovery stops here, nearest pages first. Each page is tested on every device and network.</span></div>
        <div class="field"><label for="cr-scope">Stay inside</label><select id="cr-scope"><option value="path" ${cr.scope === 'path' ? 'selected' : ''}>The start page's folder (e.g. /blog/…)</option><option value="site" ${cr.scope === 'site' ? 'selected' : ''}>The whole site (same domain)</option></select></div>
      </div>
      <div class="checks" data-crawl>
        <label class="check"><input type="checkbox" id="cr-query" ${cr.ignoreQuery ? 'checked' : ''}><span>Ignore query strings<span class="hint">Treats /page?sort=new as /page, avoiding endless filter and calendar URLs.</span></span></label>
        <label class="check"><input type="checkbox" id="cr-robots" ${cr.respectRobots ? 'checked' : ''}><span>Respect robots.txt<span class="hint">Skips pages the site asks crawlers not to visit.</span></span></label>
      </div>
      <div class="field" data-crawl style="margin-top:12px"><label for="cr-ex">Skip URLs containing (optional)</label><textarea id="cr-ex" placeholder="/tag/&#10;/wp-admin&#10;logout">${esc(cr.exclude.join('\n'))}</textarea><span class="hint">One per line. PSI and CrUX still use only the start pages, to protect your daily Google budget.</span></div>
    </fieldset>
    <hr class="section-rule">
    <fieldset><legend>Devices</legend><p class="hint" style="margin:-4px 0 10px">Emulated in Chrome: screen size, pixel density, user agent and a CPU slowdown relative to this computer. iPhone and iPad presets are not real Safari.</p>
      <div class="checks">${groups.map((g) => `<div class="group-label">${g}</div>${Object.entries(P.devices).filter(([, d]) => d.group === g).map(([k, d]) => `<label class="check"><input type="checkbox" name="device" value="${k}" ${c.devices.includes(k) ? 'checked' : ''}><span>${esc(d.label)}<span class="hint">${d.width}×${d.height}, ${d.cpu === 1 ? 'no CPU slowdown' : `CPU ${d.cpu}× slower`}</span></span></label>`).join('')}`).join('')}</div></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Networks</legend>
      <div class="checks">${Object.entries(P.networks).map(([k, n]) => `<label class="check"><input type="checkbox" name="network" value="${k}" ${c.networks.includes(k) ? 'checked' : ''}><span>${esc(n.label)}<span class="hint">${k === 'none' ? 'Your real connection, no CPU slowdown' : `${n.rttMs} ms round trip, ${kbps(n.downKbps)} down, ${kbps(n.upKbps)} up`}</span></span></label>`).join('')}</div></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Precision</legend><div class="fields">
      <div class="field"><label for="runs">Runs per test</label><input type="number" id="runs" min="1" max="10" value="${c.runs}"><span class="hint">5 is recommended. Reports use the median.</span></div>
      <div class="field"><label for="method">Throttling</label><select id="method"><option value="simulate" ${c.method === 'simulate' ? 'selected' : ''}>Simulated (most consistent)</option><option value="devtools" ${c.method === 'devtools' ? 'selected' : ''}>Applied in the browser (slower, more realistic)</option></select></div>
      <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="warmup" ${c.warmup ? 'checked' : ''}><span>Add a warm-up run<span class="hint">Runs once first to warm server caches. Stored, but not counted.</span></span></label></div>
    </div></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Regions</legend>
      <div class="checks"><label class="check"><input type="checkbox" name="region" value="local" ${c.regions.includes('local') ? 'checked' : ''}><span>This computer<span class="hint">Your own connection</span></span></label>
      ${settings.regions.map((r) => `<label class="check"><input type="checkbox" name="region" value="${esc(r.id)}" ${c.regions.includes(r.id) ? 'checked' : ''}><span>${esc(r.label)}<span class="hint">Through VPN, exit ${esc(r.country || 'any country')}</span></span></label>`).join('')}</div>
      ${settings.regions.length ? '' : '<p class="hint">Add VPN regions in <a href="#/settings">Settings</a> to test from other countries.</p>'}</fieldset>
    <hr class="section-rule">
    <fieldset><legend>Google data</legend>
      <div class="checks">
        <label class="check"><input type="checkbox" id="psi" ${c.psi.enabled ? 'checked' : ''}><span>PageSpeed Insights<span class="hint">Lighthouse on Google's servers, one call per page and strategy. Counts against your daily budget (${settings.psiDailyBudget}).</span></span></label>
        <label class="check"><input type="checkbox" id="psi-mobile" ${c.psi.strategies.includes('mobile') ? 'checked' : ''}><span>PSI mobile</span></label>
        <label class="check"><input type="checkbox" id="psi-desktop" ${c.psi.strategies.includes('desktop') ? 'checked' : ''}><span>PSI desktop</span></label>
        <label class="check"><span>PSI at most every <input type="number" id="psi-every" min="0" max="168" value="${c.psi.everyHours ?? 0}" style="width:5.5em"> hours<span class="hint">0 asks on every batch. With a frequent plan and a daily budget of ${settings.psiDailyBudget}, PSI would otherwise run only in the first batches after midnight UTC; 6 spreads it through the day. A fresh result from any plan counts.</span></span></label>
        <label class="check"><input type="checkbox" id="probe" ${c.probe?.enabled !== false ? 'checked' : ''}><span>Network path check<span class="hint">DNS, TLS certificate, redirects, compression and CDN cache, plus your origin's own response time. 3 small requests per page.</span></span></label>
        <label class="check"><input type="checkbox" id="crux" ${c.crux.enabled ? 'checked' : ''}><span>Real-user data (CrUX)<span class="hint">Chrome users over the last 28 days. Cached for ${settings.cruxCacheHours} hours.</span></span></label>
      </div>${settings.googleApiKeySet ? '' : '<p class="notice warn">No Google API key is saved. CrUX is skipped and PSI uses a small shared quota. Add a key in <a href="#/settings">Settings</a>.</p>'}</fieldset>
    <hr class="section-rule">
    <fieldset><legend>Load test after the audits</legend><div class="fields"><div class="field"><label for="k6">Load test</label><select id="k6"><option value="">None</option>${profiles.map((p) => `<option value="${p.id}" ${c.k6ProfileId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select><span class="hint">Runs last, alone, from this computer.</span></div></div></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Schedule</legend>
      <div class="field"><label for="priority">Priority</label><select id="priority">${[['critical', 'Critical: runs before waiting normal and low plans'], ['normal', 'Normal'], ['low', 'Low: runs after the others']].map(([v, l]) => `<option value="${v}" ${(c.priority || 'normal') === v ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="hint">Only decides who goes first when several batches are waiting. A batch that is already running is never interrupted.</span></div>
      ${scheduleFields(sc)}
      <label class="check"><input type="checkbox" id="enabled" ${plan.enabled ? 'checked' : ''}><span>Plan is active<span class="hint">Turn off to stop scheduled runs without deleting the plan.</span></span></label>
    </fieldset>
    <div id="summary"></div>
    <div class="form-foot"><button class="primary" type="submit">${isNew ? 'Create plan' : 'Save plan'}</button><a class="btn" href="#/plans">Cancel</a>
      ${isNew ? '' : '<span class="spacer"></span><button type="button" class="danger" data-act="delete">Delete plan</button>'}</div>
  </form>`;

  const form = $('#plan-form');
  const checked = (name) => $$(`input[name="${name}"]:checked`, form).map((x) => x.value);
  const body = () => ({
    name: $('#name').value,
    enabled: $('#enabled').checked,
    config: {
      urls: $('#urls').value.split('\n').map((x) => x.trim()).filter(Boolean),
      devices: checked('device'), networks: checked('network'), regions: checked('region'),
      runs: Number($('#runs').value), warmup: $('#warmup').checked, method: $('#method').value,
      psi: { enabled: $('#psi').checked, strategies: [$('#psi-mobile').checked && 'mobile', $('#psi-desktop').checked && 'desktop'].filter(Boolean), everyHours: Number($('#psi-every').value) || 0 },
      crux: { enabled: $('#crux').checked }, probe: { enabled: $('#probe').checked }, priority: $('#priority').value, k6ProfileId: $('#k6').value ? Number($('#k6').value) : null,
      crawl: { enabled: $('#cr-on').checked, depth: Number($('#cr-depth').value), maxPages: Number($('#cr-max').value), scope: $('#cr-scope').value,
        ignoreQuery: $('#cr-query').checked, respectRobots: $('#cr-robots').checked, exclude: $('#cr-ex').value.split('\n').map((x) => x.trim()).filter(Boolean) },
    },
    schedule: readSchedule(form),
  });
  const modeVis = () => {
    scheduleVis(form);
    $$('[data-crawl]', form).forEach((el) => { el.hidden = !$('#cr-on').checked; });
  };
  const validate = debounce(async () => {
    const b = body(), gen = S.gen;
    const v = await api('POST', '/api/plans/validate', { ...b, id: isNew ? null : Number(id) }).catch(() => null);
    if (!v || gen !== S.gen) return;
    $('#summary').innerHTML = `<div class="notice ${v.errors.length ? 'bad' : v.warnings.length ? 'warn' : ''}">
      <strong>${v.upTo ? `Up to ${v.pages} pages and ${v.totalRuns} audits per batch, up to about ${v.estMin} minutes.` : `${v.totalRuns} audits per batch, about ${v.estMin} minutes.`}</strong> ${esc(v.scheduleText)}${b.schedule.enabled && v.nextRun ? `, next at ${fmtDate(v.nextRun)}` : ''}.
      ${[...v.errors, ...v.warnings].length ? `<ul>${[...v.errors, ...v.warnings].map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>`;
  });
  form.addEventListener('input', () => { modeVis(); validate(); });
  modeVis(); validate();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api(isNew ? 'POST' : 'PUT', isNew ? '/api/plans' : `/api/plans/${id}`, body());
      toast(isNew ? 'Plan created.' : 'Plan saved.');
      location.hash = '#/plans';
      if (r.warnings?.length) setTimeout(() => toast(r.warnings[0]), 400);
    } catch (err) { fail(err); }
  });
  S.actions.delete = async () => {
    const ok = await confirmDialog({ title: `Delete plan "${plan.name}"?`, body: 'The plan and its schedule are removed. Batches it already ran, and their reports, are kept.', confirm: 'Delete plan', danger: true });
    if (!ok) return;
    await api('DELETE', `/api/plans/${id}`);
    toast('Plan deleted. Its past batches are kept.');
    location.hash = '#/plans';
  };
}, '/plans');

// =====================================================================
// Results
// =====================================================================
page(/^\/results$/, async (q) => {
  const query = { days: '30', tool: 'lighthouse', metric: 'lcp', ...q };
  const params = new URLSearchParams(Object.entries(query).filter(([k, v]) => v && !['metric', 'test'].includes(k)));
  const r = await api('GET', `/api/results?${params}`);
  const M = S.presets.metrics;
  const sel = (name, label, values, labelFn = (x) => x, all = 'All') => `<div class="field"><label for="f-${name}">${label}</label><select id="f-${name}" data-filter="${name}"><option value="">${all}</option>${values.map((v) => `<option value="${esc(v)}" ${query[name] === v ? 'selected' : ''}>${esc(labelFn(v))}</option>`).join('')}</select></div>`;
  const selected = r.groups.find((g) => g.key === query.test) || r.groups[0];
  const trend = selected ? r.trend[selected.key] || [] : [];
  const vt = r.verdict;
  const planName = (v) => r.options.plans.find((p) => String(p.id) === v)?.name || `Plan #${v}`;
  view.innerHTML = `<div class="page-head"><div><h1>Results</h1><p>Medians across batches, with the spread and number of runs behind every figure. Pick a site or a plan to see it alone; two plans that test the same page share a row until you do.</p></div></div>
  <section class="panel"><div class="fields">
    <div class="field"><label for="f-days">Period</label><select id="f-days" data-filter="days">${[[7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days'], [365, 'Last year'], [3650, 'Everything']].map(([v, l]) => `<option value="${v}" ${String(query.days) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    <div class="field"><label for="f-tool">Source</label><select id="f-tool" data-filter="tool"><option value="lighthouse" ${query.tool === 'lighthouse' ? 'selected' : ''}>Lighthouse on this computer</option><option value="psi" ${query.tool === 'psi' ? 'selected' : ''}>PageSpeed Insights</option></select></div>
    ${sel('site', 'Site', r.options.sites, (x) => x.replace(/^https?:\/\//, ''), 'All sites')}${sel('plan', 'Plan', r.options.plans.map((p) => String(p.id)), planName, 'All plans')}
    ${sel('url', 'Page', r.options.urls, shortUrl, 'All pages')}${sel('device', 'Device', r.options.devices, deviceLabel, 'All devices')}${sel('network', 'Network', r.options.networks, networkLabel, 'All networks')}${sel('region', 'Region', r.options.regions, (x) => x, 'All regions')}
  </div></section>
  ${!r.groups.length ? '<section class="panel"><p class="empty"><strong>No results for these filters.</strong> Run a plan, or widen the period.</p></section>' : `
  <section class="panel"><div class="panel-head"><div><h2>Tests</h2><p class="muted small">Select a test to see its trend. Overall: <span class="pill ${VERDICT_TONE[vt.tone]}">${esc(vt.label)}</span> ${esc(vt.reason)}</p></div></div>
    <div class="table-wrap"><table class="tests"><thead><tr><th>Test</th><th class="num">Runs (n)</th><th class="num">Score</th><th class="num">LCP</th><th class="num">TBT</th><th class="num">CLS</th><th>Data quality</th></tr></thead><tbody>
    ${r.groups.map((g) => `<tr class="clickable ${g.key === selected.key ? 'selected' : ''}" data-act="pick" data-key="${esc(g.key)}" tabindex="0">
      <td>${esc(testLabel(g))}</td><td class="num">${g.n}${g.failed ? ` <span class="faint">(${g.failed} failed)</span>` : ''}</td>
      <td class="num">${fmtMetric('score', g.metrics.score.median)}</td>
      ${['lcp', 'tbt', 'cls'].map((m) => `<td class="num">${fmtMetric(m, g.metrics[m].median)} ${ratingPill(g.metrics[m].rating)}</td>`).join('')}
      <td><div class="flags">${g.flags.length ? g.flags.map((f) => `<span class="pill ${f.level === 'bad' ? 'bad' : 'warn'}" title="${esc(f.text)}">${esc(f.short || f.text)}</span>`).join('') : '<span class="pill ok">Reliable</span>'}</div></td></tr>`).join('')}
    </tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h2>${esc(testLabel(selected))}</h2><p class="muted small">${selected.batches} batch${selected.batches === 1 ? '' : 'es'}, ${selected.n} successful runs. Each point is one batch's median.</p></div>
    <div class="field" style="margin:0;min-width:220px"><label for="f-metric">Metric</label><select id="f-metric" data-filter="metric">${S.presets.coreMetrics.map((m) => `<option value="${m}" ${query.metric === m ? 'selected' : ''}>${esc(M[m].label)}</option>`).join('')}</select></div></div>
    ${chart(trend, query.metric)}
    <h3 style="margin:22px 0 10px">All metrics for this test</h3>
    <div class="table-wrap"><table><thead><tr><th>Metric</th><th class="num">Median</th><th class="num">Min</th><th class="num">Max</th><th class="num">Std dev</th><th class="num">CV</th><th class="num">P95</th><th class="num">n</th><th>Rating</th></tr></thead><tbody>
    ${Object.keys(M).map((m) => { const x = selected.metrics[m]; return `<tr><td>${esc(M[m].label)}</td><td class="num"><strong>${fmtMetric(m, x.median)}</strong></td><td class="num">${fmtMetric(m, x.min)}</td><td class="num">${fmtMetric(m, x.max)}</td><td class="num">${x.n > 1 ? fmtMetric(m, x.std) : '–'}</td><td class="num">${x.n > 1 ? `${x.cv.toFixed(1)}%` : '–'}</td><td class="num">${x.p95 != null ? fmtMetric(m, x.p95) : '<span class="faint" title="Shown from 20 runs upward">n&lt;20</span>'}</td><td class="num">${x.n ?? 0}</td><td>${ratingPill(x.rating)}</td></tr>`; }).join('')}
    </tbody></table></div>
    ${selected.flags.length ? `<div class="notice warn"><ul>${selected.flags.map((f) => `<li>${esc(f.text)}</li>`).join('')}</ul></div>` : ''}
  </section>`}
  <section class="panel"><div class="panel-head"><div><h2>Real users (CrUX)</h2><p class="muted small">75th percentile over Google's 28-day window. Field data is shown as reported, never averaged with lab data.</p></div></div>
    ${r.field.length ? r.field.map((f) => `<h3 style="margin:12px 0 8px">${esc(shortUrl(f.url))}, ${esc(f.formFactor.toLowerCase())} <span class="faint small">(${esc(f.level)} level${f.period ? `, ${esc(f.period.from)} to ${esc(f.period.to)}` : ''})</span></h3>
      <div class="table-wrap"><table><thead><tr><th>Metric</th><th class="num">p75</th><th class="num">Good experiences</th><th>Rating</th></tr></thead><tbody>
      ${Object.entries(f.field).map(([k, x]) => `<tr><td>${esc(S.presets.fieldMetrics[k].label)}</td><td class="num">${fmtMetric(k, x.p75, true)}</td><td class="num">${x.good != null ? `${(x.good * 100).toFixed(1)}%` : '–'}</td><td>${ratingPill(x.rating)}</td></tr>`).join('')}
      </tbody></table></div>`).join('') : '<p class="empty">No real-user data in this period. Turn on CrUX in a plan and add a Google API key in Settings. Low-traffic pages may have no data at all.</p>'}
  </section>`;
  const go = (patch) => { const next = { ...query, ...patch }; location.hash = `#/results?${new URLSearchParams(Object.entries(next).filter(([, v]) => v))}`; };
  $$('[data-filter]').forEach((el) => el.addEventListener('change', () => go({ [el.dataset.filter]: el.value, ...(el.dataset.filter !== 'metric' ? { test: '' } : {}) })));
  S.actions.pick = (el) => go({ test: el.dataset.key });
}, '/results');

// =====================================================================
// Load tests (k6)
// =====================================================================
page(/^\/load$/, async () => {
  const [profiles, batches] = await Promise.all([api('GET', '/api/k6profiles'), api('GET', '/api/batches?kind=load&limit=30')]);
  view.innerHTML = `<div class="page-head"><div><h1>Load tests</h1><p>k6 sends many simulated users through a journey of requests and reports response times, errors and limits. Only test sites you own.</p></div>
    <a class="btn primary" href="#/load/new">New load test</a></div>
  <section class="panel">${profiles.length ? `<div class="table-wrap"><table><thead><tr><th>Load test</th><th>Type</th><th class="num">Peak users</th><th class="num">Duration</th><th class="num">Peak requests/s</th><th>Limits</th><th>Schedule</th><th>Next run</th><th></th></tr></thead><tbody>
    ${profiles.map((p) => `<tr><td><a href="#/load/${p.id}"><strong>${esc(p.name)}</strong></a><br><span class="faint small">${p.profile.journey.length} request${p.profile.journey.length > 1 ? 's' : ''} per journey, ${esc(shortUrl(p.profile.journey[0]?.url || ''))}</span></td>
      <td>${esc(S.presets.k6Types[p.profile.type]?.label)}</td><td class="num">${p.summary.peakVUs}</td><td class="num">${dur(p.summary.seconds)}</td><td class="num">${p.summary.peakRps ? Math.round(p.summary.peakRps) : 'depends on speed'}</td>
      <td>${p.errors.length ? `<span class="pill bad" title="${esc(p.errors.join(' '))}">Not ready</span>` : '<span class="pill ok">Within limits</span>'}</td>
      <td>${esc(p.scheduleText)}</td><td>${p.nextRun ? fmtDate(p.nextRun) : '–'}</td>
      <td class="num"><div class="row" style="justify-content:flex-end"><button class="small" data-act="run-load" data-id="${p.id}" data-name="${esc(p.name)}" data-users="${p.summary.peakVUs}" data-sec="${p.summary.seconds}" ${p.errors.length ? 'disabled' : ''}>Run</button><a class="btn small" href="#/load/${p.id}">Edit</a><a class="btn small" href="#/load/new?from=${p.id}" title="New load test with these settings">Clone</a></div></td></tr>`).join('')}
  </tbody></table></div>` : '<p class="empty"><strong>No load tests yet.</strong> Start with a Smoke test to check the journey works, then build up to Load and Stress.</p>'}</section>
  <section class="panel"><div class="panel-head"><h2>Recent load test runs</h2></div>${batchRows(batches)}</section>`;
  S.actions['run-load'] = (el) => runLoadAction(el);
  openBatchAction();
}, '/load');

page(/^\/load\/(new|\d+)$/, async (id, q) => {
  const profiles = await api('GET', '/api/k6profiles');
  const isNew = id === 'new';
  const source = isNew && q.from ? profiles.find((p) => String(p.id) === q.from) : null; // "Clone"
  const rec = source ? { ...source, name: `${source.name} (copy)` } : isNew ? { name: '', schedule: newSchedule(), profile: { type: 'smoke', vus: 10, durationMin: 5, rampUpMin: 1, targetRps: 10, startRps: 1, maxRps: 100, thinkMin: 1, thinkMax: 3, p95Ms: 800, p99Ms: 1500, errorPct: 1, checksPct: 99, minRpsPct: 95, abortOnFail: false, timeoutSec: 30, headers: {}, journey: [{ name: 'Home', method: 'GET', url: '', expectStatus: 200, expectText: '', body: '' }] } }
    : profiles.find((p) => String(p.id) === id);
  if (!rec) throw new Error('Load test not found');
  const p = { minRpsPct: 95, ...rec.profile }, sc = rec.schedule || newSchedule();
  const T = S.presets.k6Types;
  const num = (key, label, hint, types, step = 'any') => `<div class="field" ${types ? `data-types="${types}"` : ''}><label for="k-${key}">${label}</label><input type="number" id="k-${key}" step="${step}" min="0" value="${esc(p[key])}">${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;
  const stepRow = (st, i) => `<div class="journey-row" data-row="${i}">
    <div><label>Step name</label><input type="text" data-k="name" value="${esc(st.name)}"></div>
    <div><label>Method</label><select data-k="method">${['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((m) => `<option ${st.method === m ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
    <div><label>URL</label><input type="url" data-k="url" value="${esc(st.url)}" placeholder="https://example.com/"></div>
    <div><label>Expected status</label><input type="number" data-k="expectStatus" value="${esc(st.expectStatus)}"></div>
    <div><label>Page must contain (optional)</label><input type="text" data-k="expectText" value="${esc(st.expectText || '')}"></div>
    <div><button type="button" class="small" data-act="del-step" data-i="${i}" aria-label="Remove step ${i + 1}">Remove</button></div>
    <details ${st.body ? 'open' : ''}><summary>Request body (for POST, PUT, PATCH)</summary><textarea data-k="body" placeholder='{"email":"test@example.com"}'>${esc(st.body || '')}</textarea></details>
  </div>`;
  view.innerHTML = `<div class="page-head"><div><h1>${isNew ? 'New load test' : esc(rec.name)}</h1><p>Each simulated user walks through the journey below, pausing between steps like a real visitor.</p></div></div>
  <form class="panel" id="k6-form" novalidate>
    <div class="fields"><div class="field"><label for="k-name">Name</label><input type="text" id="k-name" value="${esc(rec.name)}" placeholder="Checkout under peak traffic"></div>
      <div class="field"><label for="k-type">Test type</label><select id="k-type">${Object.entries(T).map(([k, t]) => `<option value="${k}" ${p.type === k ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></div></div>
    <p class="notice" id="type-help"></p>
    <fieldset><legend>Traffic</legend><div class="fields">
      <div class="field" data-types="load,stress,spike,soak"><label for="k-vus">Virtual users</label><input type="number" id="k-vus" min="1" value="${esc(p.vus)}"><span class="hint" id="vus-hint">Users at peak. Stress goes up to twice this.</span></div>
      <div class="field" data-types="constant-rate,breakpoint"><label for="k-vus2">Maximum users</label><input type="number" id="k-vus2" min="1" value="${esc(p.vus)}"><span class="hint">Upper limit k6 may start to keep the rate.</span></div>
      ${num('durationMin', 'Hold duration (minutes)', 'Time at full load. Ramps are added on top.', 'load,stress,spike,soak,constant-rate,breakpoint')}
      ${num('rampUpMin', 'Ramp-up (minutes)', '', 'load')}
      ${num('targetRps', 'Journeys per second', 'Started every second, whatever the response time.', 'constant-rate')}
      ${num('startRps', 'Start at (journeys/s)', '', 'breakpoint')}
      ${num('maxRps', 'Raise to (journeys/s)', 'Stops early once a limit fails.', 'breakpoint')}
      ${num('thinkMin', 'Pause between steps, min (s)', '', 'smoke,load,stress,spike,soak')}
      ${num('thinkMax', 'Pause between steps, max (s)', '', 'smoke,load,stress,spike,soak')}
    </div></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Journey</legend><div id="journey">${p.journey.map(stepRow).join('')}</div>
      <button type="button" class="small" data-act="add-step" style="margin-top:10px">Add step</button></fieldset>
    <hr class="section-rule">
    <fieldset><legend>Pass limits</legend><div class="fields">
      ${num('p95Ms', '95% of responses faster than (ms)', '')}${num('p99Ms', '99% of responses faster than (ms)', '')}
      ${num('errorPct', 'Failed requests below (%)', '')}${num('checksPct', 'Checks passing at least (%)', '')}
      ${num('timeoutSec', 'Request timeout (s)', '')}${num('minRpsPct', 'Target rate reached at least (%)', 'Below this the result is inconclusive: this computer could not offer the load.', 'constant-rate')}
      <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="k-abort" ${p.abortOnFail ? 'checked' : ''}><span>Stop early if a limit fails<span class="hint">Always on for Breakpoint.</span></span></label></div>
    </div></fieldset>
    <div class="field"><label for="k-headers">Extra headers (optional)</label><textarea id="k-headers" placeholder="Authorization: Bearer test-token&#10;Accept-Language: en">${esc(Object.entries(p.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n'))}</textarea><span class="hint">One per line, as Name: value. Stored in the database in plain text, so use test credentials only.</span></div>
    <label class="check" style="margin:6px 0 14px"><input type="checkbox" id="k-perm" ${p.permission ? 'checked' : ''}><span><strong>I own these sites or have permission to load test them</strong><span class="hint">Load tests send heavy traffic. Running one against a site without permission can take it down and may be illegal. Required before the test can be saved or run.</span></span></label>
    <hr class="section-rule">
    <fieldset><legend>Schedule</legend>
      ${scheduleFields(sc)}
      <p class="hint">A scheduled load test runs on its own, without a plan, and sends this traffic unattended. Keep it small, and only against sites you own.</p>
    </fieldset>
    <div id="k-summary"></div>
    <div class="form-foot"><button class="primary" type="submit">${isNew ? 'Create load test' : 'Save load test'}</button><a class="btn" href="#/load">Cancel</a>${isNew ? '' : '<span class="spacer"></span><button type="button" class="danger" data-act="delete">Delete load test</button>'}</div>
  </form>`;

  const form = $('#k6-form');
  const readSteps = () => $$('.journey-row', form).map((row) => Object.fromEntries($$('[data-k]', row).map((el) => [el.dataset.k, el.dataset.k === 'expectStatus' ? Number(el.value) : el.value])));
  const body = () => {
    const type = $('#k-type').value;
    const headers = {};
    for (const line of $('#k-headers').value.split('\n')) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    const n = (k) => Number($(`#k-${k}`).value);
    return { name: $('#k-name').value, schedule: readSchedule(form), profile: { type, vus: ['constant-rate', 'breakpoint'].includes(type) ? n('vus2') : n('vus'), durationMin: n('durationMin'), rampUpMin: n('rampUpMin'), targetRps: n('targetRps'), startRps: n('startRps'), maxRps: n('maxRps'), thinkMin: n('thinkMin'), thinkMax: n('thinkMax'), p95Ms: n('p95Ms'), p99Ms: n('p99Ms'), errorPct: n('errorPct'), checksPct: n('checksPct'), minRpsPct: n('minRpsPct'), timeoutSec: n('timeoutSec'), abortOnFail: $('#k-abort').checked, permission: $('#k-perm').checked, headers, journey: readSteps() } };
  };
  const typeVis = () => {
    const t = $('#k-type').value;
    $('#type-help').textContent = T[t].help;
    $$('[data-types]', form).forEach((el) => { el.hidden = !el.dataset.types.split(',').includes(t); });
    $('#vus-hint').textContent = t === 'stress' ? 'Target users. Stress steps through 50%, 100%, 150% and 200% of this.' : t === 'spike' ? 'Users at the top of the spike. The baseline is 10% of this.' : 'Users at full load.';
    scheduleVis(form);
  };
  const validate = debounce(async () => {
    const b = body(), gen = S.gen;
    const v = await api('POST', '/api/k6profiles/validate', { profile: b.profile, schedule: b.schedule }).catch(() => null);
    if (!v || gen !== S.gen) return;
    $('#k-summary').innerHTML = `<div class="notice ${v.errors.length ? 'bad' : v.warnings?.length ? 'warn' : ''}"><strong>Peaks at ${v.summary.peakVUs} users for about ${dur(v.summary.seconds)}${v.summary.peakRps ? `, up to ${Math.round(v.summary.peakRps)} requests per second` : ''}.</strong>
      ${esc(v.scheduleText)}${b.schedule.enabled && v.nextRun ? `, next at ${fmtDate(v.nextRun)}` : ''}.
      ${[...v.errors, ...(v.warnings || [])].length ? `<ul>${[...v.errors, ...(v.warnings || [])].map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ' Within your safety limits.'}</div>`;
  });
  form.addEventListener('input', () => { typeVis(); validate(); });
  typeVis(); validate();
  S.actions['add-step'] = () => { const steps = readSteps(); steps.push({ name: `Step ${steps.length + 1}`, method: 'GET', url: steps[steps.length - 1]?.url || '', expectStatus: 200, expectText: '', body: '' }); $('#journey').innerHTML = steps.map(stepRow).join(''); validate(); };
  S.actions['del-step'] = (el) => { const steps = readSteps(); if (steps.length < 2) return toast('A journey needs at least one step.', 'bad'); steps.splice(Number(el.dataset.i), 1); $('#journey').innerHTML = steps.map(stepRow).join(''); validate(); };
  S.actions.delete = async () => {
    const ok = await confirmDialog({ title: `Delete load test "${rec.name}"?`, body: 'The settings are removed. Past runs and their reports are kept.', confirm: 'Delete load test', danger: true });
    if (!ok) return;
    await api('DELETE', `/api/k6profiles/${id}`);
    toast('Load test deleted.');
    location.hash = '#/load';
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api(isNew ? 'POST' : 'PUT', isNew ? '/api/k6profiles' : `/api/k6profiles/${id}`, body()); toast(isNew ? 'Load test created.' : 'Load test saved.'); location.hash = '#/load'; } catch (err) { fail(err); }
  });
}, '/load');

// =====================================================================
// Reports and phases
// =====================================================================
page(/^\/reports$/, async () => {
  const [phases, batches, plans] = await Promise.all([api('GET', '/api/phases'), api('GET', '/api/batches?limit=300'), api('GET', '/api/plans')]);
  const usable = batches.filter((b) => ['done', 'partial'].includes(b.status) && b.kind !== 'load');
  const sites = [...new Set(plans.flatMap((p) => p.config.urls).map((u) => { try { return new URL(u).origin; } catch { return null; } }).filter(Boolean))].sort();
  const today = new Date().toISOString().slice(0, 10);
  const monthAgo = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
  view.innerHTML = `<div class="page-head"><div><h1>Reports and phases</h1><p>A phase is a named group of batches, such as "Before the redesign". Change which batches belong to a phase at any time; reports are recalculated from the raw runs instantly, without re-testing.</p></div>
    <a class="btn primary" href="#/phases/new">New phase</a></div>
  <section class="panel"><div class="panel-head"><h2>Phases</h2></div>
    ${phases.length ? `<div class="table-wrap"><table><thead><tr><th>Phase</th><th class="num">Batches</th><th>Covers</th><th></th></tr></thead><tbody>
    ${phases.map((p) => `<tr><td><strong>${esc(p.name)}</strong>${p.is_baseline ? ' <span class="pill ok">Baseline</span>' : ''}${p.description ? `<br><span class="faint small">${esc(p.description)}</span>` : ''}</td><td class="num">${p.batchIds.length}</td>
      <td>${p.from ? `${fmtDate(p.from, { hour: undefined, minute: undefined })} to ${fmtDate(p.to, { hour: undefined, minute: undefined })}` : '–'}</td>
      <td class="num"><div class="row" style="justify-content:flex-end"><a class="btn small" href="#/report/phase/${p.id}">Open report</a><a class="btn small" href="#/phases/${p.id}">Edit</a></div></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="empty"><strong>No phases yet.</strong> Create at least two, for example "Baseline" and "After image optimisation", to compare them.</p>'}
  </section>
  <section class="panel"><div class="panel-head"><div><h2>Compare</h2><p class="muted small">Put 2 to 12 batches or phases side by side. Every test that appears in at least two of them gets a row per metric, with the best value marked and the change from first to last.</p></div></div>
    <div class="row" style="margin-bottom:12px">
      <label class="check"><input type="radio" name="cmp-mode" value="batches" checked> Batches</label>
      <label class="check"><input type="radio" name="cmp-mode" value="phases" ${phases.length >= 2 ? '' : 'disabled'}> Phases${phases.length >= 2 ? '' : ' (needs two)'}</label>
      <select id="cmp-plan" style="width:auto"><option value="">All plans</option>${plans.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <button type="button" class="small" data-act="cmp-last5">Pick the latest 5</button>
      <span class="spacer"></span><span class="muted small" id="cmp-count">0 selected</span>
      <button class="primary" data-act="compare">Compare selected</button>
    </div>
    <div class="table-wrap" style="max-height:360px;overflow:auto"><table><tbody id="cmp-rows"></tbody></table></div>
  </section>
  <section class="panel"><div class="panel-head"><div><h2>Overall report</h2><p class="muted small">Every finished batch in a date range, plus a side-by-side table of all phases.</p></div></div>
    <form class="row" id="overall"><div class="field" style="margin:0"><label for="from">From</label><input type="date" id="from" value="${monthAgo}"></div>
      <div class="field" style="margin:0"><label for="to">To</label><input type="date" id="to" value="${today}"></div>
      <div class="field" style="margin:0"><label for="ov-site">Site</label><select id="ov-site"><option value="">All sites</option>${sites.map((s) => `<option value="${esc(s)}">${esc(s.replace(/^https?:\/\//, ''))}</option>`).join('')}</select></div>
      <div class="field" style="margin:0"><label for="ov-plan">Plan</label><select id="ov-plan"><option value="">All plans</option>${plans.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div>
      <div class="field" style="margin:0"><label>&nbsp;</label><button class="primary" type="submit">Open overall report</button></div></form>
  </section>
  <section class="panel"><div class="panel-head"><div><h2>Import results from a remote agent</h2><p class="muted small">Bundles made by the GitHub Actions agent or a free cloud machine. Importing the same bundle twice is ignored.</p></div></div>
    <div class="row"><input type="file" id="bundle" accept=".json,application/json" multiple style="max-width:340px"><button data-act="import">Import</button></div>
  </section>`;
  const picked = new Set();
  const mode = () => $('input[name="cmp-mode"]:checked').value;
  const cmpRows = () => {
    const plan = $('#cmp-plan').value;
    $('#cmp-plan').hidden = mode() === 'phases';
    const list = mode() === 'phases'
      ? phases.map((p) => ({ id: p.id, title: p.name, sub: `${p.batchIds.length} batches` }))
      : usable.filter((b) => !plan || String(b.plan_id) === plan).map((b) => ({ id: b.id, title: `#${b.id} ${b.name || ''}`, sub: `${fmtDate(b.started_at || b.created_at)}, ${b.runs.ok} runs`, status: b.status }));
    $('#cmp-rows').innerHTML = list.map((x) => `<tr><td style="width:36px"><input type="checkbox" data-cid="${x.id}" ${picked.has(x.id) ? 'checked' : ''} aria-label="${esc(x.title)}"></td><td>${esc(x.title)}</td><td class="faint">${esc(x.sub)}</td><td>${x.status ? pill(x.status) : ''}</td></tr>`).join('') || '<tr><td class="muted">Nothing to compare yet.</td></tr>';
    $('#cmp-count').textContent = `${picked.size} selected`;
    return list;
  };
  $$('input[name="cmp-mode"]').forEach((r) => r.addEventListener('change', () => { picked.clear(); cmpRows(); }));
  $('#cmp-plan').addEventListener('change', cmpRows);
  $('#cmp-rows').addEventListener('change', (e) => {
    const id = Number(e.target.dataset.cid);
    if (e.target.checked) { if (picked.size >= 12) { e.target.checked = false; return toast('Compare at most 12 at once.', 'bad'); } picked.add(id); } else picked.delete(id);
    $('#cmp-count').textContent = `${picked.size} selected`;
  });
  S.actions['cmp-last5'] = () => { picked.clear(); cmpRows().slice(0, 5).forEach((x) => picked.add(x.id)); cmpRows(); };
  S.actions.compare = () => {
    if (picked.size < 2) return toast('Select at least two to compare.', 'bad');
    location.hash = `#/report/compare/x?${mode()}=${[...picked].join(',')}`;
  };
  cmpRows();
  $('#overall').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = new URLSearchParams({ from: $('#from').value, to: $('#to').value });
    if ($('#ov-site').value) q.set('site', $('#ov-site').value);
    if ($('#ov-plan').value) q.set('plan', $('#ov-plan').value);
    location.hash = `#/report/overall/all?${q}`;
  });
  S.actions.import = async () => {
    const files = [...$('#bundle').files];
    if (!files.length) return toast('Choose one or more bundle files first.', 'bad');
    for (const f of files) {
      try {
        const r = await api('POST', '/api/import', JSON.parse(await f.text()));
        toast(r.duplicate ? `${f.name}: already imported as batch #${r.id}.` : `${f.name}: imported as batch #${r.id} with ${r.measurements} measurements.`);
      } catch (e) { toast(`${f.name}: ${e.message}`, 'bad'); }
    }
  };
}, '/reports');

page(/^\/phases\/(new|\d+)$/, async (id) => {
  const [phases, batches, plans] = await Promise.all([api('GET', '/api/phases'), api('GET', '/api/batches?limit=500'), api('GET', '/api/plans')]);
  const isNew = id === 'new';
  const ph = isNew ? { name: '', description: '', batchIds: [] } : phases.find((p) => String(p.id) === id);
  if (!ph) throw new Error('Phase not found');
  const chosen = new Set(ph.batchIds);
  view.innerHTML = `<div class="page-head"><div><h1>${isNew ? 'New phase' : esc(ph.name)}</h1><p>Tick the batches that belong to this phase. A batch can be in several phases.</p></div></div>
  <form class="panel" id="phase-form">
    <div class="fields"><div class="field"><label for="p-name">Phase name</label><input type="text" id="p-name" value="${esc(ph.name)}" placeholder="Baseline, before changes"></div>
      <div class="field" style="grid-column: span 2"><label for="p-desc">Notes (shown in the report)</label><input type="text" id="p-desc" value="${esc(ph.description || '')}" placeholder="Old image pipeline, CDN off"></div></div>
    <label class="check" style="margin-bottom:10px"><input type="checkbox" id="p-base" ${ph.is_baseline ? 'checked' : ''}><span>Use as the known-good baseline<span class="hint">Batch reports are also judged against this phase, so a slow drift cannot become the new normal. It needs at least 4 batches measured the same way. Only one phase can be the baseline.</span></span></label>
    <div class="row" style="margin-bottom:10px"><select id="p-plan" style="width:auto"><option value="">All plans and load tests</option>${plans.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <label class="check"><input type="checkbox" id="p-good" checked> Only complete and partial batches</label><span class="spacer"></span>
      <button type="button" class="small" data-act="all">Tick all shown</button><button type="button" class="small" data-act="none">Clear all shown</button></div>
    <div class="table-wrap" style="max-height:460px;overflow:auto"><table><thead><tr><th></th><th class="num">#</th><th>Name</th><th>Started</th><th class="num">Runs</th><th>Status</th></tr></thead><tbody id="p-rows"></tbody></table></div>
    <p class="muted small" id="p-count"></p>
    <div class="form-foot"><button class="primary" type="submit">${isNew ? 'Create phase' : 'Save phase'}</button><a class="btn" href="#/reports">Cancel</a>${isNew ? '' : `<a class="btn" href="#/report/phase/${id}">Open report</a><span class="spacer"></span><button type="button" class="danger" data-act="delete">Delete phase</button>`}</div>
  </form>`;
  const rows = () => {
    const plan = $('#p-plan').value, good = $('#p-good').checked;
    const shown = batches.filter((b) => (!plan || String(b.plan_id) === plan) && (!good || ['done', 'partial'].includes(b.status) || chosen.has(b.id)));
    $('#p-rows').innerHTML = shown.map((b) => `<tr><td><input type="checkbox" data-bid="${b.id}" ${chosen.has(b.id) ? 'checked' : ''} aria-label="Batch ${b.id}"></td><td class="num">${b.id}</td><td>${esc(b.name || '')}</td><td>${fmtDate(b.started_at || b.created_at)}</td><td class="num">${b.runs.ok}</td><td>${pill(b.status)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No batches match.</td></tr>';
    $('#p-count').textContent = `${chosen.size} batch${chosen.size === 1 ? '' : 'es'} selected.`;
    return shown;
  };
  rows();
  $('#p-plan').addEventListener('change', rows);
  $('#p-good').addEventListener('change', rows);
  $('#p-rows').addEventListener('change', (e) => { const b = Number(e.target.dataset.bid); if (e.target.checked) chosen.add(b); else chosen.delete(b); $('#p-count').textContent = `${chosen.size} batch${chosen.size === 1 ? '' : 'es'} selected.`; });
  S.actions.all = () => { rows().forEach((b) => chosen.add(b.id)); rows(); };
  S.actions.none = () => { rows().forEach((b) => chosen.delete(b.id)); rows(); };
  S.actions.delete = async () => {
    const ok = await confirmDialog({ title: `Delete phase "${ph.name}"?`, body: 'Only the grouping is removed. The batches and their runs stay.', confirm: 'Delete phase', danger: true });
    if (!ok) return;
    await api('DELETE', `/api/phases/${id}`);
    toast('Phase deleted. Its batches are kept.');
    location.hash = '#/reports';
  };
  $('#phase-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api(isNew ? 'POST' : 'PUT', isNew ? '/api/phases' : `/api/phases/${id}`, { name: $('#p-name').value, description: $('#p-desc').value, isBaseline: $('#p-base').checked, batchIds: [...chosen] });
      toast('Phase saved. Its report is recalculated from the raw runs.');
      location.hash = `#/report/phase/${r.id}`;
    } catch (err) { fail(err); }
  });
}, '/reports');

page(/^\/report\/(batch|phase|overall|compare)\/(\w+)$/, async (scope, id, q) => {
  const qs = new URLSearchParams(q).toString();
  const base = `/api/reports/${scope}/${id}?${qs}`;
  const r = await api('GET', base);
  view.innerHTML = `<div class="page-head"><div><p class="muted small"><a href="#/reports">Reports and phases</a></p></div>
    <div class="row"><span class="pill ${VERDICT_TONE[r.verdict.tone]}">${esc(r.verdict.label)}</span>
    <a class="btn" href="${base}&format=md&download=1">Download report</a><a class="btn" href="${base}&format=json&download=1">JSON</a><a class="btn" href="${base}&format=csv&download=1">CSV</a>
    ${scope === 'phase' ? `<a class="btn" href="#/phases/${id}">Edit phase</a>` : ''}</div></div>
    <section class="panel">${md(r.markdown)}</section>`;
}, '/reports');

// =====================================================================
// Guide (the manual; the Guide button and its page tips live in guide.js)
// =====================================================================
page(/^\/guide$/, async () => {
  view.innerHTML = `<div class="page-head"><div><h1>Guide</h1><p>How to use PerfWatch and how to read what it shows. On any other page the Guide button (bottom right, or press ?) explains that page and can highlight its controls.</p></div></div>${window.PWGuide ? window.PWGuide.manual() : ''}`;
}, '/guide');

// =====================================================================
// Settings
// =====================================================================
page(/^\/settings$/, async () => {
  const { settings: s, storage } = await api('GET', '/api/settings');
  const lc = `<code>${esc(s.localConfigPath)}</code>`;
  const regionRows = s.regions.length
    ? `<div class="table-wrap"><table><thead><tr><th>Id</th><th>Label</th><th>Country</th><th>Connect command</th><th>Disconnect command</th><th>Wait (s)</th></tr></thead><tbody>${s.regions.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.label)}</td><td>${esc(r.country)}</td><td><code>${esc(r.connect)}</code></td><td><code>${esc(r.disconnect || '–')}</code></td><td class="num">${esc(r.settleSec)}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="muted">No regions. Tests run from this computer only.</p>';
  const n = (key, label, hint) => `<div class="field"><label for="s-${key}">${label}</label><input type="number" id="s-${key}" value="${esc(s[key])}">${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;
  view.innerHTML = `<div class="page-head"><div><h1>Settings</h1><p>Changes apply to the next batch. Batches already finished keep the settings they ran with.</p></div></div>
  <form id="settings-form" novalidate>
  <section class="panel"><div class="panel-head"><div><h2>Google data (PSI and CrUX)</h2><p class="muted small">One free API key from Google Cloud covers both. Used today: PSI ${s.usageToday.psi}, CrUX ${s.usageToday.crux}.</p></div></div>
    <div class="fields"><div class="field"><label for="s-key">Google API key</label><input type="password" id="s-key" autocomplete="off" placeholder="${s.googleApiKeySet ? 'Saved. Type a new key to replace it.' : 'Paste your key'}" ${s.googleApiKeyFromEnv ? 'disabled' : ''}>
      <span class="hint">${s.googleApiKeyFromEnv ? 'Set by the GOOGLE_API_KEY environment variable.' : s.googleApiKeySet ? 'A key is saved. It is never shown again.' : 'Not set.'}</span>
      ${s.googleApiKeySet && !s.googleApiKeyFromEnv ? '<label class="check" style="margin-top:6px"><input type="checkbox" id="s-clearkey"> Remove the saved key</label>' : ''}</div>
      ${n('psiDailyBudget', 'PSI calls per day', 'Batches skip PSI once this is used up.')}${n('cruxDailyBudget', 'CrUX calls per day', '')}${n('cruxCacheHours', 'Reuse CrUX data for (hours)', 'CrUX updates once a day, so 24 is right.')}</div>
  </section>
  <section class="panel"><div class="panel-head"><h2>Lighthouse</h2></div><div class="fields">
    <div class="field"><label for="s-chrome">Chrome path</label><input type="text" id="s-chrome" value="${esc(s.chromePath)}" placeholder="Found automatically" readonly><span class="hint">Read-only here. Set <code>chromePath</code> in ${lc} only if Chrome is in an unusual place.</span></div>
    ${n('lighthouseTimeoutSec', 'Time limit per run (seconds)', 'A run that takes longer is stopped and retried once.')}
    ${n('unstableCvPct', 'Unstable when runs vary more than (%)', 'Based on LCP. 10% is a good default.')}</div></section>
  <section class="panel"><div class="panel-head"><div><h2>Load testing (k6)</h2><p class="muted small">Safety limits. A load test that would exceed them is refused before it starts.</p></div></div><div class="fields">
    <div class="field"><label for="s-k6">k6 path</label><input type="text" id="s-k6" value="${esc(s.k6Path)}" readonly><span class="hint">Read-only here. "k6" works if k6 is installed normally; otherwise set <code>k6Path</code> in ${lc}.</span></div>
    ${n('k6MaxVUs', 'Most virtual users', '')}${n('k6MaxDurationMin', 'Longest test (minutes)', '')}${n('k6MaxRps', 'Most requests per second', '')}</div></section>
  <section class="panel"><div class="panel-head"><div><h2>Regions (VPN)</h2><p class="muted small">Optional. For each region PerfWatch runs the connect command, confirms the exit country, tests, then disconnects and confirms it is back on your own connection before continuing. Results are labelled with the region id and never mixed with local results.</p>
    <p class="muted small">Regions run commands on this computer, so they can only be changed in ${lc} (key <code>regions</code>), never from the browser. Restarting is not needed.</p></div></div>
    <div id="regions">${regionRows}</div></section>
  <section class="panel"><div class="panel-head"><h2>Schedule and data</h2></div><div class="fields">
    <div class="field"><label for="s-tz">Default timezone</label><input type="text" id="s-tz" list="s-tz-list" value="${esc(s.defaultTimezone)}"><datalist id="s-tz-list">${S.presets.timezones.map((t) => `<option value="${esc(t)}">`).join('')}</datalist><span class="hint">Used for dates on screen and in reports.</span></div>
    ${n('retentionDays', 'Keep raw run files for (days)', 'Metrics are kept forever.')}${n('logRetentionDays', 'Keep logs for (days)', '')}${n('backupKeep', 'Daily backups to keep', '')}${n('minFreeDiskMB', 'Stop when free disk falls below (MB)', '')}</div>
    <p class="muted small">Data folder: <code>${esc(storage.dataDir)}</code>. Database ${storage.dbMB.toFixed(1)} MB, raw files ${storage.artifactsMB == null ? '(being measured)' : `${storage.artifactsMB.toFixed(1)} MB`}${storage.freeMB != null ? `, ${(storage.freeMB / 1024).toFixed(1)} GB free` : ''}. ${storage.backups.length} backup${storage.backups.length === 1 ? '' : 's'}${storage.backups.length ? `, newest ${esc(storage.backups[storage.backups.length - 1])}` : ''}.</p>
    <button type="button" data-act="backup">Back up now</button></section>
  <div class="form-foot" style="border:0"><button class="primary" type="submit">Save settings</button></div>
  </form>`;

  S.actions.backup = async () => { const r = await api('POST', '/api/backup', {}); toast(`Backup written: ${r.file}`); };
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = (id) => $(`#${id}`).value;
    const num = (k) => Number(v(`s-${k}`));
    const body = {
      defaultTimezone: v('s-tz').trim(),
      ...Object.fromEntries(['psiDailyBudget', 'cruxDailyBudget', 'cruxCacheHours', 'lighthouseTimeoutSec', 'unstableCvPct', 'k6MaxVUs', 'k6MaxDurationMin', 'k6MaxRps', 'retentionDays', 'logRetentionDays', 'backupKeep', 'minFreeDiskMB'].map((k) => [k, num(k)])),
    };
    if ($('#s-key') && v('s-key').trim()) body.googleApiKey = v('s-key').trim();
    if ($('#s-clearkey')?.checked) body.clearGoogleApiKey = true;
    try {
      const r = await api('PUT', '/api/settings', body);
      S.settings = r.settings; S.tz = r.settings.defaultTimezone;
      toast('Settings saved.');
      render();
    } catch (err) { fail(err); }
  });
}, '/settings');

boot().catch((e) => { if (e.message !== 'Signed out') view.innerHTML = `<div class="notice bad">PerfWatch could not start the dashboard: ${esc(e.message)}</div>`; });
