# PerfWatch

A local, lightweight web-performance monitor. PerfWatch runs Lighthouse repeatedly across devices and network speeds, adds Google PageSpeed Insights and real-user (CrUX) data, probes the network path, runs k6 load tests, and turns the results into statistically sound reports.

It is one Node.js process with a built-in SQLite database. There is no Docker, Redis or cloud account to set up, and everything works from the outside, so you need no server access to the site you test.

**Contents:** [Features](#features) · [Quick start](#quick-start) · [Using PerfWatch](#using-perfwatch) · [Load tests](#load-tests-k6) · [Other regions](#testing-from-other-regions) · [Reliability](#reliability) · [Configuration](#configuration) · [Data folder](#data-folder) · [Troubleshooting](#troubleshooting) · [Limits](#limits) · [Development and testing](#development-and-testing) · [Documentation](#documentation)

---

## Features

| Area | What you get |
|---|---|
| **Lab testing** | Lighthouse in real Chrome, any mix of phones, tablets, desktops and network profiles, several runs per test, optional warm-up run, simulated or applied throttling. |
| **Google data** | PageSpeed Insights (mobile and desktop) and CrUX real-user data, with a daily budget and caching. |
| **Network path** | Per page: DNS, connection and TLS time, TLS version, certificate expiry and trust, HTTP/2, redirects, compression, CDN cache state and origin response time. |
| **Page discovery** | Optionally follow links from your start pages to test more pages, with depth, page limit, scope and robots.txt rules. |
| **Load tests** | k6 smoke, load, stress, spike, soak, constant-rate and breakpoint tests, on their own schedule or at the end of a plan, with checks that the result is about your site and not your own machine or CDN. |
| **Statistics** | Medians, spread, outlier flags, trend charts, and comparisons that call a change better or worse only when it beats the normal variation between batches, not just between runs (prediction interval against earlier batches, Mann–Whitney test for phases, plus a minimum meaningful change). |
| **Reports** | Batch, phase, date-range and side-by-side comparison reports as Markdown, JSON or CSV. |
| **Scheduling** | Fixed intervals or set times of day in any timezone, for plans and load tests alike, with safe handling of daylight-saving changes and missed runs, and a warning when a batch cannot fit its interval. |
| **Regions** | VPN rotation on your computer, or a free remote agent on GitHub Actions. |
| **Operations** | Crash recovery, orphan cleanup, daily backups, retention, schema migrations and health endpoints. |

## Quick start

**Requirements**

| Need | Version | Notes |
|---|---|---|
| Node.js | 22.19 or newer | Check with `node --version`. |
| Google Chrome or Chromium | Any recent version | Found automatically. If it is somewhere unusual, set `chromePath` in `data/local-config.json` (see [Data folder](#data-folder)). |
| k6 | Optional | Only for load tests. Install from [grafana.com/docs/k6](https://grafana.com/docs/k6/). |
| Google API key | Optional, free | Only for PageSpeed Insights and CrUX. |

**Install and start**

```bash
cd perfwatch
npm ci
npm start
```

The terminal prints a link such as `http://127.0.0.1:8787/?token=…`. Open it. The token signs you in, your browser remembers it, and it is also saved in `data/access-token`.

Start it in the background, stop it from another window, check that it is running and see where the data lives in [CMD.md](CMD.md). Stop PerfWatch with `Ctrl+C`. Scheduled tests only run while it is running, so keep it open or [run it as a service](#running-it-permanently).

- **Windows:** use PowerShell or Command Prompt. The commands are the same.
- **macOS:** if Chrome is not found, set `"chromePath": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` in `data/local-config.json`.
- **Linux server:** install Chromium (`sudo apt install chromium`) or Google Chrome.

**First-time setup (optional, 5 minutes)**

1. **Settings → Google data:** create an API key in Google Cloud Console with the *PageSpeed Insights API* and *Chrome UX Report API* enabled, and paste it in. It is never shown again. You can use the `GOOGLE_API_KEY` environment variable instead.
2. **Settings → Load testing:** if k6 is installed normally there is nothing to do. Otherwise set `k6Path` in `data/local-config.json`. Review the safety limits (most users, longest test, most requests per second).

Any site can be tested. There is no allow-list.

## Using PerfWatch

### 1. Create a plan

**Plans → New plan.**

| Field | Choice |
|---|---|
| Pages to test | One full URL per line. |
| Go deeper | Optionally discover linked pages ([below](#discover-linked-pages)). |
| Devices | Any mix of phones, tablet and desktops. Each has a screen size and a CPU slowdown. |
| Networks | Slow 3G to 5G, Wi-Fi, cable, or no throttling. |
| Runs per test | **5 is recommended.** Odd numbers give a clean median. 1 to 10 allowed. |
| Warm-up run | On by default. One extra first run warms server caches. It is stored but not counted. |
| Throttling | *Simulated* is the most consistent (default). *Applied* is slower and closer to a real slow connection. |
| Regions | This computer, plus any [VPN regions](#option-a-vpn-rotation-on-this-computer). |
| Google data | PageSpeed Insights (mobile and/or desktop) and CrUX. PSI can be limited to once every N hours per page (new plans: 6), which also spreads the daily budget through the day. |
| Network path check | On by default. 3 small requests and about 1 second per page. |
| Load test | Optionally run a k6 load test at the end of every batch. |
| Priority | Critical, normal or low. Decides which waiting batch runs next; a batch that is already running is never interrupted. |
| Schedule | A fixed interval (15 minutes to daily) or set times of day, in any timezone, on chosen weekdays. |

Each combination of page × device × network × region is one *test*, run the number of times you chose. The form shows the total and an estimated duration as you type (including an attached load test), and warns when a batch would take longer than its interval, because the slots it cannot make are skipped. Press **Run now** to start at once, or let the schedule run it. Pressing it again while that batch is still waiting or running does not queue a second one.

**Several sites:** one plan per site is the simplest layout. **Clone** on the Plans page opens a new plan prefilled from an existing one, so a second site is a copy with a different URL.

**Tiers (frequent critical pages plus a thorough sweep):** make two plans for the site. A small *critical* plan (your key pages, one or two devices, 3 to 5 runs) every 15 minutes with priority **Critical**, and a *comprehensive* plan (all pages, all devices and networks) once a day or week at a quiet hour. Keep the critical plan's pages and settings fixed so its history stays comparable. Batches run one at a time and a running batch is never interrupted, so a comprehensive batch that takes 5 hours makes a 15-minute plan skip about 20 slots; the Plans page and the plan form warn when that will happen (and when the plans together need more than 80% of the day). Split a long sweep into several smaller plans, or run it less often.

#### Discover linked pages

Tick **Also test pages linked from these pages** to test more than the start URLs.

| Setting | Meaning |
|---|---|
| Link depth (1–10) | 1 = pages the start page links to, 2 = pages those link to, and so on. |
| Maximum pages (1–200) | Discovery stops here, nearest pages first. Start with 10–30: every page is tested on every device and network. |
| Stay inside | *The start page's folder* or *the whole site* (same domain). |
| Ignore query strings | Treats `/page?sort=new` as `/page`, so filters and calendars cannot create endless pages. |
| Respect robots.txt | Skips pages the site asks crawlers not to visit. |
| Skip URLs containing | Text patterns to leave out, such as `/tag/` or `logout`. |

Discovery runs at the start of every batch, so new pages are picked up automatically. Overview shows how many pages were found, the deepest level reached, whether the limit was hit, and what was skipped. PSI and CrUX use only the start pages, to protect your daily Google budget.

### 2. Watch progress

**Overview** shows the running batch live: every step with its status, one tile per run (grey dashed for the warm-up, blue when done, red when failed, striped while running), a live log, the elapsed time and **Stop batch**. For load tests it shows a progress bar, active users and completed journeys.

**Pause scheduling** stops new scheduled batches. It does not stop a batch that is already running.

One batch runs at a time. If a plan's next slot arrives while its previous batch is still queued or running, that slot is recorded as *skipped*, and Overview shows how many slots were skipped in the last 24 hours and for which plans. Repeated skips mean the plan is too big for its interval.

### 3. Read results

**Results** lists every test with its median score, LCP, TBT and CLS, a rating and a data-quality verdict. Filter by period, source, **site**, **plan**, page, device, network and region; the real-user section follows the page and site filters. Two plans that test the same page share a row until you pick one of them. Select a test to see:

- A trend chart of the median per batch, with the min-to-max range shaded and the good/poor thresholds marked.
- Every metric with median, min, max, standard deviation, CV (variation between runs), P95 (only from 20 runs) and n (the number of runs behind it).
- Real-user CrUX data, shown separately and never averaged with lab data.

PerfWatch uses the **median** because one slow run (a CPU spike, a slow server response) would distort an average. Outliers are flagged and kept, never deleted.

### 4. Phases, comparisons and reports

A **phase** is a named group of batches, such as *Baseline* and *After image optimisation*. Create one under **Reports and phases → New phase** and tick its batches. Membership can change at any time. Reports are recalculated from the raw runs instantly and nothing is re-tested.

**Known-good baseline.** Mark one phase as the baseline (tick *Use as the known-good baseline* in the phase form; it needs at least 4 batches measured the same way). Every batch report is then also judged against it, in an extra section *Against the baseline*. The rolling reference below follows your page, so a slow decline can become its "normal"; the baseline does not move. The section shows, per test, the baseline value, the range it varies in, this batch, and how far the recent batches have drifted from the baseline, and it names a *Gradual decline* when they sit beyond the metric's minimum change on the wrong side. Its verdicts use the same calibrated rule and are left out when fewer than 3 baseline batches were measured alike. In the simulation (`node scripts/simulate-stats.js`), a page losing a quarter of the minimum change per batch is caught 25–47% of the time on a noisy metric and always on a quiet one by a 6-batch baseline, against 8–12% and about 1–4% by the rolling reference, with false alarms of 3% or less.

**Compare** puts 2 to 12 batches or phases side by side. A comparison shows:

- **At a glance:** one row per column with the median score, LCP, TBT and CLS across the tests present in *every* column, so each column describes the same pages.
- **Test by test:** for every test in at least two columns, the median per column, the best value in bold, and the change in units and percent. A change is called better or worse only when it is bigger than the metric's minimum meaningful change (score 3 points, LCP and FCP 100 ms, Speed Index 200 ms, TBT and server response 50 ms, CLS 0.02) or 5% of the earlier value, whichever is larger, **and** it is outside the normal variation, which depends on what is compared:
  - **A batch against earlier batches** (batch reports, and a comparison of 4 or more batches): the last batch is judged against the earlier batches of the same plan. The *Expected range* column is a 95% prediction interval built from those batches' medians, so the batch-to-batch variation of *your* page is measured, not assumed. It needs at least 3 earlier batches that were measured alike with at least 3 good runs each; others are left out and the report says why. Up to 12 earlier batches are used.
  - **Phases:** one median per batch on each side (Mann–Whitney test, p < 0.05), with a 95% interval for the size of the change. At least 4 batches per phase are needed.
  - **Two single batches, or fewer than 3 usable earlier batches:** the runs of the two are compared, but runs inside a batch share their conditions, so the result is marked *(indicative)*: it can be a coincidence and is never counted in a headline.

  With fewer than 5 runs per side (or fewer than 4 batches per phase) a change is shown as *low confidence*. When runs vary a lot, the report states how big a change those runs *could* have shown, so *Within noise* is never mistaken for *no change*.
- **Comparability.** A change is only called better or worse when the two columns were measured alike. If the measurement itself differs (device emulation or network throttling values, throttling method, Lighthouse major version), the row reads *Not comparable* and says why. If something that can move the numbers differs (Chrome major version, a Lighthouse minor version, the warm-up on in one column only, test machine speed more than 20% apart, the page ending at a different address), the direction is kept but marked *(conditions differ)* and not counted in the headline. Different run counts and tests missing from some columns are noted.

**How much evidence is a comparison?** The runs of one batch are taken back to back under the same conditions (machine load, server and CDN state), so they are not independent evidence. Pooling the runs of two single batches overstates confidence when the runs share a lot of their variation. A known-truth simulation (`node scripts/simulate-stats.js`) measures it for a noisy metric such as simulated LCP: pooled runs false-alarm 3% of the time when runs are independent, about 13% when a fifth of the variation is shared within a batch, 29% at half and 55% at four fifths. The rules above hold 4–6% at every level of sharing. The price is power: against its own batch-to-batch variation, one batch of 5 runs shows a 200 ms LCP shift only about 10–25% of the time on a noisy page (metrics such as TTFB, TBT and CLS, whose variation is far below their minimum change, are caught every time). A *Within noise* row therefore says how big a change it could show and how many batches a phase comparison needs; use phases for small changes.

**The headline** of a comparison report always gives the counts (LCP got better in X, worse in Y). It only says *Got worse* or *Got better* when that side leads by at least 2 tests and 20% of the tests (one test for a single-page site), counting calibrated rows only, so one coincidental test among many does not flip it. Between single batches it says *Indicative only*. `npm run validate:accuracy -- --url https://your.site/` measures how much your own page shares.

> **Which metrics detect small changes?** In a 12-batch accuracy test, a +300 ms server delay moved simulated LCP by only about 150 ms, less than LCP's normal batch-to-batch noise (about 270 ms). More runs did not help. Time to First Byte, First Contentful Paint and Total Blocking Time caught their regressions 12 times out of 12. Judge small server-side changes with those, and keep the default of 5 runs.

Every report has the same structure:

| Part | Contents |
|---|---|
| Header | Period, timezone, batches, generated time, report ID |
| 1. Summary | Verdict (Good / Needs attention / Unreliable) and key findings in plain language |
| 2. Data quality | Scheduled slots planned, ran, skipped (busy) and missed; batches completed; run counts, failures, versions, machine speed, warnings, a page that ended at a different address |
| 3. Results | Lab (Lighthouse), lab (PSI), field (CrUX), load (k6) and network path, plus top opportunities and where main-thread time went for the 25 slowest tests |
| 4. Comparison | This batch next to earlier batches, or all phases side by side |
| 5. Failures and skips | Every failed or skipped step and run, with the reason |
| 6. Configuration | Exactly what was tested, on which machine and versions |
| 7. Appendix | Every individual run, with a link to its raw file |

Download as **Markdown**, **JSON** (everything, for tools) or **CSV** (one row per run). The overall report takes a date range and can be limited to one site or one plan. A report covers up to 60,000 runs (about 78 days of 15-minute batches with 3 pages). For longer periods, choose a shorter range or a phase.

### Guide inside the app

The **Tour** button (bottom right of every page, or press `?`) explains the page you are on in a few lines per control. Switch **Highlight** on to outline and number those controls on the page, or off to read the list only. The **Tour** button starts a walk at step 1 of the page you are on and carries on through the pages after it (Overview, Plans, Results, Load tests, Reports, Settings, Guide), with a spotlight on each control; pressing it again restarts the walk. The right and left arrow keys go next and back, and **Close** or `Esc` closes it. The **Guide** entry in the menu opens the full manual (its **Take a Tour** button walks the whole app from the Overview): quick start, how to read the Data quality labels and the verdicts (*Within noise*, *indicative*, *Not comparable*), the baseline, the load-test verdicts and a glossary. The guide text lives in `public/assets/guide.js`.

## Load tests (k6)

**Load tests → New load test.** Build a *journey*: the requests each simulated user makes, with pauses, an expected status code and optionally text the page must contain.

| Type | Use it to |
|---|---|
| Smoke | Check the journey works (1–2 users, 1 minute). Always run this first. |
| Load | Measure normal peak traffic: ramp up, hold, ramp down. |
| Stress | Step through 50%, 100%, 150% and 200% of your user count to see where it degrades. |
| Spike | Jump suddenly from a small baseline to full load. |
| Soak | Hold steady load for a long time. From the outside you only see response times creeping up, so about 5 users for a few hours is enough. |
| Constant rate | Start a fixed number of journeys per second whatever the response time. |
| Breakpoint | Raise the rate until a limit fails, then stop, to find maximum capacity. Capacity is the highest rate the site completed over 5 seconds. |

Set pass limits (95th and 99th percentile response time, failed requests, checks). The report shows requests per second, the latency distribution, where time goes (connecting, TLS, server wait, receiving), per-step numbers and each limit's result.

**Running it:** press **Run** on the Load tests page, attach it to a plan so it runs after the audits, or give it a **schedule of its own** in the load-test form. A scheduled load test runs as its own batch, independent of any plan, and sends its traffic unattended, so keep it small and point it only at sites you own. **Clone** copies an existing load test as a starting point.

**Every load test gets one verdict.** *Valid*: the site was measured and every limit held. *Failed*: the site was measured and a limit was not met (or a breakpoint test stopped the ramp). *Inconclusive*: something other than the site shaped the result, so no capacity figure is printed. A constant-rate test is also inconclusive when it did not reach its target rate (*Target rate reached at least*, default 95%), because the offered load was then not what you asked for.

**Is the result really about your site?** The verdict checks the things that quietly make a load test measure something else, and the report says which one applied:

- **Your own computer was the bottleneck.** Its CPU is sampled during the test; above 80% on average (or 95% at a peak) the response times may be your machine's. k6's count of journeys it could not start is shown too.
- **You tested the CDN, not your server.** Responses are counted as cache hits or misses from the CDN's headers.
- **The host started refusing you.** 403 and 429 answers are counted separately, because a "breaking point" caused by rate limiting is your host's protection, not your capacity.

**Safety.** Each load test needs you to tick *I own these sites or have permission to load test them*. Tests are refused if they exceed your limits, run last and alone in a batch, and can be stopped at any time through k6's own API, so results up to that moment are kept. A load test whose target does not answer at all is not started. If PerfWatch is killed during a test, k6 is stopped on the next start. Only test sites you own or have written permission to test. Many hosts and CDNs treat heavy traffic from one address as an attack, and shared hosting often forbids load tests, so check your provider's policy and start with a smoke test.

## Testing from other regions

Both options are free and optional.

### Option A: VPN rotation on this computer

Regions run commands on your computer, so they are set in `data/local-config.json`, never from the browser. For each region give an id (for example `vpn-nl`), the expected country code and the commands that connect and disconnect your VPN, using your VPN's own command-line tool:

```json
{
  "regions": [
    { "id": "vpn-nl", "label": "Netherlands (VPN)", "country": "NL", "connect": "protonvpn connect --country NL", "disconnect": "protonvpn disconnect", "settleSec": 8 }
  ]
}
```

Changes are picked up by the next batch without a restart. For each region PerfWatch connects, confirms the exit country and that your IP changed, checks the pages are not behind a challenge page, runs the tests, disconnects, and confirms you are back on your own connection. If it cannot get back, the batch stops so later "local" results are never polluted. VPN results include the VPN's extra delay, are labelled with the region id, and should be compared only with each other.

### Option B: a remote agent on GitHub Actions

1. Put this folder in a GitHub repository.
2. Edit `agent-plan.json` (pages, devices, networks, runs).
3. Run the workflow `.github/workflows/remote-agent.yml` with *Run workflow* on GitHub. To run it every 6 hours, uncomment the `schedule` lines in the file.
4. Download the `perfwatch-bundle` artifact and import it with `node src/cli.js import <file>` (or `POST /api/import`). Importing the same bundle twice is ignored.

The same agent runs on any machine:

```bash
npm run agent -- run --plan agent-plan.json --region oracle-fra --out bundle.json
npm run agent -- import bundle.json     # on your main computer
```

## Reliability

- **One batch at a time.** Lighthouse, PSI and k6 never overlap, so they cannot distort each other.
- **Pre-flight checks** before each batch: disk space, Chrome and k6 present, pages reachable, Google budget left.
- **Isolated runs.** Every audit gets its own process and fresh Chrome profile with a time limit. Chrome is always closed afterwards, even if PerfWatch crashes.
- **One automatic retry** per failed run. Every failure is recorded and shown.
- **Dead hosts are detected.** If a site stops answering mid-batch, its remaining pages are skipped instead of burning minutes on timeouts.
- **A broken Chrome is detected.** If four audits in a row fail across two pages while the pages answer, the remaining Lighthouse steps of the batch are skipped with the last error, instead of two attempts per run per page at up to 150 s each.
- **Failed batches count as errors**, so the sidebar and `GET /api/health` show them. A deleted load test still appears in its plan's batches as a skipped step with the reason. A PSI or CrUX step skipped for budget or a missing key is a quota decision and does not make the batch partial.
- **The network check cannot hang a batch.** Each request and the whole check have absolute time limits, so a server that keeps dripping its response is cut off.
- **Missed runs are recorded.** Slots that passed while scheduling was paused, the computer slept or PerfWatch was not running are stored as skipped (with the reason), so a report can say how many scheduled slots were planned and how many ran.
- **A full disk stops a batch cleanly.** Free space is checked before every step that writes, not only at the start; below the limit the remaining steps are skipped with the reason and the batch is closed normally with what it measured.
- **Crash recovery.** After a restart an unfinished batch is marked *interrupted* with its results kept, and leftover Chrome and k6 processes are stopped (only processes that carry a PerfWatch marker).
- **Stuck batches are flagged** on Overview when a step makes no progress for longer than it legitimately could.
- **One server per data folder,** enforced by an operating-system lock that is released even after a crash, so there is no stale lock file to delete.
- **No double runs.** Each scheduled slot has a unique id, including across daylight-saving changes. A slot is skipped and recorded if the previous batch is still running.
- **Raw data is never edited.** Statistics and reports are always calculated from it. Each batch and run records Lighthouse and Chrome versions, machine speed (benchmarkIndex), operating system and settings.
- **Daily database backup,** keeping the last 7. It copies a few hundred pages at a time so the server keeps answering (a 126 MB database: longest pause 70 ms), and it is written under a temporary name and moved into place only when complete.
- **Retention.** Raw run files are deleted after 90 days, except those of batches that belong to a phase (the baselines you compare against); a report says when a raw file is gone. Metrics and batch records are kept forever.
- **Long histories stay usable.** Tested with a year of 15-minute batches (35,040 batches, 280,000 runs, 340 MB): dashboard pages answer in under 100 ms and the Results page for a year takes about 4 seconds without slowing anything else. Large reports and the Results page are built in a separate thread, so nothing freezes the server for more than a few tens of milliseconds (a 75-day report used to stop it for 1.5 seconds). A request too big to analyse gets an explanation instead of an error.
- **Safe upgrades.** A newer PerfWatch upgrades the database in place after taking a backup (`backups/pre-migration-…`), and an older one refuses to open a newer database.
- **Safe imports.** An imported bundle is always stored as a finished batch and can never queue or start work.
- **Visible errors.** The sidebar shows the errors logged in the last 24 hours. `GET /api/health` reports the same count without signing in.

## Configuration

### Running it permanently

- **Linux:** a systemd service that runs `npm start` in this folder.
- **Windows:** Task Scheduler, "At log on", running `npm start`.
- **macOS:** a launchd agent, or leave a terminal open.

To reach it from another computer on a network you trust:

```bash
HOST=0.0.0.0 PERFWATCH_ALLOWED_HOSTNAMES=my-pc.local npm start
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port. |
| `HOST` | `127.0.0.1` | Interface to listen on. |
| `PERFWATCH_ALLOWED_HOSTNAMES` | none | Extra host names accepted in the `Host` header. |
| `PERFWATCH_DATA` | `./data` | Data folder. |
| `GOOGLE_API_KEY` | none | PSI and CrUX key (overrides the one in Settings). |
| `PERFWATCH_CHROME_PATH`, `PERFWATCH_K6_PATH` | none | Override `local-config.json`. |
| `PERFWATCH_RESULTS_MEM_MB` | `1024` | Memory limit for the Results page and large reports (each is built in its own thread). |
| `PERFWATCH_REPORT_MAX_RUNS` | `60000` | Largest report, in runs. |
| `PERFWATCH_REPORT_INLINE_RUNS` | `1000` | Reports with fewer runs are built in the main thread; larger ones in a separate thread (`0` sends all of them there). |

## Data folder

```
data/
  perfwatch.db        configuration, batches, runs and statistics (SQLite, WAL mode)
  local-config.json   programs PerfWatch may start: chromePath, k6Path, regions (optional, edit by hand)
  artifacts/          compressed raw result of every run, one folder per batch
  backups/            daily database copies
  tmp/                working files of the run in progress (cleaned automatically)
  access-token        your sign-in token
  instance.lock       single-instance lock (held by the running process)
```

`local-config.json` holds everything that makes PerfWatch start a program, so nobody can change it from the browser, even with the token:

```json
{ "chromePath": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "k6Path": "k6", "regions": [] }
```

To move PerfWatch to another computer, stop it and copy the whole `data` folder. To start over, stop it and delete the folder.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Chrome was not found" | Install Chrome, or set `chromePath` in `data/local-config.json`. |
| "k6 was not found" | Install k6, or set `k6Path` (full path to the program) in `data/local-config.json`. |
| "… can only be changed in local-config.json" | Chrome and k6 paths and VPN regions are edited in that file, not in Settings. |
| Load test "Not ready" | Open it and tick the permission box (once per load test). |
| Load test skipped: "Nothing answers at …" | The target did not respond. Check the URL and your connection. |
| "Lighthouse failed 4 times in a row while the page was reachable" | Chrome or Lighthouse is failing on this machine, not the site. Check that Chrome starts, that `chromePath` is right, and the last error in the step. |
| "N scheduled runs skipped in the last 24 hours" | A batch was still running when its next slot came. Widen the interval, or make the plan smaller (fewer pages, devices, networks or runs). |
| Load test skipped: "Load test #N no longer exists" | The plan points at a deleted load test. Edit the plan and choose another. |
| Report refused as too large | Choose a shorter period or a phase (limit: 60,000 runs). |
| Results page says the period is too large | Choose a shorter period. |
| Discovery finds fewer pages than expected | Raise link depth or maximum pages, choose *the whole site*, and note that pages built only by JavaScript are not followed. |
| Results marked *Unstable* | Close other heavy programs, keep the computer plugged in, use *Simulated* throttling, raise runs to 7 or 9. |
| "Test machine speed varied" | The computer was busy during the batch. Same fixes. |
| PSI skipped | The daily budget is used up, or no API key is set. |
| CrUX shows no data | The page has too little Chrome traffic for Google to report. |
| "PerfWatch is already running" | Another copy uses the same data folder. Stop it first. |
| Forgot the token | Open `data/access-token`. |
| Port already in use | `PORT=8790 npm start` |

## Limits

- **Device emulation is Chrome-based.** iPhone and iPad presets copy the screen and identity, not Safari's engine.
- **CPU slowdown is relative to this computer.** Compare results from the same machine and watch the machine-speed figure in Data quality.
- **Lab and field data measure different things.** Lighthouse is one controlled visit; CrUX is weeks of real visitors. They are kept separate on purpose.
- **PSI runs on Google's servers** in a location Google picks. Use it as a cross-check, not a replacement for local runs.
- **Everything is measured from outside.** You see response times and errors, never your server's CPU, memory or database.
- **LCP is a weak detector of small changes** on simulated throttling (see the note under [Compare](#4-phases-comparisons-and-reports)).
- **Every audit starts with a cold browser cache** (a fresh browser profile with storage cleared). The warm-up run only warms the server and the CDN. Repeat-view testing with a warm browser cache is not offered.
- **Backups contain the database only.** Raw run files are not copied (they are derived evidence and expire); a restore test starts a server on a restored copy.

## Development and testing

The tests use Node's built-in runner, so no test framework is installed.

| Command | What it proves | Time |
|---|---|---|
| `npm test` | 260 unit and integration tests: statistics and comparison rules, scheduler (daylight saving), plan and k6 validation, crawler, runner state machine (retry, timeout, Stop, crash recovery, pre-flight, dead-host and broken-Chrome handling), scheduler (one batch per slot, skips, load tests on their own), PSI/CrUX parsing, API security, imports, migrations, fault injection, Results and backup under load. Lighthouse and k6 are replaced by scripted stand-ins that use real processes, so Chrome is not needed. | ~35 s |
| `npm run test:e2e` | One real Lighthouse run in real Chrome, a real k6 run (if installed), and every dashboard page opened in Chrome in light and dark mode, failing on any console error. | ~2 min |
| `npm run test:perf` | Report build time on 12,000 runs, cost of the endpoints the dashboard polls (including SQL statements per poll while a large batch runs), and a year-scale benchmark (35,040 batches) with time, freeze and memory budgets for Results, reports, backup and start-up. | ~1 min |
| `npm run validate:accuracy` | Real-Lighthouse check of the comparison rule on this machine: false alarms between identical batches (target ≤ 5%), detection of known +300 ms regressions, and how much variation the runs of one batch share (ICC). With `--url https://your.site/` it measures your own page (false alarms and ICC only). Suggests minimum-change values. | 30–90 min |
| `node scripts/simulate-stats.js` | Known-truth simulation of the comparison rules (the production code, seeded): false alarms and power for single batches, phases, a batch against its history and the report headline, against how much of the variation the runs of a batch share. Seeded, no browser, no database. | 15 s |
| `npm run soak` | Back-to-back batches for 6 hours with the scripted stand-in. Samples `GET /api/diagnostics` every minute and prints PASS only if memory, handles, temp folder and database growth stay flat and no errors are logged. Options: `--real` (real Chrome), `--poll`, `--browser` (dashboard open), `--hours`, `--url`. | 6 h |
| `npm run k6:capacity` | Real k6 against a server of known capacity: checks capacity figures and counters. | ~30 min |
| `npm run faults:real` | Real-stack fault injection: kill -9 mid-audit and mid-k6, Stop, site outage, second server. | ~20 min |
| `npm run campaign` | All of the above in sequence, unattended (about 4 hours), with a ranked findings report in `campaign-results/`. `--smoke` runs a 25-minute version; `--verify` runs only endurance and soak. | 4 h |

**Code map (optional).** `graphify` builds a local knowledge graph of the code (`graphify update .`, code-only, no network, output in the gitignored `graphify-out/`) so questions such as `graphify query "how does a batch report reach the baseline"` return a small subgraph instead of file dumps. `CLAUDE.md` tells Claude Code to use it; `.graphifyignore` keeps data and results out.

CI (`.github/workflows/ci.yml`) runs `npm test` on Windows, macOS and Linux with Node 22 and 24, and `npm run test:e2e` on Windows and Linux.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): how the system is built: components, data model, request and batch flows, statistics, reliability mechanisms and design decisions.
