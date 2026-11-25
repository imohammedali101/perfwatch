# CMD.md: start and stop PerfWatch

Run every command from the project folder (the one that holds `package.json`). Commands work in PowerShell and in Command Prompt unless a block says otherwise.

## Start

```
npm ci            # first time only (installs the 2 runtime packages)
npm start
```

The terminal prints:

```
PerfWatch is running.
  Open:  http://127.0.0.1:8787/?token=…
```

Open that link. The token signs you in and the browser remembers it. If you lose the link, the token is in `data\access-token`; open `http://127.0.0.1:8787/?token=<that text>`.

Leave the window open: scheduled tests only run while PerfWatch is running. Only one copy can run at a time; a second `npm start` prints "PerfWatch is already running (process N) on this data folder. Stop it first." and exits.

### Start in the background (no window to keep open)

PowerShell:

```
Start-Process -WindowStyle Hidden -FilePath node -ArgumentList '--disable-warning=ExperimentalWarning','src/server.js' -RedirectStandardOutput perfwatch.out.log -RedirectStandardError perfwatch.err.log
Get-Content perfwatch.out.log      # shows the Open: link
```

In Git Bash, run the PowerShell command through `powershell -Command "…"`, or just use PowerShell.

## Check that it is running

```
curl http://127.0.0.1:8787/api/health
```

Expected: `{"ok":true,"errors24h":0,"lastErrorAt":null}`. Without curl: open that address in a browser.

## Stop

**Foreground window:** press `Ctrl+C`.

**Background or another window:** the process id is in `data\instance.pid`.

PowerShell:

```
Stop-Process -Id (Get-Content data\instance.pid) -Force
```

Command Prompt:

```
for /f %p in (data\instance.pid) do taskkill /PID %p /T /F
```

If you do not want to rely on the pid file, stop whatever listens on port 8787:

```
Get-NetTCPConnection -LocalPort 8787 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

After a forced stop the next start cleans up on its own (stale lock, interrupted batch, leftover Chrome or k6).

What happens to work in progress: a batch that is running when PerfWatch stops is marked *interrupted* the next time it starts, with the runs finished so far kept. Leftover Chrome or k6 processes from it are found and stopped at that start. Use **Stop** on the batch page first if you want it to end cleanly. Nothing queued is lost, and a missed schedule slot is recorded.

## Restart

Stop it, then `npm start` again. Data, plans, phases and reports are kept in the `data\` folder.

## Everyday commands

| Task | Command |
|---|---|
| Unit and integration tests (about 1 minute) | `npm test` |
| Real Chrome, real Lighthouse and k6 tests (about 5 minutes) | `npm run test:e2e` |
| Speed checks | `npm run test:perf` |
| Simulation of the comparison rules | `node scripts/simulate-stats.js` |
| Real k6 against a server of known capacity | `npm run k6:capacity -- --quick` |
| Rebuild the code map used by Claude Code (no network) | `graphify update .` |
| Ask the code map a question | `graphify query "how does a batch report use the baseline"` |

Do not run the test suites while a real batch is running: they compete for the CPU and the batch's timings suffer.

## Where things are

| What | Where |
|---|---|
| Database, raw results, backups | `data\` (`perfwatch.db`, `artifacts\`, `backups\`) |
| Sign-in token | `data\access-token` |
| Chrome and k6 paths, VPN regions | `data\local-config.json` |
| Daily backup | `data\backups\` (also: Settings page) |
| Port and network address | `PORT` and `HOST` environment variables (default `127.0.0.1:8787`) |

## Common problems

| Symptom | Fix |
|---|---|
| "PerfWatch is already running (process N)" | Stop the first one (see Stop). A second copy cannot share the same `data` folder, whatever the port. |
| The page asks for a token | Open the `Open:` link again, or use `data\access-token`. |
| "k6 was not found" | Install k6 and put it on `PATH`, or set `k6Path` in `data\local-config.json`. |
| Chrome not found | Install Chrome, or set `chromePath` in `data\local-config.json`. |

More detail: [README.md](README.md) (use) and [ARCHITECTURE.md](ARCHITECTURE.md) (how it is built).
