## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

## PerfWatch working rules (decided with the owner)

- Evidence first: measure or reproduce before changing statistics, thresholds or runtime behaviour; prefer built-ins; no overengineering.
- A verdict is shown only when the evidence is comparable and calibrated (ARCHITECTURE.md section 7, invariant 14); `history-interval-v1` is the rule version. Do not loosen it to raise power: phases, the baseline phase and the "batches needed" line are the remedies.
- k6 is scheduled on the load test itself, never run with every Lighthouse batch. A load test reads Valid, Failed or Inconclusive (`loadTestValidity` in src/tools/k6.js), and an inconclusive run prints no capacity figure.
- No alerting. Tiers are priority, a capacity warning and docs. Missed schedule slots are recorded.
- A schema change needs a MIGRATIONS entry, a SCHEMA_VERSION bump and a migration test; a missed bump makes existing databases refuse to start.
- Ad-hoc scripts that import src/db.js must set PERFWATCH_DATA to a temp folder first (importing migrates the real database).
- Edit files with the editor tools, not shell heredocs (they strip backslashes and expand backticks).
- When you add or rename a UI control, add or update its step in `public/assets/guide.js`; a browser test fails if a guide step no longer finds its element.
- Start, stop and check commands (verified on Windows) are in CMD.md. The server is one process; its pid is in data/instance.pid.
