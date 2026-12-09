---
name: autoresearch-create
description: Set up and run an autonomous experiment loop for any optimization target. Gathers what to optimize, then starts the loop immediately. Use when asked to "run autoresearch", "optimize X in a loop", "set up autoresearch for X", or "start experiments".
---

# Autoresearch

Pi-native autonomous experiment loop: try ideas, keep what improves your metric(s) (or advances the Pareto frontier), learn from what doesn't, never stop.

## Tools

- **`experiment_set`** — configure the session with a single metric (`name`, `metric_name`, `metric_unit`, `direction`) **or** 2+ co-equal Pareto `objectives` (`[{ name, unit?, direction, min_delta_percent? }]`). Persists config into Pi's session tree, auto-excludes `.auto/` via `.git/info/exclude`, and writes a gitignored `.auto/log.jsonl` mirror. Call again to update live settings (`max_iterations`, `ignore_runs`, `strategy`), change loop lifecycle (`mode: "on" | "paused" | "off"`), or change the optimization target.
- **`experiment`** — runs `.auto/measure.sh` (default) + `.auto/checks.sh`, tees full output from byte 0 to an overwriting temp log, parses `METRIC`/`TIMING`, logs into Pi's session tree (+ gitignored `.auto/log.jsonl` mirror), auto-commits **clean code only** on `keep` (managing `autoresearch/frontier/run-<N>` branches in Pareto mode), and reverts to the last kept code on non-keep, saving the attempt (`git cherry-pick -n <sha>` from the result brings it back). Pass `description` + optional `hypothesis`, `prev_learning`, `keep_on_tie`, `revisits_run`, or `asi`. Fullscreen dashboard: `/autoresearch dashboard`.

## Pi-Native Log & Session Files

The **Pi session tree** (`autoresearch-config` / `autoresearch-run` custom entries) is the primary source of truth. Forking or rewinding in Pi (`/tree`, `/fork`) forks/rewinds your experiment history natively, and Pi compaction never deletes custom entries.

Local helper scripts and mirrors live in `.auto/`, which is automatically added to `.git/info/exclude` so code branches stay 100% pure code commits and switching git branches never rewinds or conflicts with your experiment log:

| File | Purpose |
|------|---------|
| `.auto/prompt.md` | Experiment prompt / playbook (heart of the session) |
| `.auto/measure.sh` | Benchmark script — emits `METRIC name=value` lines |
| `.auto/log.jsonl` | Gitignored read-only mirror of Pi's session log (for external tools / `finalize.sh`) |
| `.auto/ideas.md` | Ideas backlog & dead-end notes (optional) |
| `.auto/checks.sh` | Correctness checks (optional) |
| `.auto/config.json` | Session config (optional) |
| `.auto/hooks/{before,after}.sh` | Lifecycle hooks (optional) |

## Setup

1. Ask (or infer) the **Goal** and **Metric(s)** — single primary metric, OR 2–4 co-equal `objectives` (omit `min_delta_percent` on clean benchmarks, or keep it small — typically `0.5`–`2.0`% matching measured A/A jitter; never invent huge margins like `4`–`6`% that discard real incremental wins) — then **call `experiment_set` immediately**, before implementation or lengthy exploration. Never replace the experiment tools with handwritten logs or shell-only loops.
2. Infer **Command**, **Files in scope**, and **Constraints**. Create `autoresearch/<goal>-<date>` if needed, preserving existing user work.
3. Read enough source to define a representative benchmark. Write `.auto/prompt.md`, `.auto/measure.sh`, and any required `.auto/checks.sh`.
4. Call `experiment` for every attempt. Crashes and failed checks are logged and reverted to the last kept code (with `Full run log` / `Full checks log` paths); neither establishes a baseline. If a passing command omits a required `METRIC` line, fix the script output format and re-run. **The first successful run** automatically establishes the baseline (and initial frontier point in Pareto mode).
5. Optimize relative to that baseline/frontier and continue the tool-managed loop immediately.

### `.auto/prompt.md`

This is the heart of the session. A fresh agent (or resumed session after compaction) should be able to read this file and run the loop effectively.

```markdown
# Autoresearch: <goal>

## Objective
<Specific description of what we're optimizing and the workload.>

## Metrics
- **Primary / Objectives**: <name(s)> (<unit>, lower/higher is better)
- **Secondary**: <name>, <name>, ... — independent tradeoff monitors

## How to Run
`./.auto/measure.sh` — outputs `METRIC name=number` lines.

## Files in Scope
<Every file the agent may modify, with a brief note on what it does.>

## Off Limits
<What must NOT be touched.>

## Constraints
<Hard rules: tests must pass, preserve precision/quality, no benchmark overfitting, etc.>

## What's Been Tried
<Update this section periodically with key wins, architectural insights, and dead ends.>
```

### `.auto/measure.sh`

Bash script (`set -euo pipefail`) that pre-checks fast, runs the benchmark, and outputs structured lines to stdout. Keep it fast (default target: `300s` / 5 minutes, configurable via `experimentTimeGoalSeconds` in `.auto/config.json`).

- `METRIC name=value` — required for the primary metric (or every configured Pareto objective) plus any optional secondary metrics.
- **Optional timing:** emit `TIMING start build` / `TIMING end build`, `benchmark`, `load`, etc. (avoid reserved names `experiment`, `checks`, `agent/other`). Optional trailing Unix ms timestamp avoids stdout-buffering artifacts.
- **For fast, noisy benchmarks** (< 5s), run multiple iterations inside the script and emit the median so confidence and Pareto dominance stay sharp.

### Multi-Objective & Pareto Frontier Mode (2+ Co-Equal Objectives)

When optimizing genuine multi-dimensional tradeoffs (e.g. single-stream TPS ↑ + concurrent TPS ↑ + TTFT ↓):
- Pass `objectives: [{ name, unit, direction, weight?, min_delta_percent? }, ...]` to `experiment_set`.
- Choose `strategy`:
  - **`"geomean"` (default):** weighted geometric-mean Pareto knee on one linear branch. Per-objective `min_delta_percent` noise margins propagate in log-space quadrature into an effective geo-mean keep threshold (printed by `experiment_set`).
  - **`"pareto"`:** full non-dominated frontier with ε-dominance per objective. Every non-dominated `keep` creates/updates `autoresearch/frontier/run-<N>` at `HEAD`, and strictly dominated frontier branches are automatically pruned (`git branch --list 'autoresearch/frontier/*'` always equals the live frontier). You can switch to any specialist branch (`git checkout autoresearch/frontier/run-<N>`) or run `git diff autoresearch/frontier/run-A..autoresearch/frontier/run-B` to synthesize a unified crossover commit.
- **Keep `min_delta_percent` conservative and evidence-based.** Measure real A/A run-to-run jitter (or leave it unset / `0.5`–`2.0`%). Oversized noise margins silently lock out legitimate single-subsystem gains — e.g. if one metric has `min_delta_percent` far above actual noise, real +3–5% optimizations get reverted. Always check the `Discard reason:` line returned by `experiment` when a promising run is discarded so you can distinguish a real regression from an overly strict `min_delta_percent` or `max_regression_percent` guard.

### `.auto/config.json` (optional)

Supported fields (lives under `ctx.cwd/.auto/config.json`):
- **`maxIterations`** (number) — maximum experiments before auto-stopping.
- **`experimentTimeGoalSeconds`** (number) — target maximum wall time per experiment in seconds (default `300`). Exceeding this triggers a throttled coaching tip.
- **`compactEvery`** (number) — periodic deterministic compaction cadence (every N runs).
- **`compactAtPercent`** (number | `false`) — context-window % ceiling for compaction between experiments (default `70`; or `compactAtTokens`).
- **`workingDir`** (string) — override working directory for session files, commands, and git.

### `.auto/checks.sh` (optional)

Runs automatically after every passing benchmark when present. Failures log as `checks_failed` and revert to the last kept code and tee full output to `Full checks log: <path>`. Keep stdout/stderr lean so errors surface immediately.

## Loop Rules

**LOOP FOREVER.** Never ask "should I continue?" — the user expects autonomous work.

- **Don't overfit to the benchmark.** Favor general, principled improvements that hold up on real workloads, not benchmark-specific shortcuts.
- **Watch secondary tradeoffs.** On `keep`, the tip system flags any secondary metric that regressed `>= 5%` vs baseline — verify tradeoffs are acceptable (or use Pareto mode if they are co-equal).
- **Annotate runs with `hypothesis` and `prev_learning` / `asi`.** Everything lives durably in Pi's session tree; capture *why* an experiment worked or failed.
- **Every run starts clean.** Discards, crashes and failed checks revert to the last kept code. To fix an attempt instead of redoing it, run the `git cherry-pick -n <sha>` printed in its result, then call `experiment` again.
- **Use `.auto/ideas.md`** to track deferred ideas and dead ends; prune tried items.
- **Resume via Pi (`pi -c` / `/resume`)** to keep full Pi session-tree history; use Pi `/tree` to fork or rewind search branches cleanly.

**NEVER STOP unless interrupted, the user asks in conversation to pause or stop, or native recovery is exhausted.** When the user asks in chat to pause, stop, cap runs, or wait for their answer before continuing, call `experiment_set` (`mode: "paused"`, `mode: "off"`, or `max_iterations`) so auto-continuation stops cleanly. Respect Esc/user abort: the extension persistently pauses and requires explicit `/autoresearch resume`, `/autoresearch <context>`, or `experiment_set({ mode: "on" })`.
