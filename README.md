<div align="center">
<img  height="120" alt="result" src="https://github.com/user-attachments/assets/c66cbd02-4491-4833-a63a-142cfd7530c1" />

# pi-autoresearch
### Autonomous experiment loop for pi
**[Website](https://davebcn87.github.io/pi-autoresearch/)** · **[Documentation](https://davebcn87.github.io/pi-autoresearch/configuration.html)** · **[Install](#install)** · **[Usage](#usage)** · **[How it works](#how-it-works)**

</div>

*Try an idea, measure it, keep what works, discard what doesn't, repeat forever.*

An extension for **[pi](https://pi.dev/)** — an AI coding agent that runs in your terminal. pi-autoresearch gives pi the tools and workflow to run autonomous optimization loops: try an idea, benchmark it, keep improvements, revert regressions, repeat.

Inspired by [karpathy/autoresearch](https://github.com/karpathy/autoresearch). Works for any optimization target: test speed, bundle size, LLM training, build times, Lighthouse scores.

---

<img width="1736" height="518" alt="pi-autoresearch" src="https://github.com/user-attachments/assets/5078aa31-3530-406a-85fc-bdeff98679a6" />

---

## Quick start

```bash
pi install npm:pi-autoresearch
pi
```

Or load the package for one session only with `pi -e npm:pi-autoresearch`.

Then start the loop inside pi:

```text
/autoresearch optimize unit test runtime, monitor correctness
```

## What's included

| | |
|---|---|
| **Extension** | Tools + live widget + `/autoresearch` dashboard |
| **Skill** | Gathers what to optimize, writes session files, starts the loop |

### Extension tools

| Tool | Description |
|------|-------------|
| `experiment_set` | Session config — single metric or 2+ Pareto `objectives` (with optional `min_delta_percent`); logs to Pi session tree and auto-excludes `.auto/` via `.git/info/exclude` |
| `experiment` | Runs benchmark + checks, tees full output from byte 0 to temp logs, parses `METRIC`/`TIMING`, decides keep/discard/crash/checks_failed (scalar or Pareto dominance), logs to Pi session tree, auto-commits pure code on keep (managing `autoresearch/frontier/run-<N>` branches in Pareto mode) and on non-keep saves the attempt and reverts to the last kept code|

### `/autoresearch` command

| Subcommand | Description |
|------------|-------------|
| `/autoresearch` or `/autoresearch help` | Show help without activating autoresearch mode. `--help` and `-h` work too. |
| `/autoresearch <text>` | Enter autoresearch mode. If `.auto/prompt.md` exists, resumes the loop with `<text>` as context. Otherwise, sets up a new session. |
| `/autoresearch pause` | Pause the loop, keeping history and showing **autoresearch paused** in the bar. Aborts an in-progress run. |
| `/autoresearch resume` | Resume a paused session without resetting its baseline or history. |
| `/autoresearch off` | Legacy alias: pauses rather than turning off when `.auto/prompt.md` exists. |
| `/autoresearch finalize` | Stop the loop (including a paused loop), then load the finalize skill when experiments exist. A recorded finalization stays stopped even if the playbook remains. |
| `/autoresearch clear` | Delete `.auto/log.jsonl` and reset results; remains visibly paused when the playbook exists. |
| `/autoresearch export` | Open a live dashboard in your browser. Auto-updates as experiments run. |
| `/autoresearch dashboard` | Open the fullscreen scrollable dashboard overlay in the terminal. Navigate with `↑`/`↓`/`j`/`k`, `PageUp`/`PageDown`/`u`/`d`, `g`/`G` for top/bottom, `Escape` or `q` to close. |

Subcommands autocomplete: type `/autoresearch ` and pick one from the list, or start typing (`/autoresearch fi` → `finalize`).

**Examples:**

```
/autoresearch optimize unit test runtime, monitor correctness
/autoresearch model training, run 5 minutes of train.py and note the loss ratio as optimization target
/autoresearch export
/autoresearch dashboard
/autoresearch pause
/autoresearch resume
/autoresearch finalize
/autoresearch clear
```

### Keyboard shortcuts (opt-in)

No shortcuts are bound by default — pi's built-in keymap grows with every release,
so any default chord eventually collides with it (this happened with `ctrl+shift+f`
vs. pi's transcript search). Every action is available as a `/autoresearch`
subcommand instead.

To opt in, add chords to `<agent-dir>/extensions/pi-autoresearch.json`
(`<agent-dir>` is usually `~/.pi/agent`, or `PI_CODING_AGENT_DIR` when set).
Omitted or `null` keys stay unbound:

```json
{
  "shortcuts": {
    "fullscreenDashboard": "ctrl+shift+y",
    "export": "alt+shift+e",
    "off": null
  }
}
```

Each key binds its `/autoresearch` subcommand: `fullscreenDashboard` → `dashboard`,
`export` → `export`, `off` → `off`.

Pick a chord that's free in [pi's built-in keybindings](https://github.com/badlogic/pi-mono/blob/main/docs/keybindings.md)
and your `<agent-dir>/keybindings.json` — extension shortcuts win conflicts, so a
clashing chord hijacks the built-in action.

#### Picking a free chord (guidance for agents)

Don't guess a chord — check it against the installed pi's built-in keymap first:

```bash
PI_ROOT=$(ls -d ~/.pi/pkg/pi-* 2>/dev/null | sort -V | tail -1)
[ -n "$PI_ROOT" ] || PI_ROOT="$(npm root -g)/@earendil-works/pi-coding-agent"
node --input-type=module -e '
const { KEYBINDINGS } = await import(process.argv[1] + "/dist/core/keybindings.js");
const taken = new Set(Object.values(KEYBINDINGS).flatMap(({ defaultKeys }) => defaultKeys).map((key) => key.toLowerCase()));
console.log(taken.has(process.argv[2].toLowerCase()) ? "TAKEN" : "FREE");
' "$PI_ROOT" ctrl+shift+y
```

Chords in `<agent-dir>/keybindings.json` values are also taken. Write a
verified-free chord into `<agent-dir>/extensions/pi-autoresearch.json`, then
`/reload` pi and confirm no `Extension shortcut conflict` warning appears.

`ctrl+shift+y`, `ctrl+shift+u`, `alt+shift+f`, and `ctrl+alt+d` are free as of
pi 0.84.x. Always re-verify — pi's keymap grows over time, which is why this
extension binds nothing by default.

### UI

- **Dashboard widget** — always visible above the editor: a full results table with columns for commit, metric, status, and description.
- **Confidence score** — after 3+ runs, shows how the best improvement compares to the session noise floor. ≥2.0× (green) = likely real, 1.0–2.0× (yellow) = above noise but marginal, <1.0× (red) = within noise.
- **Fullscreen overlay** — `/autoresearch dashboard` opens a scrollable full-terminal dashboard. Shows a live spinner with elapsed time for running experiments.

### Skills

**`autoresearch-create`** asks a few questions (or infers from context) about your goal, command, metric, and files in scope — then writes two files and starts the loop immediately:

**`autoresearch-finalize`** turns a noisy autoresearch branch into clean, independent branches — one per logical change, each starting from the merge-base. Groups must not share files, so each branch can be reviewed and merged independently.

**`autoresearch-hooks`** *(optional)* helps author `.auto/hooks/before.sh` and `.auto/hooks/after.sh` for a session. It ships with ten reference scripts in [`skills/autoresearch-hooks/examples/`](skills/autoresearch-hooks/examples/) (external search, learnings journal, native notifications, anti-thrash, idea rotation, and more) — the skill handles the contract, you pick the inspiration. The core autoresearch loop has no hook awareness.

All session files live in a single `.auto/` subfolder at the working-directory root — one folder to preserve across reverts, gitignore, and clean up. (Legacy flat `autoresearch.*` files are still read for in-flight sessions.)

| File | Purpose |
|------|---------|
| `.auto/prompt.md` | Session document — objective, metrics, files in scope, what's been tried. A fresh agent can resume from this alone. |
| `.auto/measure.sh` | Benchmark script — pre-checks, runs the workload, outputs `METRIC name=number` lines. |
| `.auto/log.jsonl` | Log of every run on the current session branch (written by the tools). |
| `.auto/checks.sh` | *(optional)* Backpressure checks — tests, types, lint. Runs after each passing benchmark. Failures block `keep`. |
| `.auto/hooks/` | *(optional)* Executable scripts (`before.sh`, `after.sh`) that fire around iterations. Stdout is delivered to the agent as a steer message. |

---

## Install

```bash
pi install npm:pi-autoresearch
```

<details>
<summary>Manual install</summary>

```bash
cp -r extensions/pi-autoresearch ~/.pi/agent/extensions/
cp -r skills/autoresearch-create ~/.pi/agent/skills/
```

Then `/reload` in pi.

</details>

---

## Usage

### 1. Start autoresearch

```text
/autoresearch optimize unit test runtime, monitor correctness
```

This activates autoresearch mode and makes the experiment tools available. If `.auto/prompt.md` does not exist, it also loads the `autoresearch-create` skill. Calling `/skill:autoresearch-create` directly also activates the mode before skill expansion. An existing `.auto/prompt.md` or experiment log activates a same-directory session, including when those files are created during an already-running session. An explicit pause remains visibly paused across reloads; finalize or deleting `.auto/` stops the session. Redirected working directories still require this session to opt in.

The agent infers the goal and metric and calls `experiment_set` immediately, before implementation, optimization, or lengthy exploration. It then creates a branch, writes the playbook and benchmark/check scripts, and runs every attempt through `experiment`. Crashes, failed correctness checks, and discards are logged without committing and on non-keep saves the attempt and reverts to the last kept code); passing commands that omit the required `METRIC <primary>=<number>` line report a format error without logging or touching git. The first successful run establishes the baseline; optimization continues from there.

### 2. The loop

The agent runs autonomously: edit → `experiment` (which runs, checks, decides, logs into Pi's session tree, and commits pure code on keep — or updates `autoresearch/frontier/run-<N>` in Pareto mode and on non-keep saves the attempt and reverts to the last kept code) → repeat. Code git history stays 100% clean because `.auto/` is excluded via `.git/info/exclude`, and Pi `/tree` forks/rewinds experiment history natively. Continuation uses Pi’s native `{ continue: true }` boundary, not timers or injected “continue” messages.

**Esc means pause.** Aborting an active run—including during a continuation boundary or retry backoff—leaves **autoresearch paused** visible and persisted across reloads. It never queues an automatic restart. Resume explicitly with `/autoresearch resume` (or `/autoresearch <context>`). Closing the dashboard with Esc only closes that UI; it does not abort the agent.

**LLM errors use Pi’s native recovery.** Pi handles transient-error retries/backoff, context-overflow recovery and automatic compaction before autoresearch decides whether another iteration is needed. If recovery is exhausted or the error is not recoverable, autoresearch pauses instead of sending a fresh prompt to restart the retry budget. Configure retries through Pi’s `retry` settings, not `.auto/config.json`. A manual `/compact` also leaves the loop paused rather than launching a model request from a notification.

Every result is recorded directly in **Pi's session tree** (`autoresearch-config` / `autoresearch-run` custom entries) and mirrored to a gitignored `.auto/log.jsonl` file. This means:

- **Zero git pollution** — `.auto/` is auto-excluded in `.git/info/exclude`; code branches contain only clean code commits
- **Tree- & branch-safe** — Pi `/tree` and `/fork` branch/rewind experiment history natively, together with the settings (strategy, weights, goal directions, regression floor, time goal) in force at that point, and `git checkout autoresearch/frontier/run-<N>` never rewinds or conflicts with your log
- **Survives compactions & restarts** — Pi retains custom entries across compactions and `/resume`, while `.auto/prompt.md` captures high-level rules
- **Human & tool readable** — `.auto/log.jsonl` remains available on disk for `jq`, `finalize.sh`, and the browser dashboard

### 3. Finalize into reviewable branches

```
/autoresearch finalize
```

This stops the loop (aborting a run in progress) and loads the `autoresearch-finalize` skill. Loading the skill directly with `/skill:autoresearch-finalize` leaves autoresearch mode on, so a running loop keeps going.

The agent reads `.auto/log.jsonl`, groups kept experiments into logical changesets, proposes the grouping for your approval, then creates independent branches from the merge-base. Each commit includes metric improvements in the message. Groups must not share files, so branches can be reviewed and merged independently.

### Loop timing (optional instrumentation)

Every executed `experiment` emits an automatic timing pair, even without script changes:

```text
TIMING start experiment 1795811000000
TIMING end experiment 1795811032000
```

To break the command down further, optionally emit **`TIMING start <name>`** and **`TIMING end <name>`** lines from `.auto/measure.sh`:

```sh
printf 'TIMING start build\n'
pnpm build
printf 'TIMING end build\n'
printf 'TIMING start benchmark\n'
pnpm bench
printf 'TIMING end benchmark\n'
```

An optional third field is an absolute Unix timestamp in **milliseconds**, e.g. `TIMING start build "$(date +%s%3N)"` (emit it with `printf`/`echo`). Without it, timing uses receipt time as output streams in; flush buffered output or provide timestamps for precision. Names allow letters, digits, `_`, `.`, `:`, `/`, and `-` (up to 80 characters). Nested and repeated spans work. `experiment`, `checks`, and `agent/other` are reserved. Invalid/unmatched/unclosed spans are ignored with an advisory note, never treated as benchmark failures. Markers are parsed before output truncation, on both stdout and stderr. Custom spans are optional and currently collected from the benchmark command, not the separately buffered correctness-check output.

Timing is automatically attached to each logged run under `timing` in `.auto/log.jsonl`:

- `runSeconds`: command wall time (includes builds inside the command).
- `checksSeconds`: separately measured correctness checks.
- `loopSeconds`: full iteration wall time, from the previous logged run to this one; the first starts at activation/initialization. This includes agent reasoning, editing/other tools, and the previous run's git/hooks overhead. Pause/reload starts a fresh timing window, excluding paused/offline time. Timing for historical runs is never invented.
- `spans`: named spans with `startedAt`/`endedAt` Unix milliseconds and `source`.
- `longest`: the largest measured exclusive phase, aggregating repeated names. Nested child spans are subtracted from their enclosing spans, so a 30s build inside a 32s command is not counted twice. Overlapping parallel phases are not additive.
- `agent/other` is the **unattributed remainder**, not a claim that all that time was LLM inference.

The terminal widget, log results, fullscreen dashboard, exported live dashboard, and compaction summary expose timing in compact form, for example:

```text
Loop 7m 2s · run 32s · checks 10s · longest: agent/other 6m 20s
```

After reinitializing a baseline, Progress keeps the current-segment delta and appends a dimmed lifetime comparison, e.g. `(+25.7%) (+321.0% from first baseline)`. Only successful baselines with matching metric name, unit, and direction are compared. Workload changes can still affect comparability; this is historical context, not proof of equivalent workloads.

### 4. Monitor progress

- **Widget** — full results table, always visible above the editor
- **`/autoresearch dashboard`** — fullscreen scrollable dashboard overlay (optional chord: `shortcuts.fullscreenDashboard`)
- **`/autoresearch export`** — open a live browser dashboard with chart and share card
- **`Escape`** — abort the active run and persistently pause; `/autoresearch resume` restarts it

---

## Example domains

| Domain | Metric | Command |
|--------|--------|---------|
| Test speed | seconds ↓ | `pnpm test` |
| Bundle size | KB ↓ | `pnpm build && du -sb dist` |
| LLM training | val_bpb ↓ | `uv run train.py` |
| Build speed | seconds ↓ | `pnpm build` |
| Lighthouse | perf score ↑ | `lighthouse http://localhost:3000 --output=json` |

---

## How it works

The **extension** is domain-agnostic infrastructure. The **skill** encodes domain knowledge. This separation means one extension serves unlimited domains.

```
┌──────────────────────┐     ┌──────────────────────────┐
│  Extension (global)  │     │  Skill (per-domain)       │
│                      │     │                           │
│  experiment      │◄────│  command: pnpm test       │
│  (auto-commit/log)   │     │  metric: seconds (lower)  │
│  widget + dashboard  │     │  scope: vitest configs    │
│                      │     │  ideas: pool, parallel…   │
└──────────────────────┘     └──────────────────────────┘
```

Two files keep the session alive across restarts and context resets:

```
.auto/log.jsonl   — append-only log of every run (metric, status, commit, description)
.auto/prompt.md   — living document: objective, what's been tried, dead ends, key wins
```

A fresh agent with no memory can read these two files and continue exactly where the previous session left off.

---

## Configuration (optional)

Create `.auto/config.json` in your pi session directory to customize behavior:

```json
{
  "workingDir": "/path/to/project",
  "maxIterations": 50
}
```

| Field | Type | Description |
|-------|------|-------------|
| `workingDir` | string | Override the directory for all autoresearch operations — file I/O, command execution, and git. Supports absolute or relative paths (resolved against the pi session cwd). The config file itself always stays under the session cwd. Fails if the directory doesn't exist. |
| `maxIterations` | number | Maximum experiments before auto-stopping. The agent is told to stop and won't run more experiments until a new segment is initialized. |
| `compactEvery` | number | Optional periodic deterministic compaction cadence: every N logged experiments, emit a lossless persisted-state compaction boundary (`firstKeptEntryId: null`) so each window starts with fresh context. |
| `compactAtPercent` | number \| `false` | Context-window percentage ceiling for deterministic compaction between experiments (default `70`). Set `0` or `false` to disable. |
| `compactAtTokens` | number \| `false` | Optional absolute token ceiling override instead of `compactAtPercent`. Set `0` or `false` to disable automatic compaction. |

### LongMemory integration (optional)

The optional [`longmemory`](https://www.npmjs.com/package/longmemory) integration is off unless you enable it explicitly. It is declared as an `optionalDependencies` entry, imported lazily on first use, and never loaded by the default path.

```bash
npm install longmemory   # or: pnpm add longmemory
```

Runtime: Node.js >= 22 (the package's ESM entry). Enable it through `createLongMemory` from `extensions/pi-autoresearch/longmemory.ts` (or `longmemory.js`):

```ts
import { createLongMemory } from "./extensions/pi-autoresearch/longmemory.ts";

const memory = createLongMemory({
  enabled: true,
  user_id: "alice",
  store: "sqlite",         // omit for the in-memory client
  db_path: "./longmemory.db", // required with store: "sqlite"
  tenant_id: "acme",       // optional, requires store: "sqlite"
  timeout_ms: 30_000,      // optional, default 30s
});
```

`enabled: true` and a non-empty `user_id` are required; unknown options are rejected rather than ignored. Calls are serialized, each one is bounded by `timeout_ms`, and `close()` is idempotent.

### Long-running loops and context

The loop is designed to run unattended across context limits. When pi compacts the conversation (or when optional `compactEvery` triggers a periodic reset), autoresearch replaces the LLM compaction call with a deterministic summary built directly from `.auto/prompt.md`, `.auto/ideas.md`, and the tail of `.auto/log.jsonl`, then continues cleanly via pi's `agent_before_settle` boundary. All progress is persisted in those files, so the post-summary turn rehydrates from the source of truth instead of relying on whatever survived compaction. No tuning required — if pi's auto-compaction is enabled (the default), this just works.

---

## Confidence scoring

After 3+ experiments in a session, pi-autoresearch computes a **confidence score** — how the best improvement compares to the session's noise floor. This helps distinguish real gains from benchmark jitter, especially on noisy signals like ML training, Lighthouse scores, or flaky benchmarks.

**How it works:**

- Uses [Median Absolute Deviation (MAD)](https://en.wikipedia.org/wiki/Median_absolute_deviation) of all metric values in the current segment as a robust noise estimator.
- Confidence = `|best_improvement| / MAD`. A score of 2.0× means the best improvement is twice the noise floor.
- Shown in the widget, fullscreen dashboard, and `experiment` output.
- Persisted to `.auto/log.jsonl` on each result for post-hoc analysis.
- **Advisory only** — never auto-discards. The agent is guided to re-run experiments when confidence is low, but the final keep/discard decision stays with the agent.

| Confidence | Color | Meaning |
|-----------|-------|---------|
| ≥ 2.0× | 🟢 green | Improvement is likely real |
| 1.0–2.0× | 🟡 yellow | Above noise but marginal |
| < 1.0× | 🔴 red | Within noise — consider re-running to confirm |

---

## Backpressure checks (optional)

Create `.auto/checks.sh` to run correctness checks (tests, types, lint) after every passing benchmark. This ensures optimizations don't break things.

```bash
#!/bin/bash
set -euo pipefail
pnpm test --run
pnpm typecheck
```

**How it works:**

- If the file doesn't exist, everything behaves exactly as before — no changes to the loop.
- If it exists, it runs automatically after every benchmark that exits 0.
- Checks execution time does **not** affect the primary metric.
- If checks fail, the experiment is logged as `checks_failed` (same behavior as a crash — no commit, revert changes).
- The `checks_failed` status is shown separately in the dashboard so you can distinguish correctness failures from benchmark crashes.
- Checks have a separate timeout (default 300s, configurable via `checks_timeout_seconds` in `experiment`).

---

## Hooks (optional)

Drop executable scripts in `.auto/hooks/` to run code at iteration boundaries. Hooks are **transparent to the agent** — the agent calls tools and sees results; hooks run alongside without any agent-facing surface.

- `.auto/hooks/before.sh` — fires before every iteration (at `/autoresearch` activation and at the end of every logged `experiment`, after `after.sh`). Use for prospective work: fetch research, prime context for the next attempt.
- `.auto/hooks/after.sh` — fires at the end of every logged `experiment`. Use for retrospective work: annotate learnings, send notifications.

**Contract:**

- Must be executable (`chmod +x`). Preserved on revert — the entire `.auto/` folder survives (as do legacy `autoresearch.*` artefacts).
- **Stdin** — a JSON object on a single line. Shape depends on the stage (see below). Extract fields with `jq`.
- **Stdout** is delivered to the agent as a steer message (capped at 8 KB). Empty stdout = silent.
- Non-zero exit or >30s timeout surfaces an error steer to the agent.
- Each fire appends a `{"type":"hook",…}` entry to `.auto/log.jsonl` for observability.

**`before.sh` stdin** (on fresh activation `last_run` is `null`):

```json
{
  "event": "before",
  "cwd": "/path/to/workdir",
  "next_run": 6,
  "last_run": {
    "run": 5, "status": "discard", "metric": 42.1,
    "description": "…",
    "asi": { "hypothesis": "…", "next_focus": "…" }
  },
  "session": {
    "metric_name": "total_ms", "metric_unit": "ms", "direction": "lower",
    "baseline_metric": 40.7, "best_metric": 33.5,
    "run_count": 5, "goal": "optimize sort speed"
  }
}
```

**`after.sh` stdin:**

```json
{
  "event": "after",
  "cwd": "/path/to/workdir",
  "run_entry": {
    "run": 6, "status": "discard", "metric": 38.9,
    "description": "…",
    "asi": { "hypothesis": "…", "learned": "…" }
  },
  "session": { "metric_name": "total_ms", "direction": "lower", "baseline_metric": 40.7, "best_metric": 33.5, "run_count": 6, "goal": "…" }
}
```

**Agent signal.** The agent writes `description`, `hypothesis`, `prev_learning`, and `asi.*` fields in its `experiment` calls for its own future-self reasoning. The hook opportunistically mines whichever fields the agent naturally uses — `asi.hypothesis`, `asi.learning`, `description`, etc. There is no dedicated "hook input" field; the agent is unaware the hook exists.

**Examples.** Reference scripts for both stages live at [`skills/autoresearch-hooks/examples/`](skills/autoresearch-hooks/examples/) — external search, qmd document search, persistent learnings, native notifications, git tagging, anti-thrash, idea rotator, hypothesis reflection, context rotation. Copy one to your session's `.auto/hooks/` directory, adapt, `chmod +x`.

---

## Prerequisites

1. **Install pi** — follow the instructions at [pi.dev](https://pi.dev/)
2. **An API key** for your preferred LLM provider (configured in pi)

## Security and trust

Pi packages run with your full user permissions. Review this repository before installing it, and run autoresearch in a dedicated branch or worktree with a clean working tree.

Autoresearch intentionally edits files, creates and reverts commits, and executes the commands in `.auto/measure.sh`, `.auto/checks.sh`, and `.auto/hooks/`. Treat those files as executable code: review them before each session, keep credentials and sensitive files out of scope, and use a sandbox or restricted environment for untrusted projects.

For reproducible installs, pin a version you have reviewed, for example `pi install npm:pi-autoresearch@1.7.0`. Published npm releases include provenance attestations.

## Controlling costs

Autoresearch loops run autonomously and can burn through tokens. Two ways to cap spend:

- **API key limits** — most providers let you set per-key or monthly budgets. Check your provider's dashboard.
- **`maxIterations`** — cap experiments per session in `.auto/config.json`:
   ```json
   {
     "maxIterations": 30
   }
   ```

## Development

```sh
pnpm install
pnpm test     # unit tests, including the check of the loop against its model
pnpm model    # TLC checks the loop's TLA+ model and saves the table the tests use (Java 11+)
```

The loop's lifecycle is one pure function in `extensions/pi-autoresearch/loop.ts`, modelled in `formal/`. [`formal/README.md`](formal/README.md) explains how the two are kept together and how to change the loop.

## License

MIT
