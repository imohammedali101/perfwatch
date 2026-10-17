# PerfWatch

A lightweight, local performance testing system. It runs Lighthouse repeatedly across phones, desktops and network speeds, adds Google's PageSpeed Insights and real-user (CrUX) data, runs k6 load tests, and turns everything into structured reports. It runs as one Node.js process with a built-in database: no Docker, no Redis, no cloud account.

---

## 1. Requirements

| Need | Version | Notes |
|---|---|---|
| Node.js | 22.19 or newer | Check with `node --version`. Download from nodejs.org. |
| Google Chrome or Chromium | Any recent version | Found automatically. Set `chromePath` in `data/local-config.json` if it is somewhere unusual (section 12). |
| k6 | Optional | Only for load tests. See grafana.com/docs/k6 for install steps. |
| Google API key | Optional, free | Only for PageSpeed Insights and CrUX. |

## 2. Install and start

```bash
cd perfwatch
npm ci          # installs the two pinned dependencies (Lighthouse, chrome-launcher)
npm start
```

The terminal prints a link like `http://127.0.0.1:8787/?token=…`. Open it; the token signs you in and is remembered by your browser. The token is also saved in `data/access-token`.

To stop PerfWatch, press `Ctrl+C`. Scheduled tests only run while PerfWatch is running, so keep the terminal open, or run it as a background service (section 11).

**Windows:** use PowerShell or Command Prompt, the commands are the same.
**Mac:** if Chrome is not found, set `"chromePath": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` in `data/local-config.json`.
**Linux server:** install Chromium (`sudo apt install chromium` or Google Chrome's `.deb`).

## 3. First-time setup (5 minutes)

1. **Settings → Google data (optional).** In Google Cloud Console, create a project, enable *PageSpeed Insights API* and *Chrome UX Report API*, create an API key, and paste it here. The key is never shown again after saving. You can instead set it with the `GOOGLE_API_KEY` environment variable.
2. **Settings → Load testing (optional).** If k6 is installed normally there is nothing to do; otherwise set `k6Path` in `data/local-config.json`. Adjust the safety limits (most users, longest test, most requests per second).
3. Save. Any site can be tested; there is no list of allowed sites.

## 4. Create a plan

**Plans → New plan.**

| Field | What to choose |
|---|---|
| Pages to test | One full URL per line, any site. |
| Go deeper | Optionally discover linked pages automatically (section 4a). |
| Devices | Any mix of phones, tablet and desktops. Each device has a screen size and a CPU slowdown. |
| Networks | Slow 3G to 5G, Wi-Fi, cable, or no throttling. |
| Runs per test | **5 is recommended.** Odd numbers give a clean median. 1 to 10 allowed. |
| Warm-up run | On by default. One extra first run warms server caches; it is stored but not counted. |
| Throttling | *Simulated* is the most consistent and the default. *Applied* is slower and closer to a real slow connection. |
| Regions | This computer, plus any VPN regions you set up (section 9). |
| Google data | PageSpeed Insights (mobile and/or desktop) and real-user CrUX data. |
| Network path check | On by default. Per page: DNS, connection and TLS time, TLS version, certificate expiry and trust, HTTP/2, redirects, compression, CDN cache state, and your origin's own response time (a cache-busting request reaches the server behind the CDN). 3 small requests and about 1 second per page. |
| Load test | Optionally run a k6 load test at the end of every batch. |
| Schedule | A fixed interval (every 15 minutes to daily) or set times of day, in any timezone, on chosen weekdays. |

Every combination of page × device × network × region becomes one *test*, run the number of times you chose. The form shows the total and an estimated duration as you type, so you can keep a batch to a sensible size.

Press **Run now** to start immediately, or let the schedule run it.

### 4a. Go deeper: discover linked pages

Tick **Also test pages linked from these pages** to test more than the start URLs.

| Setting | Meaning |
|---|---|
| Link depth (1–10) | 1 = pages the start page links to. 2 = pages those link to, and so on. |
| Maximum pages (1–200) | Discovery stops here, nearest pages first. Start with 10–30: every page is tested on every device and network, the chosen number of times. |
| Stay inside | *The start page's folder* (start at `/blog/` and only `/blog/…` is followed) or *the whole site* (same domain). |
| Ignore query strings | Treats `/page?sort=new` as `/page`, so filters and calendars cannot create endless pages. |
| Respect robots.txt | Skips pages the site asks crawlers not to visit. |
| Skip URLs containing | Text patterns to leave out, such as `/tag/` or `logout`. |

Discovery runs at the start of every batch, so new pages are picked up automatically. Its step on Overview shows how many pages were found, the deepest level reached, whether the page limit was hit, and what was skipped (outside scope, robots.txt, files such as PDFs, failed links). Reports list every page tested. PSI and CrUX still use only the start pages, to protect your daily Google budget.

## 5. Watch progress

**Overview** shows the running batch live:

- Each step in order, with its status.
- One tile per run: grey dashed for the warm-up, filled blue when done, red when failed, striped while running.
- A live log, the elapsed time, and **Stop batch**.
- For load tests: a progress bar, active users and completed journeys.

**Pause scheduling** stops new scheduled batches. It does not stop a batch that is already running; use **Stop batch** for that.

## 6. Read results

**Results** lists every test with its median score, LCP, TBT and CLS, a rating, and a data-quality verdict. Select a test to see:

- A trend chart of the median per batch, with the min-to-max range shaded and the good/poor thresholds marked.
- Every metric with median, min, max, standard deviation, CV (variation between runs), P95 (only from 20 runs upward) and n (the number of runs behind it).
- Real-user CrUX data, shown separately and never averaged with lab data.

**Why the median:** a single slow run (a CPU spike, a slow server response) would distort an average. The median ignores it. Outliers are flagged and kept, never deleted.

## 7. Phases and reports

A **phase** is a named group of batches, such as *Baseline* and *After image optimisation*.

1. **Reports and phases → New phase.** Tick the batches that belong to it.
2. Edit membership any time. Reports are recalculated from the raw runs instantly; nothing is re-tested.
3. Open a phase report. Its comparison section puts all phases side by side.

### Comparing across batches

**Reports and phases → Compare** puts 2 to 12 batches or phases side by side. Tick them (or press *Pick the latest 5*) and choose **Compare selected**. Every batch page also has **Compare with recent batches**.

A comparison shows:

- **At a glance:** one row per batch or phase with the median score, LCP, TBT and CLS across the tests present in *every* column (so each column describes the same pages), and its verdict.
- **Test by test:** for every test that appears in at least two columns, a row per metric with the median in each column. The best value is in bold, and the change runs from the first to the last column with data, shown in units and percent. A change is called better or worse only when both hold:
  - it is bigger than the metric's minimum meaningful change (score 3 points, LCP and FCP 100 ms, Speed Index 200 ms, TBT and server response 50 ms, CLS 0.02) or 5% of the earlier value, whichever is larger; and
  - the runs on each side differ significantly (Mann–Whitney test, p < 0.05). Phases are compared using one median per batch, because runs within a batch share the same conditions.

  With fewer than 5 runs per side (or fewer than 4 batches per phase) a change is shown as *Better/Worse (low confidence)*. Run `npm run validate:accuracy` to check these thresholds on your own machine (section 15).

  When runs vary a lot, the report also says how big a change those runs *could* have shown (for example "These runs vary too much to show changes smaller than 0.25 s for Largest Contentful Paint"), so *Within noise* is never mistaken for *no change*. More runs per test narrow that figure: roughly, twice the runs shows changes about 30% smaller. In a 12-batch accuracy test a +300 ms server delay moved simulated LCP by only about 150 ms, which is smaller than LCP's normal batch-to-batch noise (about 270 ms): it was called Worse in 9 of 12 comparisons with 5 runs and 6 of 12 with 7, so more runs did not help. LCP is a weak detector of small changes; Time to first byte, First Contentful Paint and Total Blocking Time caught their regressions 12 of 12 times. Judge small server-side changes with those, and keep the default of 5 runs.
- **Notes** when columns used different Lighthouse or Chrome major versions, different emulation or throttling values, different run counts or throttling methods, and when a test is missing from some columns.

A batch report automatically compares the batch with up to 5 previous batches of the same plan. Phase and overall reports compare all phases (up to 12).

Every report (single batch, phase, or overall date range) has the same structure:

| Part | Contents |
|---|---|
| Header | Period, timezone, batches, generated time, report ID |
| 1. Summary | Verdict (Good / Needs attention / Unreliable) and key findings in plain language |
| 2. Data quality | Batches completed versus planned, run counts, failures, versions, machine speed, warnings |
| 3. Results | Lab (Lighthouse), lab (PSI), field (CrUX), load (k6) and network path in separate tables, plus top improvement opportunities and where the browser's main-thread time went (by activity, costliest scripts, longest tasks) for the 25 slowest tests |
| 4. Comparison | This batch next to up to 5 earlier batches of the plan, or all phases side by side, per metric; a change only counts as better or worse when it is bigger than normal run-to-run variation |
| 5. Failures and skips | Every failed or skipped step and run, with the reason |
| 6. Configuration | Exactly what was tested and on which machine and versions |
| 7. Appendix | Every individual run, with a link to its raw file |

Download as **Markdown** (the report), **JSON** (everything, for tools) or **CSV** (one row per run, for spreadsheets).

## 8. Load tests (k6)

**Load tests → New load test.** Build a *journey*: a list of requests each simulated user makes, with pauses between them, an expected status code, and optionally text the page must contain.

| Type | Use it to |
|---|---|
| Smoke | Check the journey works (1–2 users, 1 minute). Always run this first. |
| Load | Measure normal peak traffic: ramp up, hold, ramp down. |
| Stress | Step through 50%, 100%, 150% and 200% of your user count to see where it degrades. |
| Spike | Jump suddenly from a small baseline to full load. |
| Soak | Hold steady load for a long time. Without server access you only see response times creeping up, so a few users (around 5) for a few hours is enough; 100 users for hours mostly stresses your own computer and your host's patience. |
| Constant rate | Start a fixed number of journeys per second, whatever the response time. Pauses between steps are not used here: the rate sets the pace. |
| Breakpoint | Raise the rate until a limit fails, then stop, to find maximum capacity. Capacity is reported as the highest rate the site actually completed over 5 seconds; k6 stops a little later than that, because it judges limits over the whole run (in our test against a server with a known limit, the completed rate matched it within 0.3%, while the stop point was 25% higher). |

Set pass limits (95th and 99th percentile response time, failed requests, checks). The report shows requests per second, the latency distribution, where the time goes (connecting, TLS, server wait, receiving), per-step numbers and each limit's result.

**Is the result really about your site?** Seen from outside, three things can quietly make a load test measure something else. The report checks each one and warns you:

- **Your own computer was the bottleneck:** its CPU is sampled during the test; above 80% on average, response times may be your machine's. k6's count of journeys it could not start is shown too.
- **You tested the CDN, not your server:** responses are counted as cache hits or misses from the CDN's headers. If most were hits, the test mostly measured the CDN.
- **The host started refusing you:** 403 and 429 answers are counted separately. A "breaking point" caused by rate limiting is your host's protection, not your site's capacity.

**Safety:** each load test needs you to tick *I own these sites or have permission to load test them*. Load tests are refused if they would exceed your limits, run last and alone in a batch, and can be stopped at any time. Stopping asks k6 to finish through its own API, so the results up to that moment are kept. If PerfWatch itself is killed during a load test, k6 is stopped on the next start. Only test sites you own or have written permission to test.

**Public site, no server access:** many hosts and CDNs treat heavy traffic from one address as an attack and may block your IP, and shared hosting or site builders often forbid load tests in their terms. Check your provider's policy, start with a Smoke test, and keep the default limits (200 users, 30 minutes). Everything you see is from the outside: response times and errors, never the server's CPU, memory or database.

## 9. Testing from other regions (free, optional)

### Option A: VPN rotation on this computer

Regions run commands on this computer, so they are set in `data/local-config.json`, never from the browser (Settings shows them read-only). For each region give an id (for example `vpn-nl`), the expected country code (`NL`), and the commands that connect and disconnect your VPN. Use your VPN's own command-line tool; check its documentation for the exact commands, which differ by provider and version.

```json
{
  "regions": [
    { "id": "vpn-nl", "label": "Netherlands (VPN)", "country": "NL", "connect": "protonvpn connect --country NL", "disconnect": "protonvpn disconnect", "settleSec": 8 }
  ]
}
```

Changes are picked up by the next batch without a restart.

For each region PerfWatch connects, confirms the exit country and that your IP changed, checks the pages are not blocked by a challenge page, runs the tests, disconnects, and confirms you are back on your own connection before continuing. If it cannot get back, the batch stops so later "local" results are never polluted.

VPN results include the VPN's extra delay. They are labelled with the region id, kept separate, and should be compared only with each other.

### Option B: a free remote agent (GitHub Actions)

1. Put this folder in a GitHub repository.
2. Edit `agent-plan.json` (pages, devices, networks, runs).
3. The included workflow `.github/workflows/remote-agent.yml` runs every 6 hours, or when you press *Run workflow* on GitHub.
4. Download the `perfwatch-bundle` artifact from the workflow run, and import it in **Reports and phases → Import results**. Importing the same bundle twice is ignored.

The same agent runs on any free cloud machine:

```bash
npm run agent -- run --plan agent-plan.json --region oracle-fra --out bundle.json
npm run agent -- import bundle.json     # on your main computer
```

## 10. Reliability built in

- **One batch at a time.** Lighthouse, PSI and k6 never overlap, so they cannot distort each other.
- **Pre-flight checks** before each batch: disk space, Chrome and k6 present, pages reachable, Google budget left.
- **Isolated runs.** Each Lighthouse run gets its own process and fresh Chrome profile, with a time limit. Chrome is always closed afterwards, even if PerfWatch itself crashes.
- **One automatic retry** per failed run. Every failure is recorded and shown, never hidden.
- **Crash recovery.** After a restart, an unfinished batch is marked *interrupted* and its results so far are kept. Chrome processes left over from a crash are closed on Windows, Mac and Linux (only processes using a PerfWatch profile folder).
- **Errors are visible.** The sidebar shows how many errors were logged in the last 24 hours; `/api/health` reports the same count.
- **Stuck batches are flagged.** If a batch makes no progress for longer than its current step could legitimately take (for example the Lighthouse time limit plus a minute), Overview says so.
- **One server per data folder,** enforced by an operating-system lock that is released automatically even after a crash, so there is never a stale lock to delete.
- **No double runs.** Each scheduled time slot has a unique id, including during daylight-saving changes. A slot is skipped and recorded if the previous batch is still running. A time that does not exist on the day clocks go forward is skipped.
- **Raw data is never edited.** All statistics and reports are calculated from it.
- **Environment recorded** with every batch and run: Lighthouse and Chrome versions, machine speed (benchmarkIndex), operating system, settings used.
- **Daily database backup**, keeping the last 7. It copies the database a few hundred pages at a time, so the server keeps answering while it runs (a 126 MB database: longest pause 70 ms), and it is written under a temporary name and moved into place when complete, so an interrupted backup never replaces a good one. Raw run files are deleted after 90 days; metrics are kept forever.
- **Long histories stay usable.** Tested with a year of 15-minute batches (35,040 batches, 280,000 runs, 340 MB): the dashboard pages answer in under 100 ms, the Results page for a year takes about 4 seconds without slowing anything else (it is computed in a separate thread with a memory limit), and a request too large to analyse gets an explanation instead of an error. A report covers up to 60,000 runs (about 78 days of 15-minute batches with 3 pages); choose a shorter period or a phase beyond that.
- **Safe upgrades.** A newer PerfWatch upgrades the database in place after taking a backup (`backups/pre-migration-…`), and an older PerfWatch refuses to open a newer database.
- **Safe imports.** An imported bundle is always stored as a finished batch; it can never queue or start work.

## 11. Running it permanently (optional)

- **Linux:** create a systemd service that runs `npm start` in this folder.
- **Windows:** use Task Scheduler with "At log on" running `npm start`.
- **Mac:** a launchd agent, or simply leave a terminal open.

To reach it from another computer on your network: `HOST=0.0.0.0 PERFWATCH_ALLOWED_HOSTNAMES=my-pc.local npm start`. Only do this on a network you trust.

Other environment variables: `PORT` (default 8787), `PERFWATCH_DATA` (data folder, default `./data`), `GOOGLE_API_KEY`, `PERFWATCH_CHROME_PATH` and `PERFWATCH_K6_PATH` (override `local-config.json`).

## 12. Data folder

```
data/
  perfwatch.db        all configuration, batches, runs and statistics
  local-config.json   programs PerfWatch may start: chromePath, k6Path, regions (optional, edit by hand)
  artifacts/          compressed raw result of every run
  backups/            daily database copies
  access-token        your sign-in token
```

`local-config.json` holds everything that makes PerfWatch run a program, so nobody can change it from the browser, even with the token. Example:

```json
{ "chromePath": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "k6Path": "k6", "regions": [] }
```

To move PerfWatch to another computer, stop it and copy the whole `data` folder. To start over, stop it and delete the folder.

## 13. Troubleshooting

| Problem | Fix |
|---|---|
| "Chrome was not found" | Install Chrome, or set `chromePath` in `data/local-config.json`. |
| "k6 was not found" | Install k6, or set `k6Path` (full path to the k6 program) in `data/local-config.json`. |
| "… can only be changed in local-config.json" | Chrome/k6 paths and VPN regions are edited in that file, not in Settings (section 12). |
| Load test "Not ready" | Open it and tick the permission box (needed once per load test). |
| Discovery finds fewer pages than expected | Raise the link depth or maximum pages, choose *the whole site*, or check that the links are plain HTML links (pages built only by JavaScript are not followed). |
| Results marked *Unstable* | Close other heavy programs, keep the computer plugged in, use *Simulated* throttling, and raise runs to 7 or 9. |
| "Test machine speed varied" | The computer was busy during the batch. Same fixes as above. |
| PSI skipped | The daily budget is used up, or no API key is set. |
| CrUX shows no data | The page has too little Chrome traffic. Google then has no real-user data to report. |
| "PerfWatch is already running" | Another copy uses the same data folder. Stop it first. |
| Forgot the token | Open `data/access-token`. |
| Port already in use | `PORT=8790 npm start` |

## 14. Honest limits

- **Device emulation is Chrome-based.** iPhone and iPad presets copy the screen and identity, not Safari's engine.
- **CPU slowdown is relative to this computer.** Compare results from the same machine, and watch the machine-speed figure in Data quality.
- **Lab and field data measure different things.** Lighthouse is one controlled visit; CrUX is weeks of real visitors. They are kept separate on purpose.
- **PSI runs on Google's servers in a location Google picks.** Expect it to differ from local Lighthouse; use it as a cross-check.

## 15. Tests (for contributors)

No test framework is installed; the tests use Node's built-in runner.

| Command | What it proves | Time |
|---|---|---|
| `npm test` | Unit and integration tests: statistics and comparison rules, scheduler (daylight saving), plan and k6 validation, crawler, the runner's state machine (retry, timeout, Stop, crash recovery, pre-flight), PSI/CrUX parsing and retries, API security, imports, migrations, fault injection. Lighthouse is replaced by a scripted stand-in that uses real processes, so no Chrome is needed. | ~40 s |
| `npm run test:e2e` | One real Lighthouse run in real Chrome, a real k6 run (if k6 is installed), and every dashboard page opened in Chrome in light and dark mode, failing on any console error. | ~2 min |
| `npm run test:perf` | Report build time on 12,000 runs (fails above 1 s), and the cost of the endpoints the dashboard polls (status must stay under 50 ms). | ~1 min |
| `npm run validate:accuracy` | Real-Lighthouse check of the comparison rule on this machine: false alarms between identical batches (target ≤ 5%) and detection of known +300 ms regressions (target 100%). Suggests minimum-change values. | 30–60 min |

CI (`.github/workflows/ci.yml`) runs `npm test` on Windows, macOS and Linux with Node 22 and 24, and `npm run test:e2e` on Windows and Linux.

**Soak test** (before relying on schedules): `npm run soak` runs batches back to back for 6 hours with the scripted Lighthouse stand-in (about a week of 15-minute schedules), samples `GET /api/diagnostics` every minute into a CSV, and prints PASS only if memory, open handles, the temp folder and database growth per batch stay flat and no errors are logged. `npm run soak -- --real --hours 48` does the same with real Chrome on a real 15-minute schedule (add `--url https://your.site/` to test your own page).
