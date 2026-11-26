# PerfWatch architecture

How PerfWatch is built, how data moves through it, and which guarantees hold. For installation and use, see [README.md](README.md). Verified against the code at commit `1ba1737`.

## 1. Purpose and principles

PerfWatch is one Node.js process (22.19 or newer) with one SQLite file. It serves a dashboard and a JSON API, runs scheduled measurements of web sites from the outside, and turns the raw runs into statistically sound reports. It starts Chrome (through Lighthouse), k6 and an optional VPN command as separate programs.

| Principle | In the code |
|---|---|
| Few moving parts | Built-in `node:sqlite`, `node:http`, `node:test`; no framework, no front-end build. Two runtime dependencies: `lighthouse`, `chrome-launcher`. |
| Raw data is the source of truth | Runs are stored as measured. Statistics, reports and comparisons are computed on demand and can be redone under new rules. |
| One measurement at a time | A single batch runs at once, so tools cannot disturb each other's numbers. |
| Failures are data | Failed, skipped and interrupted work is stored with a reason and shown. |
| Bounded resources | Long histories are streamed, heavy analysis runs in a capped worker, logs and raw files expire. |
| Safe by default | Anything that makes the machine run a program is set in a file, never through the browser. |

## 2. System map

```
                    ┌────────────────────────── your computer ──────────────────────────┐
 Browser ──HTTP───► │ main thread: HTTP server · scheduler · runner · maintenance       │
 (token)            │      │ only writer                                                │
                    │      ▼                                                            │
                    │  SQLite (WAL)  ◄── read-only ──  analysis worker (thread)         │
                    │  data/artifacts/*.json.gz        Results page · large reports     │
                    │      ▲ IPC                                                        │
                    │  audit child (fork) ── Chrome        k6 process (REST address)    │
                    └──────┬──────────────────────────────────┬──────────────────────────┘
                           ▼                                  ▼
              your site · Google PSI / CrUX · VPN command (optional)

 GitHub Actions or any machine ── remote agent ── bundle.json ──► POST /api/import
```

**Process and thread model**

| Context | How many | Runs | Writes the database |
|---|---|---|---|
| Main thread | 1 | HTTP, timers (runner 2 s, scheduler 15 s, maintenance at 10 s and every 6 h), every SQL write | **Yes, the only writer** |
| Audit child | 1 per audit | `lh-child.js` and its Chrome; ends with its audit | No (writes an artifact file, reports over IPC) |
| k6 | 1, last in a batch | k6 with a REST address for graceful stop | No |
| Analysis worker | 1 at a time | The Results page, or a report of 1,000 runs or more | No (read-only connection) |

## 3. Modules

The import graph is acyclic. Lines are source lines (`src/` is about 4,200, the dashboard about 1,270).

| Module | Lines | Responsibility | Imports |
|---|---|---|---|
| `util.js` | 119 | `fetchWithTimeout` (deadline covers the body), line splitter, process kill, safe delete, `parse`, `originOf`, `shortUrl`, timezone date parts | none |
| `presets.js` | 78 | Devices, networks, metric definitions and thresholds, k6 types, status lists | none |
| `instance-lock.js` | 30 | One server per data folder | none |
| `db.js` | 277 | Connection (read-only in a worker), version 1 schema, migrations, settings, local config, logging, SQL helpers, `freeDiskMB` | util |
| `stats.js` | 389 | Medians, Mann–Whitney, `assessChange`, `assessAgainstHistory`, Hodges–Lehmann interval, headline lead, streaming accumulators, trends, verdicts, variance components (ICC), final-page flag | presets, util |
| `plans.js` | 133 | Plan and schedule validation, estimates, `scheduleFit`, priority, capacity warnings | presets, util |
| `results.js` / `results-worker.js` | 48 / 15 | The Results page, computed from a read-only connection | presets, stats, util |
| `reports.js` | 787 | Batch, phase, overall and comparison reports, CSV, export bundle, size limit | db, presets, stats, util, tools/probe |
| `report-task.js` / `report-worker.js` | 17 / 10 | One report request as data in, text out; the worker wrapper | reports |
| `maintenance.js` | 142 | Backup, retention, storage info, bundle import | db, presets, util |
| `runner.js` | 542 | Batch execution: steps, pre-flight, retries, breakers, recovery | db, presets, util, tools/* |
| `scheduler.js` | 161 | Slot calculation, enqueueing, catch-up, heartbeat and missed-slot records | db, runner, util |
| `server.js` | 466 | HTTP server, routing, authentication, API, worker dispatch | db, presets, plans, runner, scheduler, reports, report-task, maintenance, tools/k6, util |
| `cli.js` | 60 | Remote agent: run a plan, import bundles | loads the others on demand |

`src/tools/`: `lighthouse.js` (80, fork one child per audit, timeout, cleanup), `lh-child.js` (52, one audit in its own process), `lhr.js` (75, metrics, environment, issues and profile from a result), `probe.js` (150, DNS, TLS, HTTP and CDN checks with absolute deadlines, no imports), `google.js` (135, PSI and CrUX), `crawl.js` (130, page discovery), `k6.js` (341, plan, run and parse a load test), `k6-script.js` (58, runs inside k6), `region.js` (58, VPN and reachability), `procs.js` (58, leftover process tracking).

```
L0  util · presets · instance-lock
L1  db · stats · plans
L2  tools/*  ·  results
L3  runner · reports · maintenance
L4  scheduler · report-task
L5  server · cli
```

## 4. State machines

**Batch** (`batches.status`)

| Status | Set by | Meaning |
|---|---|---|
| `queued` | `queuePlan`, `queueLoad` | Waiting for the runner |
| `running` | runner, when it starts the batch | At most one at any time |
| `done`, `partial`, `failed`, `cancelled` | `finishBatch` | Derived from the measured steps; a user stop is `cancelled` |
| `cancelled` | `cancelBatch` on a queued batch | Never started |
| `interrupted` | `recoverOnStartup`, `healStuckBatches` | The app stopped, or the close could not be written |
| `skipped` | scheduler | The slot came while the previous batch was still busy; final |

**Step** (`steps.status`): `pending` → `running` → `done` \| `partial` \| `failed` \| `cancelled` \| `interrupted`; or `pending` → `skipped` with a reason (pre-flight, user stop, dead host, broken Chrome, full disk, missing load test). A CrUX answer of "no data" is `done` with an `ok = 0` measurement. Pre-flight and the probe are supporting steps and do not affect the batch status.

## 5. Components

### 5.1 Start-up
1. `instance-lock.js` takes the lock before the database is opened. 2. `db.js` creates folders, opens SQLite in WAL mode, creates the schema, applies migrations. 3. `server.js` registers error handlers, loads or creates the token, then `recoverOnStartup()`, `startRunner()`, `startScheduler()` (catch-up first), `startMaintenance()`, and listens.

### 5.2 HTTP server (`server.js`)
A route table over `node:http`. Order of checks: `Host` allow-list (421) → URL parse (400, not logged) → public routes (`/api/health`, `/assets/*`, login) → token (cookie or Bearer, constant-time) → CSRF header `X-PerfWatch: 1` on every non-GET → handler. Responses carry a strict CSP and `no-store`. `HttpError` and errors marked `expected` are answered with their status and not logged as faults; anything else is a logged 500. The process logs `uncaughtException` and `unhandledRejection` and keeps running.

| Group | Endpoints |
|---|---|
| Status | `GET /api/status`, `/api/presets`, `/api/health` (public), `/api/diagnostics` (memory, event-loop delay, handles, sizes, `sqlCalls`) |
| Settings | `GET/PUT /api/settings`, `POST /api/scheduler`, `POST /api/backup` |
| Plans, load tests | `/api/plans`, `/api/k6profiles`: list, create, update, delete, `validate`, `:id/run` (answers `alreadyQueued` when that plan or load test is still queued or running) |
| Batches | `GET /api/batches`, `GET/DELETE /api/batches/:id`, `POST …/cancel` |
| Analysis | `GET /api/results` (days, tool, site, plan, url, device, network, region), `/api/phases`, `GET /api/reports/:scope/:id` (batch, phase, overall, compare; md, json, csv) |
| Exchange | `POST /api/import` |

### 5.3 Dashboard (`public/`)
Plain JavaScript, hash router, inline SVG charts, no build. Polls `/api/status` while open (2 s on Overview).

**Guide (`public/assets/guide.js`, loaded before `app.js`):** a non-modal panel and a small Tour button that exist only while a tour runs (nothing shows until Take a Tour is pressed; Close, ×, Esc and Done end it and remove both; the arrow keys step). One tour runs across the id-free pages in the `TOUR` list; `st.moving` keeps it alive while the tour itself changes page, and a hand-made page change ends it. The Guide page's Take a Tour button starts from the Overview. Per route it holds `{ name, intro, steps: [{ sel, title, text, optional }] }`; steps whose element is not visible are skipped. *Highlight* outlines and numbers the controls (badges are clamped to the viewport width so an element scrolled inside a table cannot widen the page); *Start tour* spotlights one step at a time; state is kept in `localStorage` (try/catch). The router sets `#view[data-ready]` after drawing a page and removes it before the next; a `MutationObserver` on that attribute makes the guide re-read the page. The manual on `#/guide` is `PWGuide.manual()`. `test/e2e/browser-smoke.test.js` opens every page and fails when a non-optional step no longer finds its element. Quality-flag pills in the Results table use the short label that `labGroups` attaches to each flag (`flag.short`); the long `text` is for reports and tooltips.

### 5.4 Scheduler (`scheduler.js`)
- `scheduledJobs()` lists enabled plans and load tests with an enabled schedule; the slot key is the plan id or `k6:<id>`, so slot ids never collide.
- A schedule is an interval (`minuteOfDay % intervalMin`) or times of day, on chosen weekdays, in a named timezone. `slotFor` returns a wall-clock slot id (`3@2026-10-17T09:15`): a repeated hour at a daylight-saving change maps to the same id, a missing hour never matches.
- `batches.slot_id` is `UNIQUE` and queueing is `INSERT OR IGNORE`, so a race or restart cannot duplicate a run.
- Every 15 s it checks the minutes since the last tick, at most 10 back (a sleeping laptop does not cause a burst). If the job still has a queued or running batch (`activeBatchFor`), the slot is stored as `skipped`.
- `catch-up` plans get one run for the latest missed slot of the last 24 h at start-up. `scheduleFit` warns, before saving, that a batch (audits plus attached load test) cannot fit its interval.
- **Missed slots are recorded.** `beat` writes a heartbeat to `meta` at most once a minute. At start-up `recordMissedSinceHeartbeat` stores the slots since the last heartbeat as `skipped` batches (`Not run: PerfWatch was not running`); `tick` does the same for slots that pass while paused (`Scheduling was paused`) and for slots older than the 10-minute look-back after a sleep. One row per slot, dated when it fell, at most 500 per job and 7 days per call, a repeated hour counted once, a slot that already has a batch left alone (catch-up runs first). Reports turn them into planned / ran / skipped / missed.
- **Capacity.** `capacityWarnings` (plans.js) says when a run is longer than another job's repeat interval (that job skips slots while it runs) and when the booked time exceeds 80% of the day; shown by `GET /api/capacity`, on the Plans page, and in the plan check. A plan's `priority` (critical, normal, low) only orders waiting batches.

### 5.5 Runner (`runner.js`)
Every 2 s the runner takes the next batch (`nextQueuedBatch`: critical before normal before low, oldest first within a priority; a running batch is never interrupted); a `busy` flag and the `ctx` object enforce one batch at a time, for the timer and for `runBatchById` alike. The full step list is built first, so the dashboard shows everything that will happen:

`crawl` (optional) → `preflight` (disk, Chrome, reachability, PSI budget, API key, k6, local IP; problems become skips, only disk is fatal) → `probe` → `crux` → `psi` → per region: connect, `lighthouse` steps, disconnect (in `finally`) → `k6` (always last, alone).

- **Lighthouse step:** `runs + warm-up` audits, one retry per failed audit. After a failure `checkReachable` decides: host not answering → per-origin circuit breaker (its remaining pages are skipped); host answering → failure streak, and four in a row across two pages means Chrome is the likely cause, so the rest of the batch's Lighthouse steps are skipped with the last error. Any success resets the streak.
- **Stall detection:** `setProgress` stamps `batches.progress`; `stallSeconds` compares its age with the longest legitimate gap of the current tool.
- **Disk:** free space is re-checked before every PSI step, Lighthouse step and the load test, against the limit as set at that moment.
- **PSI:** a page with a fresh PSI result from any plan within `psi.everyHours` is skipped; the daily budget is then spent, in order, only on steps that will really be asked. Skipped PSI and CrUX steps are quota decisions and do not affect the batch status.
- **Finish:** `finishBatch` derives the status from the measured steps; `failed` is logged at `error`. A deleted load test keeps its step, skipped with the reason.
- **Cancel:** a queued batch becomes `cancelled`; a running one gets `ctx.cancelled` and `control.kill()` (process-tree kill, or k6's graceful stop).
- **Recovery:** start-up closes batches left `running` and kills orphan Chrome and k6; `healStuckBatches` does the same on a later tick if a close could not be written.

### 5.6 Tools
- **Lighthouse:** one fork per audit; `lh-child.js` launches Chrome with a fresh profile (`tmp/perfwatch-chrome-*`), runs Lighthouse with a generated config, writes a gzipped artifact, reports over IPC. The parent enforces the timeout, kills the process tree and deletes the profile; the child kills Chrome if the parent disconnects. `PERFWATCH_LH_CHILD` swaps in a scripted child for tests.
- **Probe:** at most 3 small requests and one TLS handshake per page: timing breakdown, TLS version, certificate expiry and trust, HTTP version, redirects, compression, CDN cache state, origin response time. Every request has an idle limit and an absolute one, and the whole probe a 60 s budget shared by redirects, the repeat view, the origin check and the TLS check; what does not fit is left out, not invented.
- **Google:** PSI with retries (5 s, 15 s) and a daily budget in `api_usage`; CrUX cached, with its own budget, stored as field data and never mixed with lab data.
- **Crawl:** breadth-first, depth and page limits, folder or site scope, robots.txt, query stripping, exclusions, counts of what was skipped.
- **k6 verdict:** `loadTestValidity` (src/tools/k6.js) turns a finished test into `valid`, `failed` or `inconclusive` from stored metrics only, so old results get one too. Inconclusive when generator CPU averaged 80% or more (or peaked at 95%), journeys were dropped without a breakpoint stop, a constant-rate test completed less than `minRpsPct` (default 95) of its target, any 403/429 occurred, or over half the responses were CDN hits; failed only when none of those applies and a limit failed. `runner.js` stores it in the k6 metrics and marks an inconclusive step `partial`; `breakpointText` prints no capacity figure when inconclusive. `scripts/k6-capacity.js` checks the verdicts against a server of known behaviour.
- **k6:** `buildPlan` turns a journey and type into stages and enforces the safety limits; `runK6` starts k6 with `--address 127.0.0.1:<port>` (graceful stop through `PATCH /v1/status`), reads its output through a line splitter (a chunk can end mid-line), samples generator CPU, and enforces plan duration + 5 min. The script counts CDN hits and misses and 403/429 answers. Breakpoint capacity is the highest completed rate over 5 s.
- **Regions:** connect and disconnect commands, exit IP and country check (`ipinfo.io`), block-page detection; if PerfWatch cannot return to the local IP the batch stops.
- **Process tracking:** PIDs go to `tmp/chrome-pids.json`; at the next start a PID is killed only if alive **and** its command line carries a PerfWatch marker (`perfwatch-chrome-` or `k6-script.js`).

### 5.7 Analysis workers
The Results page can read a year of history and a report tens of thousands of runs, so both run off the main thread: `inWorker` starts one worker at a time (old generation 1,024 MB, 120 s; out-of-memory is 507, timeout 504). The worker opens its own **read-only** connection (`db.js` skips folders, schema and migrations there). Results streams rows (`iterate()`, `json_extract` for the environment) into `GroupAccumulator` and `TrendBuilder`, which keep only numbers.

Reports: `reportRuns` counts the runs first; above `REPORT_MAX_RUNS` (60,000) the request is refused (413) before anything starts; below `PERFWATCH_REPORT_INLINE_RUNS` (1,000, about 45 ms) it is built on the main thread, above it in a worker, and a comparison always in a worker. Both paths call `reportTask`, so the bytes are identical, and only text and a verdict return from the worker.

### 5.8 Reports (`reports.js`)
`collect` gathers batches, steps and measurements for a scope (batch, phase, overall range, optionally one plan or site). `buildReport` makes Markdown and a JSON object together; `compareColumns` implements the multi-column comparison; CSV starts spreadsheet-formula cells with an apostrophe; `exportBundle` feeds `importBundle`. `comparability(a, b)` classifies the compared pair of columns (section 7). The data-quality table counts scheduled slots (planned, ran, skipped while busy, missed). A raw file that is gone or damaged is reported in the text, not silently left out.

### 5.9 Maintenance (`maintenance.js`)
| Job | Behaviour |
|---|---|
| Backup | Daily; SQLite's incremental `backup()` (256 pages a step) to `…db.part`, renamed into place (replacing the file of the same day in one step); old copies beyond `backupKeep` removed |
| Retention | Only artifact folders that exist; yields to the server every 15 ms and removes folders asynchronously (a synchronous removal that met a file-system stall blocked every request: start-up freezes of 68 to 391 ms became 183 to 218 ms); deletes raw files after `retentionDays` except for batches that belong to a phase, plus old logs and stale `tmp/` entries; metrics stay |
| Storage info | Database size, free disk, backups; the artifacts size is measured in the background and the last value is shown at once |
| Import | A bundle needs an id; validation errors are 400, anything else a logged 500; statuses are whitelisted, strings truncated, rows capped at 100,000; duplicate ids are ignored |

## 6. Data model

SQLite `data/perfwatch.db`: WAL, `synchronous = NORMAL`, foreign keys on, 5 s busy timeout, prepared statements cached (LRU, 200).

```
plans ─┐                           settings   meta(schema_version)   api_usage   cache   logs
       │ plan_id
k6_profiles ─┐ profile_id (+ schedule)
           batches ──< steps ──(step_id)──< measurements
              └──< phase_batches >── phases
```

| Table | Holds |
|---|---|
| `plans`, `k6_profiles` | Saved definitions (JSON config, JSON schedule; a load test's schedule is `NULL` for manual only) |
| `batches` | One execution; `config` is a **snapshot** of the plan at queue time, `env` the versions and machine, `progress` the heartbeat, `slot_id` `UNIQUE` |
| `steps` | The planned work of a batch, with status, run counts and reason |
| `measurements` | One row per run or call (`lighthouse`, `psi`, `crux`, `probe`, `k6`); `metrics` and `env` JSON, `artifact` path, `warmup` flag |
| `phases`, `phase_batches` | Named groups of batches; one phase may be the baseline (`is_baseline`) |
| `settings`, `api_usage`, `cache`, `logs`, `meta` | Editable settings, Google call counts, CrUX cache, log lines, schema version |

Indexes: `idx_batches_status`, `idx_batches_plan`, `idx_steps_batch`, `idx_meas_batch`, `idx_meas_group`, `idx_meas_tool_time` (covers the Results range scan).

**Migrations** are entries in `MIGRATIONS` (v2 executables to `local-config.json`, v3 time index, v4 `k6_profiles.schedule`); version 1 never changes. Before any migration of a database with data, `VACUUM INTO backups/pre-migration-v<n>-<time>.db`; each runs in its own transaction (`tx`); a database newer than the code is refused. **Migrations run when `db.js` is imported**, so ad-hoc scripts must point `PERFWATCH_DATA` at a temporary folder.

**Artifacts:** `data/artifacts/<batchId>/<name>.json.gz` (metrics, environment, top issues, main-thread profile). **Local configuration:** `data/local-config.json` (`chromePath`, `k6Path`, `regions`) is the only place that makes PerfWatch start a program; the API rejects changes, edits apply at the next batch.

## 7. Statistics (`stats.js`, `presets.js`)
- **Summary per test:** median (headline), min, max, standard deviation, CV, P95 only from 20 samples, n.
- **Change between two sets of samples (`assessChange`):** better or worse only if it exceeds the metric's minimum meaningful change (or 5% of the earlier value) **and** Mann–Whitney U gives p < 0.05 (exact for small samples without ties, otherwise a normal approximation with tie and continuity correction). Fewer than 5 samples per side (4 batches for phases) is marked low confidence. Phases compare one median per batch and add a Hodges–Lehmann shift with a distribution-free interval (`hodgesLehmann`, from the exact U distribution; it reports the level it can actually reach, 97.1% for 4 against 4, and none below 4 per side).
- **A batch against its history (`assessAgainstHistory`, rules version `history-interval-v1`, stored as `method` in every report).** `compareColumns` treats the last of several batch columns as the batch under test. Per test, the earlier columns that qualify are those `comparability()` finds comparable (at least 3, else those that are merely qualified, else none), each with at least 3 good runs for the metric. Their medians give `mean ± t(k−1, 97.5%) × s × √(1 + 1/k)`, never narrower than the minimum change or 5%; the batch is Better/Worse only outside it. A zero spread leaves only the minimum change to decide. Fewer than 3 usable batches falls back to `assessChange` against the first usable earlier batch and is labelled *(indicative)*. Up to 12 earlier batches are read (`previousBatches`); `reportRuns` counts them so the server chooses inline or worker correctly (a batch report with 12 earlier batches of 200 runs costs about 100 ms, was 45 ms). The rule also returns `batchesNeeded` (batches per side a phase comparison needs to show the minimum change: `2 × 2.8² × s² / threshold²`).
- **Known-good baseline (`baselineAgainst`):** one phase can carry `phases.is_baseline` (schema version 5; `savePhase` clears the mark on the others). A batch report (audit batches only) judges each test against the baseline batches' medians with the same `assessAgainstHistory` rule, using `comparability()` per baseline batch (3 alike, else 3 not outright incomparable, else the test is counted as not judged) and at least 4 batches in the phase; a batch inside the baseline is skipped. `drift` is the typical value of the rolling reference (from the comparison) minus the baseline's, shown when it exceeds the metric's minimum change. A headline label (`Worse/Better than/Close to baseline`) uses LCP rows and `headlineLead`. `reportRuns` counts the baseline phase's runs so the worker decision stays right. Simulation (`drift`): a decline of 0.25× the minimum change per batch is called Worse by the baseline 25–47% (noisy) and 100% (quiet) of the time, by the rolling 12-batch reference 8–12% and 1–4%; with no decline both false-alarm at 3% or less.
- **Headline** (`headlineLead`, `buildCompareReport`): counts are always shown; *Got worse/better* needs a lead of at least 2 tests and 20% of them (capped at the number of tests), from calibrated rows only; qualified and indicative rows never count; single batches read *Indicative only*.
- **`detectableChange`:** the smallest difference the observed spread could have shown, so "within noise" is never read as "no change".
- **Streaming:** `GroupAccumulator` keeps per group only numbers, batch ids and version sets; `TrendBuilder` keeps per-batch median, min, max and count; `thinTrend` limits a series to 400 points.
- **Data quality flags:** failure rate, unstable runs (CV over `unstableCvPct`), machine-speed variation, mixed Lighthouse or Chrome versions, and a final page that changed (`pageIdentity`: origin and path, ignoring slash, query and fragment, so a start page that began redirecting is not silently mixed into one trend). Verdict: Good, Needs attention, Unreliable. Field (CrUX) data is reported separately.
- **Comparability** (`comparability()`, reports.js). *Not comparable* (no better or worse is given): emulation or throttling values, throttling method or Lighthouse major differ. *Qualified* (direction kept, marked "conditions differ", not counted in the headline): Chrome major, Lighthouse minor, warm-up on in one column only, machine speed more than 20% apart, the page ended at a different address. A value that was not recorded never counts as a difference.
- **Variation shared within a batch.** `varianceComponents(groups)` splits variation into within-batch and between-batch parts (one-way ANOVA); the ICC is the share the runs of one batch have in common. Pooled runs of two single batches are not independent evidence when the ICC is above zero. `scripts/simulate-stats.js` measures the effect with known truth (no browser, seeded): for a noisy LCP-like metric the false-alarm rate of the pooled single-batch comparison is 3% at ICC 0, 13% at 0.2, 29% at 0.5, 55% at 0.8 (5 runs; worse with 7), while phases (one median per batch) stay at 3–5% and the prediction interval against 3 to 12 previous batches' medians stays at 4–6% (the production rule is imported by the simulation, so a test pins the code that ships). Headline over 10 tests with batch effects shared between tests (ICC 0.5, half shared): false "worse" 41% for the old rule, 26% for the old rule with a lead, 4.6% for the history rule with a lead; at ICC 0.8 it is 6.4%. Power at 2× the minimum change for a noisy LCP-like metric is low (25–69% for a site-wide shift across 10 tests, 10–25% for one test), 100% for a metric whose spread is far below its minimum change: the price of an honest reference, and the reason phases and "batches needed" exist. `validate-accuracy.js` saves every raw run and prints the ICC; with `--url` it measures a real page. Multiple-comparison corrections (Holm, Benjamini–Hochberg) cannot be used on the run-level tests: the smallest possible p for 5 vs 5 runs is 0.0079, so Holm could never reject once a report makes more than 6 comparisons (a typical one makes about 70).

## 8. Flows

```
Scheduled batch
  tick ─► slotFor ─► batch row (queued, slot_id) ─► runner tick ─► build steps ─► pre-flight
   ─► probe ─► CrUX ─► PSI ─► [region: connect ─► audits (retry, breakers, disk check) ─► disconnect]
   ─► k6 ─► finishBatch ─► done | partial | failed

One audit
  job file ─► fork lh-child ─► Chrome ─► Lighthouse ─► artifact .json.gz ─► IPC done
   ─► measurements row ─► kill process tree ─► delete profile

Results or large report
  request ─► (report: count runs ─► 413 | inline | worker) ─► one-at-a-time queue
   ─► worker: read-only DB ─► stream rows ─► numbers ─► JSON or text ─► response

Stop
  POST …/cancel ─► ctx.cancelled ─► kill (tree, or k6 PATCH /v1/status; force after 20 s)
   ─► pending steps skipped "stopped by user" ─► batch cancelled, results kept

Start-up after a crash
  lock ─► migrate (backup first) ─► running batches ─► interrupted ─► orphan Chrome/k6 killed ─► tmp cleaned
```

## 9. Invariants

| # | Always true | Mechanism | Proved by |
|---|---|---|---|
| 1 | One server per data folder | Exclusive SQLite transaction on `instance.lock`, released by the OS on any exit | `api.test.js` (second server; three at once; after `kill -9`) |
| 2 | Only the main thread writes | Workers open `{ readOnly: true }` connections | By construction; exercised by `report-worker.test.js`, `results.test.js` |
| 3 | One batch at a time | `busy` is set before the first `await`, `ctx` holds the running batch | By construction; the per-plan busy rule is tested in `scheduler.test.js` |
| 4 | A slot runs at most once | `UNIQUE slot_id`, `INSERT OR IGNORE`, prefixed keys | `scheduler.test.js` (unit and integration) |
| 5 | Every program PerfWatch starts is ended | Child kills Chrome if the parent goes; tree kill after each audit; marker-checked PID list | `faults.test.js`, `runner.test.js` |
| 6 | A batch never stays `running` once the runner is idle | `finishBatch`, `abandonBatch`, `recoverOnStartup`, `healStuckBatches` | `runner.test.js` |
| 7 | Failed and skipped work has a reason | `markStep`, `skip`, batch `error` | `runner.test.js`, `reports.test.js` |
| 8 | The API cannot start programs | Executables only from `local-config.json` or env | `api.test.js` |
| 9 | Every request is authenticated, same-site and for an allowed host | Token, CSRF header, `Host` allow-list, strict CSP | `api.test.js` |
| 10 | An import cannot queue or start work | Final statuses whitelisted, id required | `api.test.js` |
| 11 | Analysis is bounded | Memory cap, 120 s, one at a time, 60,000-run limit | `results-limits.test.js`, `scale.test.js` |
| 12 | A backup is complete or absent; an upgrade is backed up and atomic | `.part` then rename; `VACUUM INTO` then `tx` | `backup.test.js`, `migrations.test.js` |
| 13 | A worker report equals the main-thread report | One `reportTask` | `report-worker.test.js` |
| 14 | No better or worse across different measurements, and none from one batch against one | `comparability()` withholds or qualifies the verdict; a verdict needs 3 comparable earlier batches, else it is marked indicative | `compare.test.js`, `history-compare.test.js`, `reports-history.test.js`, `simulate-stats.test.js` |
| 15 | Every scheduled slot has a record | A batch row, or a `skipped` row with the reason (busy, paused, asleep, not running) | `scheduler.test.js` |

## 10. Failure modes and responses

| Situation | Response |
|---|---|
| Crash or `kill -9` mid-batch | Start-up closes the batch as `interrupted`, kills orphans, cleans `tmp/` |
| Hung audit | Per-audit timeout (default 150 s) and tree kill |
| Site stops answering | `checkReachable`, per-origin breaker, remaining pages skipped |
| Chrome itself failing | Streak breaker (4 failures, 2 pages, page reachable): rest of the batch skipped with the last error |
| Server stalls after sending headers | Deadline covers the body (`AbortSignal.timeout`) |
| Disk filling mid-batch | Re-checked before each writing step; clean stop; a failed close is healed on a later tick |
| Batch longer than its interval | Warned when saving; skipped slots are counted on Overview |
| Repeated Run now | Answered with the batch already waiting |
| Dashboard load | Status poll: 16 statements, 35 KB; list endpoints 2 statements; reports and Results off the main thread |
| Anonymous junk requests | 400 without a logged fault, so they cannot inflate the error figure |
| Memory growth | Streaming accumulators, capped caches, capped worker heap; verified by soak runs |
| Bad import | 400 for a bad bundle; real database errors are logged 500s |
| Response that drips for ever (probe) | Absolute request deadline and a 60 s probe budget |
| Computer asleep, scheduling paused, PerfWatch stopped | The missed slots are recorded as skipped with the reason |
| Raw file expired or damaged | Reports say so; batches in a phase keep their raw files |
| A page starts redirecting | A "Final page changed" flag; comparisons mark the difference |
| PSI budget used up by a frequent plan | Per-plan minimum interval; skips do not make batches partial |

## 11. Performance envelope

Measured on a year of 15-minute batches (35,040 batches, 280,000 runs, about 340 MB) by `test/perf/scale.test.js` and `api-bench.test.js`; timings depend on the machine.

| Operation | Result |
|---|---|
| Status poll, running 200-step batch | 16 SQL statements, 35 KB (was 28 and 63 KB) |
| Plans, load tests, phases lists | 2 statements each (was 11, 21, 9 for 10, 10, 8 items) |
| Results for a year | About 4 s, in a worker, other requests wait about 25 ms |
| Report | Built in a worker from 1,000 runs; other requests wait 20–40 ms (was 0.6–1.5 s, heap 345 MB, now about 18 MB); oversize refused in about 80 ms |
| Backup | Longest pause about 50–70 ms |
| Start-up jobs | Longest freeze about 190–200 ms (was 460–480 ms on a slow disk) |
| Retained memory in long runs | Flat after warm-up (about 17 MB) |

## 12. Configuration reference

| Environment variable | Default | Purpose |
|---|---|---|
| `PORT`, `HOST` | `8787`, `127.0.0.1` | Where the server listens |
| `PERFWATCH_ALLOWED_HOSTNAMES` | none | Extra `Host` names |
| `PERFWATCH_DATA` | `./data` | Data folder |
| `GOOGLE_API_KEY` | none | PSI and CrUX key (overrides Settings) |
| `PERFWATCH_CHROME_PATH`, `PERFWATCH_K6_PATH` | none | Override `local-config.json` |
| `PERFWATCH_RESULTS_MEM_MB` | `1024` | Analysis worker memory limit |
| `PERFWATCH_REPORT_MAX_RUNS` | `60000` | Largest report, in runs |
| `PERFWATCH_REPORT_INLINE_RUNS` | `1000` | Reports below this are built on the main thread (`0` sends all to the worker) |
| `PERFWATCH_LH_CHILD` | `lh-child.js` | Replaces the audit child (tests) |

Settings (editable in the dashboard): `googleApiKey`, `psiDailyBudget`, `cruxDailyBudget`, `cruxCacheHours`, `lighthouseTimeoutSec`, `k6MaxVUs`, `k6MaxDurationMin`, `k6MaxRps`, `retentionDays`, `logRetentionDays`, `backupKeep`, `minFreeDiskMB`, `unstableCvPct`, `defaultTimezone`, `paused`. File-only: `chromePath`, `k6Path`, `regions`.

Data folder: `perfwatch.db`, `local-config.json`, `artifacts/`, `backups/`, `tmp/`, `access-token`, `instance.lock`, `instance.pid`.

## 13. Testing architecture

| Layer | Where | Technique |
|---|---|---|
| Unit | `test/unit` | Pure logic: statistics, comparisons, scheduler and daylight saving, plans, k6, crawler, probe, line splitting and deadlines, stall rules, soak and campaign judges |
| Integration | `test/integration` | Real server, runner and database in a temporary folder (`helpers/tmpdata.js` first); the audit child is `fake-lh-child.js` (real processes, scripted results) and k6 is `fake-k6.mjs` |
| End to end | `test/e2e` | Real Lighthouse in real Chrome, real k6 (contract), every dashboard page in light and dark mode with console errors failing the test |
| Performance | `test/perf` | Report time, statements per request, year-scale budgets for time, freeze and heap |
| Long runs | `scripts/` | `soak.js`, `validate-accuracy.js`, `k6-capacity.js`, `faults-real.js`, and `campaign.js` (all of them unattended, ranked findings in `campaign-results/`) |

Memory is judged by `scripts/soak-judge.js` on retained memory after a forced collection, with noise floors, a step-aware trend, and spike detection; its rules were calibrated on recorded real runs kept in `test/fixtures`.

## 14. Extending

| To add | Touch |
|---|---|
| A device or network profile | `presets.js` |
| A lab metric | `presets.js` (`METRICS`), `tools/lhr.js` (`extractMetrics`), the columns in `reports.js` and `app.js` |
| A measurement tool | A module in `tools/`, a step type in `runner.js`, a `tool` value, a report section, a limit in `stallSeconds` |
| A UI control |  A step in `public/assets/guide.js` (the browser test checks it) |
| A schema change | A `MIGRATIONS` entry, bump `SCHEMA_VERSION`, a migration test |
| An API route | `route(...)` in `server.js`, validation in the handler, an integration test |

## 15. Known limits

- One process, one batch at a time, by design: a monitor for a handful of sites, not a distributed load service.
- All measurements come from one machine (plus VPN regions or remote agents), so CPU-relative throttling compares only on the same machine. Simulated LCP is a weak detector of changes under about 270 ms; TTFB, FCP and TBT are reliable.
- The crawler does not follow links built only by JavaScript. Windows needs PowerShell to inspect processes; if they cannot be inspected, none is killed.
- Known, observed to cost nothing so far, not changed: pre-flight still asks `ipinfo.io` when it is already fatal; `pending()` costs one query per step.
- PSI and CrUX budgets reset at UTC midnight and are shared by all plans; if the exit-IP lookup fails at VPN disconnect, the return to the local connection cannot be confirmed. A verdict between two single batches (or with fewer than 3 usable earlier batches) pools their runs and is labelled indicative; the reference is blind to a step change inside its own history and to the daily cycle beyond the 12 batches it reads (the report states the span), and it cannot tell a slow test machine from a slow page except through the benchmark-speed check. Phases are the comparison for known changes.
- Refusing an oversize report counts its runs on the main thread (20–150 ms depending on the machine).
