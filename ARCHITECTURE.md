# PerfWatch architecture

This document describes how PerfWatch is built: its parts, how data moves through them, and why the main decisions were made. For installation and use, see [README.md](README.md).

## 1. Overview

PerfWatch is a single Node.js process (Node 22.19 or newer) that serves a dashboard and a JSON API, runs scheduled measurements, and stores everything in one SQLite file. It measures sites from the outside and starts external programs (Chrome through Lighthouse, k6, an optional VPN command) as isolated child processes.

**Design principles**

| Principle | What it means in the code |
|---|---|
| Few moving parts | One process, built-in `node:sqlite`, no framework, no front-end build step. Two runtime dependencies: `lighthouse` and `chrome-launcher`. |
| Raw data is the source of truth | Every run is stored as measured. Statistics, reports and comparisons are computed on demand and can be redone with different rules. |
| One measurement at a time | A single batch runs at a time so tools cannot disturb each other's results. |
| Failures are data | Failed, skipped and interrupted work is recorded with a reason and shown, never dropped. |
| Bounded resources | Long histories are streamed, heavy analysis runs in a memory-capped worker, and unbounded things (logs, raw files, warnings) are capped or expire. |
| Safe by default | Anything that makes the machine run a program is configured in a file, not through the browser. |

## 2. System context

```
                       ┌──────────────────────── your computer ───────────────────────┐
  Browser dashboard ──►│  PerfWatch (Node.js)                                         │
  (HTTP, token)        │   ├─ HTTP server + JSON API + static dashboard               │
                       │   ├─ Scheduler (15 s tick)        ┌── forked per audit ──┐   │
                       │   ├─ Runner (one batch at a time)─┤ lh-child.js          │   │
                       │   ├─ Results worker (thread)      │   └─ Chrome          │   │
                       │   ├─ Maintenance (backup, retention)└────────────────────┘   │
                       │   └─ SQLite (data/perfwatch.db) + data/artifacts/*.json.gz   │
                       │            │            │              │                     │
                       └────────────┼────────────┼──────────────┼─────────────────────┘
                                    ▼            ▼              ▼
                          Your site (audits,  Google PSI /   k6 process        VPN command
                          probe, crawl, k6)   CrUX APIs      (REST address)    (optional)

  GitHub Actions / any machine ── remote agent ── bundle.json ──► POST /api/import
```

## 3. Repository layout

```
src/
  server.js          HTTP server, routing, auth, API, results worker dispatch
  instance-lock.js   one server per data folder (imported first)
  db.js              SQLite connection, schema, migrations, settings, logging
  runner.js          batch execution: steps, pre-flight, retries, recovery
  scheduler.js       slot calculation, enqueueing, catch-up
  plans.js           plan and schedule validation and estimates
  presets.js         devices, networks, metric definitions, thresholds
  stats.js           medians, Mann–Whitney, accumulators, trends, verdicts
  results.js         Results page computation (pure, runs in a worker)
  results-worker.js  worker thread entry point for the Results page (read-only connection)
  report-task.js     one report request as data in, text out: the same code on the main thread and in the worker
  report-worker.js   worker thread entry point for large reports
  reports.js         batch, phase, overall and comparison reports; CSV; export bundle
  maintenance.js     backup, retention, storage info, bundle import
  cli.js             remote agent: run a plan, import bundles
  util.js            timeouts, process killing, safe delete, URL checks
  tools/
    lighthouse.js    fork a child per audit, timeout, kill, cleanup
    lh-child.js      runs one Lighthouse audit in its own process
    lhr.js           extracts metrics, environment, issues and profile from a result
    probe.js         network path probe (DNS, TLS, HTTP, CDN, origin)
    google.js        PageSpeed Insights and CrUX clients with budget and cache
    crawl.js         breadth-first page discovery
    k6.js, k6-script.js   load test planning, running, summary parsing
    region.js        VPN connect/disconnect and reachability checks
    procs.js         tracking and cleaning up leftover Chrome and k6 processes
public/              dashboard (plain HTML, CSS, JavaScript)
scripts/             long-running validation: soak, accuracy, k6 capacity, faults, campaign
test/                unit, integration, e2e and perf tests, fixtures and helpers
.github/workflows/   CI and the remote agent
```

About 6,000 lines of source, excluding tests and scripts.

## 4. Runtime components

### 4.1 Start-up order

1. `instance-lock.js` takes the single-instance lock **before** the database is opened.
2. `db.js` creates the data folders, opens SQLite (WAL mode), creates the version 1 schema and applies pending migrations.
3. `server.js` registers signal and error handlers, loads or creates the access token, then calls in order: `recoverOnStartup()` (mark interrupted batches, kill orphans), `startRunner()` (2 s tick), `startScheduler()` (catch-up, then 15 s tick), `startMaintenance()` (backup and retention after 10 s, then every 6 h), and begins listening.

### 4.2 HTTP server (`server.js`)

A plain `node:http` server with a small route table (`route(method, pattern, handler)` with `:param` captures). Request handling order:

1. **Host check.** Only `localhost`, `127.0.0.1`, `::1` and `PERFWATCH_ALLOWED_HOSTNAMES` are accepted (HTTP 421 otherwise), which blocks DNS-rebinding attacks.
2. **Public routes:** `/api/health`, `/assets/*`, `/login`, `POST /api/login` (constant-time token comparison, 600 ms delay on failure).
3. **Authentication:** the `pw_token` cookie (HttpOnly, SameSite=Strict) or a `Bearer` token. A `?token=` link sets the cookie and redirects.
4. **CSRF guard:** every non-GET API request must carry `X-PerfWatch: 1`.
5. **Route handler**, then JSON serialisation with security headers (CSP `default-src 'self'`, `nosniff`, `X-Frame-Options: DENY`, `no-referrer`) and `Cache-Control: no-store`.

Errors are `HttpError` (status and message shown to the user) or unexpected (logged with a stack, HTTP 500). Errors marked `expected` are request problems, not faults, and are not logged as errors. The process also logs `uncaughtException` and `unhandledRejection` and keeps running.

**API surface**

| Group | Endpoints |
|---|---|
| Status | `GET /api/status` (running batch, steps, logs, queue, next runs, recent batches, stall seconds), `GET /api/presets`, `GET /api/health`, `GET /api/diagnostics` |
| Settings | `GET/PUT /api/settings`, `POST /api/scheduler` (pause/resume), `POST /api/backup` |
| Run now | `POST /api/plans/:id/run`, `POST /api/k6profiles/:id/run`: queue a batch, or answer `{ batchId, alreadyQueued: true }` when one for that plan or load test is still queued or running |
| Plans | `GET/POST /api/plans`, `PUT/PATCH/DELETE /api/plans/:id`, `POST /api/plans/validate`, `POST /api/plans/:id/run` |
| Load tests | `GET/POST /api/k6profiles`, `PUT/DELETE /api/k6profiles/:id`, `POST /api/k6profiles/validate` (profile and optional schedule; returns the schedule text, next run and fit warning) |
| Batches | `GET /api/batches`, `GET/DELETE /api/batches/:id`, `POST /api/batches/:id/cancel` |
| Analysis | `GET /api/results` (filters: days, tool, site, plan, url, device, network, region), `GET /api/phases`, `POST/PUT/DELETE /api/phases…`, `GET /api/reports/:scope/:id` (scopes: batch, phase, overall, compare; formats: md, json, csv; overall also takes `plan` and `site`) |
| Data exchange | `POST /api/import` |

`/api/diagnostics` (authenticated) exposes process memory (optionally after a forced GC with `?gc=1` when started with `--expose-gc`), event-loop delay percentiles since the last call, open handle count, tmp folder size, database size, error counts and the number of SQL statements run so far (`sqlCalls`, so the cost of a request can be measured as a difference). The soak test samples it every minute.

### 4.3 Dashboard (`public/`)

A single-page application in plain JavaScript with a hash router (`#/`, `#/plans`, `#/results`, `#/load`, `#/reports`, `#/report/<scope>/<id>`, `#/settings`, and others). There is no build step and no framework. The page polls `/api/status` while open. Charts are drawn as inline SVG. The content security policy allows only same-origin scripts.

### 4.4 Scheduler (`scheduler.js`)

- `scheduledJobs()` lists everything that runs on a schedule: enabled plans and load tests (`k6_profiles.schedule`) whose schedule is enabled. Each job has a slot key: the plan id, or `k6:<id>` for a load test, so the two can never share a slot id.
- A schedule is either an interval in minutes (`minuteOfDay % intervalMin === 0`) or a list of times of day, on chosen weekdays, in a named timezone.
- `slotFor(plan, schedule, timestamp)` returns a wall-clock **slot id** such as `3@2026-10-17T09:15`, or null. A repeated hour at a daylight-saving change maps to the same id, so it never runs twice. A time that does not exist when clocks go forward never matches.
- `batches.slot_id` is `UNIQUE`. `queuePlan` and `queueLoad` use `INSERT OR IGNORE`, so an enqueue race or a restart cannot create a duplicate.
- Every 15 s the tick checks each minute since the last tick, looking back at most 10 minutes so a sleeping laptop does not produce a burst.
- If the job already has a queued or running batch (`activeBatchFor`; for a load test only batches of kind `load` count, because an audit batch may carry the same load test as its last step), the slot is recorded as a `skipped` batch with the job's kind, so reports can compare planned with completed work. `status()` counts the skips of the last 24 hours for Overview and leaves them out of its recent list.
- `scheduleFit` (`plans.js`) warns at validation time when a batch's estimate (audits plus the attached load test) exceeds the interval, before the first skip happens.
- Plans with `missed: 'catch-up'` get one run for the latest missed slot in the last 24 hours at start-up.
- `nextRun` (shown on the dashboard) checks only minutes whose remainder modulo 15 can match, because every UTC offset is a multiple of 15 minutes, and is memoised per minute.

### 4.5 Runner (`runner.js`)

The runner polls for the oldest `queued` batch every 2 s and executes it. A module-level `busy` flag and the `ctx` object (batch id, `cancelled`, `control.kill`) enforce one batch at a time.

**A batch is built as an ordered list of steps before anything runs**, so the dashboard shows everything that will happen. Step order:

| # | Step | Notes |
|---|---|---|
| 1 | `crawl` | Only if discovery is enabled. Runs first so the step list covers every page found. Failure falls back to the start pages. |
| 2 | `preflight` | Disk space, Chrome present, page reachability, PSI budget, API key, k6 present, k6 target answering, local exit IP for regions. Problems become *skips with reasons*; only disk space is fatal. |
| 3 | `probe` | One network-path probe per start page. |
| 4 | `crux` | One per page and form factor. Cached. No load on the site. |
| 5 | `psi` | One per page and strategy, within the daily budget. |
| 6 | `region` + `lighthouse` | For each region: connect, check pages, run every page × device × network test, disconnect (always, in `finally`). |
| 7 | `k6` | Always last and alone. |

**Lighthouse step.** Each test runs `runs + warm-up` audits. A failed audit is retried once. After a failure the runner checks the host with `checkReachable`; if the host no longer answers, the step ends and the origin is added to a per-batch **circuit breaker** (`down` map), so the remaining pages of that origin are skipped with a reason instead of costing 20–150 s each. If the host does answer, the failure counts towards a per-batch **streak**: four failures in a row (the retry policy exhausted twice) spread over at least two pages means Chrome rather than the page is the likely cause, so the remaining Lighthouse steps are skipped with the last error. Any success resets the streak, and a single page Lighthouse cannot audit never costs its neighbours.

**Progress and stall detection.** `setProgress` writes a timestamp to `batches.progress` at every step, attempt and k6 progress line. `stallSeconds` compares the age of that timestamp with the longest legitimate gap for the current tool (for example the Lighthouse timeout plus 60 s) and the dashboard shows a warning when it is exceeded.

**Finishing.** `finishBatch` derives the batch status from the measured steps (`done`, `partial`, `failed`, `cancelled`). Pre-flight and the probe are supporting steps and do not affect it. A `failed` batch is logged at `error` level, so it counts in the 24-hour error figure. A plan whose load test was deleted keeps its k6 step, skipped with the reason (`k6Missing` in the batch snapshot).

**Cancellation.** `cancelBatch` marks queued batches cancelled, or sets `ctx.cancelled` and calls `ctx.control.kill()` for the running one. That call ends the current audit process tree, or asks k6 to stop through its API.

**Recovery.** On start-up, any batch left `running` becomes `interrupted` (open steps are closed, pending steps skipped) and orphan Chrome and k6 processes are killed. If a batch crashes with an exception, it is closed as `failed` in the same way; if that close itself cannot be written (a full disk), `healStuckBatches` closes it as `interrupted` on a later tick, because a batch left `running` would show as live for ever and make the scheduler skip its plan at every slot.

**Free disk space** is checked in pre-flight and again before every PSI step, Lighthouse step and the load test, against the limit as it is set at that moment. When it falls below `minFreeDiskMB` mid-batch, the remaining steps are skipped with that reason and the batch is closed normally (`partial` if something finished) while the database can still be written.

### 4.6 Tools (`src/tools/`)

**Lighthouse (`lighthouse.js`, `lh-child.js`).** Each audit forks `lh-child.js`, which launches Chrome with a fresh profile folder (`tmp/perfwatch-chrome-*`), runs Lighthouse with a generated config (device emulation, throttling method, only the performance category), writes a gzipped artifact (metrics, environment, issues, main-thread profile) and reports back over IPC. The parent enforces a hard timeout, kills the whole process tree, and deletes the profile folder. If the parent dies, the child detects the IPC disconnect and kills its Chrome. Setting `PERFWATCH_LH_CHILD` swaps in a scripted child for tests, with the same protocol.

**Probe (`probe.js`).** Built-ins only (`http`, `https`, `tls`). At most 3 small requests and one TLS handshake per page: timing breakdown (DNS, TCP, TLS, first byte), TLS version, certificate expiry and trust, HTTP version, redirect chain, compression, CDN cache headers, and an origin response time from a cache-busting request.

**Google (`google.js`).** PSI with retries (5 s, 15 s) and a daily budget stored in `api_usage`; CrUX with a cache table and its own budget. CrUX results are stored as field data and never mixed with lab data.

**Crawl (`crawl.js`).** Breadth-first discovery with depth and page limits, folder or whole-site scope, query-string stripping, robots.txt, extension and pattern exclusions, and a count of why pages were skipped.

**k6 (`k6.js`, `k6-script.js`).** `normalizeProfile` and `buildPlan` turn a journey and test type into a stage plan and enforce the safety limits (users, duration, requests per second). `runK6` starts k6 with `--address 127.0.0.1:<free port>` so the run can be stopped with `PATCH /v1/status` (a graceful stop that keeps results), samples the generator's CPU every 5 s, parses progress lines, and enforces a hard limit of plan duration + 5 minutes. The k6 script adds counters for CDN cache hits and misses and for 403/429 responses, and writes a summary file that `parseSummary` reads. For breakpoint tests, capacity is the highest completed rate over a 5 s window (`peakThroughput`), because k6 judges limits over the whole run and stops later than the real limit.

**Regions (`region.js`).** Runs the configured connect and disconnect commands, confirms the exit IP changed and the country matches (via `ipinfo.io`), and `checkReachable` detects block and challenge pages. If PerfWatch cannot return to the local IP, the batch stops.

**Process tracking (`procs.js`).** Chrome and k6 PIDs are written to `tmp/chrome-pids.json`. On the next start, a tracked PID is killed only if it is alive **and** its command line contains a PerfWatch marker (`perfwatch-chrome-` or `k6-script.js`), so a recycled PID is never touched. Leftover work folders in `tmp/` are removed. Command lines are read with PowerShell on Windows and `ps` elsewhere.

### 4.7 Analysis workers (`results.js`, `results-worker.js`, `report-task.js`, `report-worker.js`)

The Results page can span a year of history (hundreds of thousands of rows) and a report can read tens of thousands of runs. To keep the server responsive and bounded, both are analysed off the main thread:

- `server.js` (`inWorker`) starts a **worker thread** per request with `resourceLimits` (old generation 1024 MB by default), a 120 s timeout, and **one analysis at a time** (a promise queue).
- The worker opens its own **read-only** SQLite connection and calls `computeResults`, which streams rows with `iterate()`, reads only the needed environment values with `json_extract` inside SQLite, and feeds `GroupAccumulator` and `TrendBuilder`, which keep only the numbers the statistics need.
- Out-of-memory ends the worker and returns HTTP 507; a timeout returns 504. Both messages tell the user to choose a shorter period.
- **Reports** use the same machinery. `reportRuns` counts the runs a report would read; a report over `REPORT_MAX_RUNS` is refused (413) before anything starts; one under `PERFWATCH_REPORT_INLINE_RUNS` (1,000 by default, about 45 ms to build) is built on the main thread, a larger one in a worker, and a comparison always in a worker. Both paths call `reportTask`, so they return the same bytes, and only text and a verdict travel back from the worker, never the run list. In a worker `db.js` opens a read-only connection and skips the folders, schema and migrations. Measured at a year of history, a 75-day overall report used to stop the server for 1.5 s and grow its heap to 345 MB; it now stops it for about 20 ms and the heap stays near 18 MB.
- Warm-up rows are excluded in SQL, and the covering index `idx_meas_tool_time` turns a period into a range scan. A `site` filter matches every page under one origin (`instr(url, origin + '/') = 1`), a `plan` filter joins on `batches.plan_id`, and the real-user rows follow the page and site filters. The option lists include sites (origins of the pages seen) and plans.

### 4.8 Reports (`reports.js`)

`collect(scope, id, query)` gathers batches, steps and measurements for a scope (batch, phase, overall date range; the overall scope can be limited to one plan or to batches whose configuration snapshot names a page of one site). It **counts runs first** and refuses with HTTP 413 above `REPORT_MAX_RUNS` (60,000), before reading any rows. `buildReport` produces Markdown and a JSON object together (summary, data quality, results by tool, comparison, failures, configuration, appendix). `compareColumns` implements the multi-column comparison. `buildCsv` and `csvFromMeasurements` produce one row per run. `exportBundle` creates the bundle that remote agents hand to `importBundle`.

### 4.9 Maintenance (`maintenance.js`)

| Job | Behaviour |
|---|---|
| Backup | Once per day (checked every 6 h and at start-up). Uses SQLite's incremental `backup()` (rate 256 pages per step), writes `perfwatch-YYYY-MM-DD.db.part`, then renames it into place. A second call while one runs shares the same promise. Old backups beyond `backupKeep` (7) are removed. |
| Retention | Looks only at artifact folders that exist, yielding to the event loop every 200 folders. Deletes raw files older than `retentionDays` (90). Metrics stay. Deletes logs older than 30 days and stale files in `tmp/`. |
| Storage info | Database size, free disk, backups. The artifacts size is measured in the background with async file calls and the Settings page shows the last value immediately. |
| Import | Validates a bundle, whitelists final statuses, truncates strings, caps rows at 100,000 and uses a unique `import:<bundleId>` slot so a duplicate is ignored. |

## 5. Data model

SQLite file `data/perfwatch.db`, WAL mode, `synchronous = NORMAL`, foreign keys on, 5 s busy timeout. Prepared statements are cached (LRU, 200).

```
plans ─┐                          settings(key, value)     meta(key, value: schema_version)
       │ plan_id                  api_usage(day, api, count)   cache(key, fetched_at, value)
k6_profiles ─┐                    logs(id, batch_id, ts, level, msg)
             │ profile_id
           batches ──< steps ──(step_id)──< measurements
              │  id, kind (audit|load), trigger, slot_id UNIQUE, status,
              │  config, env, progress, error, source, timestamps
              └──< phase_batches >── phases
```

| Table | Holds |
|---|---|
| `plans` | Name, JSON config (pages, devices, networks, runs, probe, PSI/CrUX, crawl, regions), JSON schedule, enabled. |
| `k6_profiles` | A saved load test (journey, type, limits, permission flag) and its optional schedule (`NULL` = manual only). |
| `batches` | One execution. `config` is a **snapshot** of the plan and load test at queue time, so later edits do not change history. `env` records versions and machine. `progress` is the live heartbeat. |
| `steps` | The planned work of a batch, with status, run counts and reason. |
| `measurements` | One row per run or call. `tool` is `lighthouse`, `psi`, `crux`, `probe` or `k6`. `metrics` and `env` are JSON; `artifact` points to the gzipped raw file; `warmup` marks uncounted runs. |
| `phases`, `phase_batches` | Named groups of batches. |
| `settings` | User-editable settings. Executables are excluded (see below). |
| `api_usage`, `cache` | Daily Google call counts and the CrUX cache. |
| `logs` | Per-batch and global log lines. |

Indexes: `idx_batches_status`, `idx_batches_plan`, `idx_steps_batch`, `idx_meas_batch`, `idx_meas_group (tool, url, device, network, region)` and `idx_meas_tool_time (tool, created_at, url, device, network, region)`.

**Migrations.** Version 1 is the `CREATE` statements and never changes. Later versions are entries in `MIGRATIONS` (v2 moves executables to `local-config.json`; v3 adds `idx_meas_tool_time`; v4 adds `k6_profiles.schedule`). Before applying any migration to a database with data, `VACUUM INTO backups/pre-migration-v<n>-<timestamp>.db` is taken. Each migration runs in its own `BEGIN IMMEDIATE` transaction and rolls back on failure. A database newer than the code is refused.

**Artifacts.** `data/artifacts/<batchId>/<name>.json.gz` holds the full per-run result (metrics, environment, top issues, main-thread profile). Reports link to them. Retention deletes the files after 90 days; the metrics rows remain.

**Local configuration.** `data/local-config.json` holds `chromePath`, `k6Path` and `regions`, the only settings that make PerfWatch start a program. They are read-only in the API (`cleanSettings` rejects changes) and the file is re-read when its modification time changes, so edits apply without a restart.

## 6. Statistics (`stats.js`, `presets.js`)

- **Per-test summary:** median (headline), min, max, standard deviation, coefficient of variation, P95 only with at least 20 samples, and n.
- **Metric definitions** (`METRICS`) hold units, good and poor thresholds, direction and the **minimum meaningful change** per metric.
- **Comparing two sets of runs** (`assessChange`): a change counts as better or worse only if it exceeds both the metric's minimum meaningful change (or 5% of the earlier value if larger) **and** the **Mann–Whitney U** test gives p < 0.05. The test is exact when there are no ties and both samples are small, and otherwise uses the normal approximation with tie and continuity correction. With fewer than 5 samples per side (4 batches for phases) the verdict is marked low confidence. Phases are compared on one median per batch, because runs within a batch share conditions.
- **Detectable change** (`detectableChange`): the smallest difference the observed spread could have shown, so "within noise" is never read as "no change".
- **Streaming accumulators:** `GroupAccumulator` keeps, per group (tool, url, device, network, region), only the numeric samples, a set of batch ids, benchmark values and version sets. `TrendBuilder` keeps the median, min, max and count per batch for each core metric. `thinTrend` limits a series to 400 points. `labGroups` wraps the accumulator for report code that has rows in memory.
- **Data quality flags** per group: failure rate, unstable runs (CV above `unstableCvPct`), machine speed variation (benchmarkIndex), mixed Lighthouse or Chrome versions. A group verdict is *Good*, *Needs attention* or *Unreliable*.
- **Field data** (`fieldRecords`) is the latest CrUX record per page and form factor and is reported separately.

## 7. Key flows

### 7.1 A scheduled batch

```
Scheduler tick ─► slotFor() ─► batch row (queued, slot_id) ─► Runner tick (2 s)
   ─► build steps ─► pre-flight ─► probe ─► CrUX ─► PSI
   ─► per region: connect ─► per test: [warm-up + N audits, retry once, circuit breaker] ─► disconnect
   ─► k6 (if configured) ─► finishBatch ─► status done | partial | failed
```

Each audit: write job file → fork `lh-child.js` → launch Chrome → Lighthouse → artifact `.json.gz` → IPC `done` → parent inserts a `measurements` row → kill process tree → delete the profile.

### 7.2 A Results request

```
GET /api/results ─► queue (one at a time) ─► Worker(read-only DB, 1 GB cap, 120 s)
   ─► stream rows ─► GroupAccumulator + TrendBuilder ─► groups, trend, field, verdict ─► JSON
```

### 7.3 Stop

```
POST /api/batches/:id/cancel ─► ctx.cancelled = true ─► control.kill()
   Lighthouse: kill process tree      k6: PATCH /v1/status (graceful), SIGINT/kill after 20 s
   ─► pending steps skipped "stopped by user" ─► batch cancelled, results so far kept
```

## 8. Reliability and security mechanisms

| Concern | Mechanism |
|---|---|
| Two servers on one data folder | Exclusive SQLite transaction on `instance.lock`, held for the process lifetime and released by the OS on any exit. |
| Crash during a batch | `recoverOnStartup`: batch → `interrupted`, steps closed, orphan processes killed, tmp cleaned. |
| Chrome left behind | Child kills Chrome if the parent disconnects; parent kills the tree after every audit; PID tracking with command-line markers for the next start. |
| Hung audit | Per-audit timeout (`lighthouseTimeoutSec`, default 150 s), process tree kill. |
| Dead or blocking site | Pre-flight reachability and challenge-page detection; circuit breaker per origin; k6 pre-flight refuses a target that answers nothing. |
| Broken Chrome | Four consecutive reachable failures across two pages skip the batch's remaining Lighthouse steps with the last error. |
| Duplicate runs | Wall-clock slot ids with a unique constraint (prefixed for load tests); a skip recorded if busy; Run now answers with the batch already waiting. |
| Server freezes | Results and large reports in a worker; backup is incremental; retention and size scans yield; reports are bounded by a run-count limit; Windows `taskkill` is not awaited. |
| Full disk | Free space is re-checked before each writing step; the batch stops cleanly with the reason, and a batch whose close could not be written is closed on a later tick. |
| Memory growth | Streaming accumulators, capped statement cache, capped logs and warnings, capped worker heap. Verified by long soak tests (see section 9). |
| Backup integrity | Written as `.part`, renamed when complete; migration backups before schema changes. |
| Command execution | Executable settings only from `local-config.json` or environment variables, never from the API. |
| Web access | Token auth (constant-time compare), `Host` allow-list, CSRF header, strict CSP and security headers, 25 MB body limit, import whitelist. |
| Honest measurement | Warm-up run, median, outlier flags, machine-speed tracking, version notes, minimum-change and significance rules, load-test caveats (CPU, CDN, rate limiting). |

## 9. Testing and validation architecture

| Layer | Location | Technique |
|---|---|---|
| Unit | `test/unit` | Pure logic: statistics, comparisons, scheduler and daylight saving, plan validation, k6 planning and parsing, crawler, probe, stall rules, soak and campaign judges. |
| Integration | `test/integration` | The real server, runner and database in a temporary data folder (`helpers/tmpdata.js` must be imported first). Lighthouse is replaced by `helpers/fake-lh-child.js` (real processes, scripted results) and k6 by `helpers/fake-k6.mjs`. Covers API security, runner state machine, faults, Google parsing, migrations, reports, Results limits and backup under writes. |
| End to end | `test/e2e` | Real Lighthouse in real Chrome, real k6 (contract test against the pinned version), every dashboard page in Chrome with console errors failing the test. |
| Performance | `test/perf` | Report build time, polling endpoint cost, and a year-scale benchmark (35,040 batches) with time and memory budgets. |
| Long runs | `scripts/` | `soak.js` (hours of back-to-back batches, dashboard polling, optional real Chrome and open browser), `validate-accuracy.js` (false-alarm and detection rates on real Lighthouse), `k6-capacity.js`, `faults-real.js`, and `campaign.js`, which runs them unattended and `campaign-report.js` turns the results into ranked findings. |

The judges that decide pass or fail on memory (`scripts/soak-judge.js`) use retained memory after forced garbage collection as the authoritative signal, with noise floors (1 MB retained and heap, 5 MB process size), a step-aware trend, and checks of dashboard peak size, listeners and heap. Their rules were calibrated on recorded real runs, which are kept as fixtures in `test/fixtures`.

## 10. Scale characteristics

Measured on a year of 15-minute batches (35,040 batches, 280,000 runs, about 340 MB database):

| Operation | Result |
|---|---|
| Dashboard endpoints | Under 100 ms. The status poll of a running 200-step batch: 16 SQL statements and 35 KB (28 and 63 KB before the poll sent only the current step's attempts and the lists were fetched in groups) |
| Results for a year | About 4 s, in a worker, without freezing the server |
| Longest server stall, reports included | About 40 ms (a 30-day overall report: 39 ms; 75 days: 18 ms) |
| Backup of a 126 MB database | Longest pause 70 ms |
| Start-up jobs | About 160 ms |
| Report | Up to 60,000 runs, built in a worker above 1,000 runs; larger requests get HTTP 413 with advice, refused in about 80 ms |

Long real runs showed no growth in retained memory beyond a small warm-up, no leftover Chrome processes and flat batch duration.

## 11. Extending PerfWatch

| To add… | Touch |
|---|---|
| A device or network profile | `src/presets.js` (`DEVICES`, `NETWORKS`). |
| A lab metric | `src/presets.js` (`METRICS`), `src/tools/lhr.js` (`extractMetrics`), and the display columns in `reports.js` and `public/assets/app.js`. |
| A new measurement tool | A module in `src/tools/`, a step type and block in `runner.js`, a `tool` value in `measurements`, a report section in `reports.js`, and a stall limit in `stallSeconds`. |
| A schema change | A new entry in `MIGRATIONS` and a bump of `SCHEMA_VERSION` in `db.js`, with a migration test. |
| A new API route | `route(...)` in `server.js`, input validation in the handler, and an integration test. |

## 12. Known limits

- A single process and a single batch at a time by design; PerfWatch is a monitor for a handful of sites, not a distributed testing service.
- All measurements are taken from one machine (plus optional VPN regions or remote agents), so CPU-relative throttling is comparable only on the same machine.
- LCP under simulated throttling is a weak detector of changes below about 270 ms; TTFB, FCP and TBT are reliable for small server-side changes.
- Pages built only with JavaScript links are not discovered by the crawler.
- Windows needs PowerShell for orphan detection; if processes cannot be inspected, none are killed.
- Known but unchanged, because none was observed in the long runs: slots missed while scheduling is paused or while the machine sleeps for more than 10 minutes leave no `skipped` row; the PSI and CrUX daily budgets reset at UTC midnight and are shared by all plans; a start page that redirects to another origin is measured and stored under the requested URL without a warning; if the exit-IP lookup fails at VPN disconnect, the return to the local connection cannot be confirmed.
