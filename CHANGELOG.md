# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [2.4.0] - 2026-12-04

### Added

- **The dashboard and its share image show every objective.** For a session with two or more objectives, `/autoresearch export` lists each objective's baseline → knee value and change. The chart defaults to all objectives as % change from baseline, with a tab for each objective and the other tracked metrics. The table gets a column per objective, and the other metrics appear beside it. "Export as image" shows the three heaviest objectives, their trend lines and the knee's overall gain. All values come from the knee run, so every number shown was measured together, and they follow `.auto/config.json` weights and strategy the way the TUI does. Single-metric sessions look exactly as before.

### Fixed

- **Chart axis labels of 1000 and above keep their first digit.** The chart's left margin now grows to fit the widest label; before, "1800.00ms" showed as "800.00ms". Charts with values under 1000 look the same.
- **Objective weights survive a reload.** Weights set with `experiment_set` are read back from `.auto/log.jsonl`, so the TUI, the loop and the dashboard keep them after Pi restarts instead of falling back to 1.
- **Ignored runs stay out of the dashboard table.** `ignore_runs` and `unignore_runs` entries no longer show up as extra rows.

## [2.3.0] - 2026-12-03

### Breaking Changes

- **Shorter tool names:** `experiment_init` is now `experiment_set` and `experiment_run` is now `experiment`. The reserved `TIMING` span is `experiment`; spans recorded under the earlier names still load. Playbooks (`.auto/prompt.md`), skills and hooks that name the tools need updating.
- **Autoresearch starts only when you ask.** Opening Pi in a folder that already has `.auto/` used to turn the loop and its panel on. A session now starts with `/autoresearch`, `/autoresearch resume` or a skill. To continue an existing session in a new Pi, run `/autoresearch resume`.

### Fixed

- **Settings follow the session tree.** A change to the strategy, weights, goal directions, regression floor or time goal, from `/autoresearch config` or `experiment_set`, is recorded in Pi's session tree without starting a new baseline. `/tree` and `/fork` put back the settings that were in force at that point; before, they rewound the runs and left the newest settings in place. `.auto/config.json` remains the file every run reads, a plain session start keeps edits made to it by hand, and `maxIterations` is never changed by a tree move.
- **`.auto/log.jsonl` follows the session tree too.** After `/tree` or `/fork`, the file holds the branch the session is on, so the dashboard, the compaction summary and finalize no longer see runs that were left behind. Pi's session tree still holds those runs, and moving back to them adds them to the file again. Hook entries, recorded learnings and history from earlier sessions stay.
- **A `/tree` or `/fork` that leaves runs behind says so.** A notice names the runs, says where they stay (Pi's session tree, or the session a fork came from), and points out that the code does not move, with the `git reset --hard <sha>` that puts it back. The move itself is never held up, with one exception: if it would remove log entries written by another Pi session, which no branch of this session holds, it asks first.
- **Renaming a session, or changing its goals alongside a `mode`, no longer splits the history into a new baseline when the session is reloaded.**

### Added

- **Runs can be ignored.** `experiment_set` takes `ignore_runs` (run number plus a required reason) and `unignore_runs`. An ignored run stops counting toward the baseline, best result, frontier and confidence, and stays in the log.
- **`experiment_set` updates a running session.** Call it again to change the strategy, regression floor, run limit or time goal without a new baseline, or to set the loop to `on`, `paused` or `off`.

## [2.2.0] - 2026-11-30

### Breaking Changes

- **The tools are renamed:** `init_experiment` is now `experiment_init` and `run_experiment` is now `experiment_run`. Playbooks (`.auto/prompt.md`) and scripts that name the old tools need updating.

### Fixed

- **Every discard, crash and failed check ends on the last kept code.** The attempt is saved first as a code-only commit under `refs/autoresearch/attempts/<run>`, and the result prints `git cherry-pick -n <sha>` to bring it back. Leaving the edits in the tree (as first written for 2.1.0) let the next run measure them and the next keep commit them under another run's name.
- **A new Pi session that continues an existing log keeps its history.** A session tree holding runs but no config no longer hides `.auto/log.jsonl`.
- **Secondary metrics named by unit (`p99_ms`, `heap_mb`, `bundle_kb`) resolve to lower-is-better** when the primary is higher-is-better.

### Added

- **Pi-native session-tree experiment log** (`extensions/pi-autoresearch/session-log.ts`): `init_experiment` and `run_experiment` persist `autoresearch-config` / `autoresearch-run` custom entries directly in Pi's session tree (`ctx.sessionManager.getBranch()`), with automatic `.auto/` exclusion in `.git/info/exclude` (worktree-aware) and a gitignored `.auto/log.jsonl` mirror. Pi `/tree` and `/fork` branch/rewind experiment history natively, and code branches stay 100% pure code commits.
- **Multi-objective Pareto frontier mode** (`extensions/pi-autoresearch/pareto.ts`): `init_experiment` accepts 2+ co-equal `objectives` (with optional `min_delta_percent` ε-dominance noise guard). Non-dominated keeps maintain convention-named `autoresearch/frontier/run-<N>` git branches, automatically prune strictly dominated frontier branches, render a `Frontier (K):` summary + `★#N` markers in the TUI, and emit GEPA-style reflective crossover tips (`git diff`) via `tips.ts`.

### Changed

- **Rewritten skills, prompts, and docs:** updated `before_agent_start` system prompt, tool descriptions/guidelines, `autoresearch-create`, `autoresearch-finalize`, `autoresearch-hooks`, and `README.md` for Pi-native session logging and Pareto frontier workflows.

## [2.1.0] - 2026-11-30

### Added

- **Single pure projection over `.auto/log.jsonl`** (`extensions/pi-autoresearch/projection.ts`): `projectLog()` derives baseline, first-baseline, best, secondary metric directions/deltas, status counts, and learnings from the durable log.
- **Centralized, throttled tip system** (`extensions/pi-autoresearch/tips.ts`): `selectExperimentTips()` handles slow-run coaching (with configurable `experimentTimeGoalSeconds` in `.auto/config.json`, default 300s), secondary metric tradeoff FYI alerts on `keep` (`>= 5%` regression), situational discard-revisit nudges on `keep`, repeated crash/checks log pointers, `.auto/ideas.md` reminders after 2–4 non-keep runs, and safe revert + learning-capture guidance after 5+ non-keep runs.
- **TLC-verified `ExperimentLifecycle.tla`** (`formal/ExperimentLifecycle.tla`, wired into `pnpm model`): exhaustively checks 4,737 distinct states across 8 safety invariants and 9 reachability witnesses for non-destructive git handling, `.auto/` durability, bounded temp logs, baseline monotonicity, and coaching-tip streaks.

### Changed

- **Non-destructive `run_experiment` with byte-0 full log teeing:** `keep` still auto-commits code and `.auto/` learnings; `discard`, `crash`, and `checks_failed` leave the working tree intact, commit `.auto/` learnings, stream full untruncated stdout/stderr to overwriting per-worktree temp logs (`last-run.log` / `last-checks.log`), and emit safe revert guidance when stuck.
- **Compact Pi-native TUI widget & History strip:** persistent widget is cached per width (`invalidate()`), inlines loop timing onto the `Runs:` line, shows only major secondary changes (`>= 1%`), and renders a single-line newest-left `History:` strip (`#N <green value>` for keeps, faint orange/red `·` for non-keeps). Full table remains in `/autoresearch dashboard`.
- **Cache-invariant system prompt section:** `before_agent_start` keeps `sections.autoresearch` static across turns instead of branching on `fs.existsSync` for `.auto/checks.sh` / `.auto/ideas.md`, preserving prompt-cache hits.

### Fixed

- **Secondary metric direction coloring:** `resolveSecondaryDirection()` supports explicit per-metric `direction` and infers higher-is-better vs lower-is-better from metric names/units (falling back to primary direction) instead of hardcoding lower-is-better.

### Earlier Unreleased Changes Included

### Changed

- **The loop's lifecycle is one pure state machine** (`extensions/pi-autoresearch/loop.ts`): `step(state, event)` returns the next state and the effects to perform, and `index.ts` performs them in one place. Decisions that used to live around `loop-state.ts` (pausing instead of stopping when a playbook exists, recording the mode, the `pause`/`off`/`clear`/`finalize`/start commands, recovering from session files) are now inside it.
- **The loop has three phases: off, paused, on.** It no longer keeps its own guess at whether Pi is busy; the events that need to know carry it from Pi. A stop mid-run is just off, with no separate "stopping" phase.
- **Three small behaviour changes follow from that:**
  - `/skill:autoresearch-create` invoked right after a stop turns the loop on instead of being ignored.
  - Session files that reappear while a stopped run is still aborting bring the session back at once, not on the next prompt.
  - Deleting `.auto/` during a run always aborts that run, including on a loop turned on by a command partway through it.

### Added

- **The machine is modelled in TLA+** (`formal/`). TLC checks what the loop promises over every order of Pi, the user and the session files, and a test holds the real `step` to every row of the model. `pnpm model` runs the checks; see `formal/README.md`.
- `PI_AUTORESEARCH_TRACE=<file>` journals every step of the loop (event, state before and after, effects). `pnpm trace <file>` prints it as a timeline and replays it through the current code.

### Fixed

Found by the model:

- Pausing while `run_experiment` was finishing the last run its iteration limit allows recorded "off" over the pause, so a reload showed the loop off instead of paused.
- A paused session whose `.auto/` disappeared and came back stayed off until a reload, which then restored the pause.
- Turning the loop on while a run was still being aborted (`/autoresearch pause`, `off` or Esc, then `/autoresearch resume` or a goal straight away) left it paused, with the kickoff stuck in the aborted run's queue.
- Starting again after deleting `.auto/` and navigating the session tree switched the loop off on its first run.
- The loop timing of the first experiment after an iteration limit stopped the loop no longer includes the time the loop sat stopped.

## [2.0.0] - 2026-11-27

### Breaking Changes

- **Unified 2-tool architecture (`init_experiment` + atomic `run_experiment`):** removed `log_experiment`. `run_experiment` now runs the benchmark (defaulting `command` to `./.auto/measure.sh`), executes `.auto/checks.sh`, parses `METRIC` and `TIMING` lines, automatically decides `keep` / `discard` / `crash` / `checks_failed`, commits or reverts code changes, logs to `.auto/log.jsonl`, and commits `.auto/` learnings in a single call. Passing commands that omit the required `METRIC <primary>=<number>` line report a format error without logging or modifying git; crashes and check failures are logged and auto-reverted.
- **Explicit pause lifecycle for playbook-backed sessions:** when `.auto/prompt.md` exists, `/autoresearch pause`, legacy `/autoresearch off`, `/autoresearch clear`, Esc/user abort, exhausted native retries, and iteration/safety limits leave the session visibly **paused** (`autoresearch paused` in the widget and status bar, persisted across reloads) instead of silently turning off. Use `/autoresearch resume` (or `/autoresearch on`) to continue, and `/autoresearch finalize` or deleting `.auto/` to stop.
- **Pi 1.7 lifecycle modernization:** replaced timer-based `agent_end` re-prompting with an explicit finite state machine (`loop-state.ts`) driving Pi's native abort-aware `turn_end` / `agent_before_settle` continuation boundaries and native provider retry/compaction handling.

### Added

- **Loop & step timing:** automatic `TIMING start/end run_experiment` markers (including failures, timeouts, and aborts), separate automatic `checks` timing, and optional custom `TIMING start/end <name> [unix_ms]` spans parsed before truncation. Displays readable full-loop duration and longest exclusive step (e.g. `Loop 7m 2s · run 32s · checks 10s · longest: agent/other 6m 20s`) in the widget, dashboards, and compaction summaries.
- **First-baseline lifetime comparison:** after re-initializing a baseline on the same metric/unit/direction, the terminal widget, browser dashboard, and compaction summary retain a dimmed comparison against the first successful baseline (e.g. `(+45.7%) (+1076.3% from first baseline)`) with narrow-pane wrapping.
- **Always-committed `.auto/` learnings:** `keep` commits pure code diffs first (matching `experiment.commit`), then commits `.auto/`; `discard`, `crash`, and `checks_failed` unstage and revert code changes while committing `.auto/` learnings on every run.
- **Default 70% context-window compaction:** triggers deterministic persisted-state compaction between experiments at 70% of the active model's context window (`compactAtPercent: 70`, configurable or disableable via `.auto/config.json`, plus optional `compactAtTokens` and `compactEvery`). Compaction summaries now synthesize `## Kept Milestones` from `asi.finding` alongside the playbook and recent runs. Compaction happens only at the end of a turn that logged an experiment, when the tree is committed or reverted, and keeps that turn so the agent still reads the result it just produced.
- **Progressive-disclosure experiment params:** `run_experiment` accepts optional `hypothesis`, `prev_learning` (attached retroactively to the previous run's ASI with zero extra turns), `keep_on_tie`, `revisits_run`, and `asi`, emitting a one-line tip only when optional learning fields are omitted.

### Fixed

- **First-success baseline semantics:** crashes and `checks_failed` runs remain counted in history and never establish or overwrite the baseline.
- **Marginal confidence score:** evaluates the latest kept gain over the *previous best* against a local noise floor instead of comparing cumulative session gain against global MAD, and omits "likely real" verdicts on discards/crashes.
- **Skill & session-file auto-activation:** invoking `/skill:autoresearch-create` or creating `.auto/prompt.md` mid-session activates experiment tools immediately without requiring `/reload`.
- **Clean Esc handling:** pressing Esc immediately halts and persists a paused state without firing a follow-up continue prompt, while normal assistant-text endings supply a hidden (`display: false`) continuation entry so Pi's `canContinue` boundary check always succeeds.

## [1.9.0] - 2026-10-06

### Added

- `/autoresearch finalize` stops the loop and loads the `autoresearch-finalize` skill. It turns autoresearch mode off like `/autoresearch off` (cancelling a pending auto-resume and aborting a run in progress), waits for the agent to go idle, and then starts the skill on a fresh turn. Previously `finalize` was treated as a goal: mid-loop it was rejected with "Autoresearch already active" while the loop kept running, and with the loop off it started a new research session with the goal "finalize". Without a logged experiment run it reports an error instead of starting a session.
- `/autoresearch` subcommands (`off`, `finalize`, `clear`, `export`, `dashboard`, `help`) now autocomplete as you type, each with a one-line description. A subcommand typed in full still runs on the first Enter.

### Fixed

- `/autoresearch help` (also `--help` and `-h`) shows the usage text. Previously only a bare `/autoresearch` did; with the loop off, `/autoresearch help` started a research session with the goal "help".
- Without a keyboard shortcut configured, the dashboard widget's hint reads `/autoresearch dashboard`. It used to read `/autoresearch dashboard fullscreen`, which isn't a subcommand: typed while the loop was running, it was rejected with "Autoresearch already active" instead of opening the dashboard.

## [1.8.1] - 2026-09-08

### Fixed

- `/autoresearch <goal>` without a `.auto/prompt.md` sent the literal text `/skill:autoresearch-create …` to the model instead of the skill's contents, because `pi.sendUserMessage()` does not expand skill commands by default. Models would reply with things like `Unknown command: /skill:autoresearch-create` (#93). The kickoff is now sent with `expandPromptTemplates: true` (pi ≥ 0.84.2).

## [1.8.0] - 2026-09-08

### Added
- After every logged experiment, `log_experiment` now asks the agent to check whether the latest result invalidates a previous discard's rollback reason before choosing the next experiment. Ideas discarded because "X was the bottleneck" get a second look once X stops being the bottleneck.
- Intentional retries can be annotated with `asi.revisits_run: <run number>`; the transcript then shows a `↻ Revisiting #N` line under the logged result so a retry is distinguishable from the agent forgetting a failure.
- The `.auto/prompt.md` template's "What's Been Tried" section now asks for the conditions that would justify revisiting a discarded idea, so that knowledge survives compaction.

## [1.7.0] - 2026-08-31

### Changed

- **Breaking:** no keyboard shortcuts are bound by default anymore. The fullscreen dashboard default chord `ctrl+shift+f` collided with pi 0.84.2's new built-in transcript search (#86) — and any hardcoded default will eventually collide with a future pi built-in. Shortcuts are now strictly opt-in via `<agent-dir>/extensions/pi-autoresearch.json`. To restore the old behavior: `{ "shortcuts": { "fullscreenDashboard": "ctrl+shift+f" } }`.

### Added

- `/autoresearch dashboard` subcommand opens the fullscreen dashboard overlay — the keyboard-free way to reach it.
- The `export` (`/autoresearch export`) and `off` (`/autoresearch off`) actions can now be bound to opt-in shortcuts alongside `fullscreenDashboard`.
- README guidance (aimed at agents) for verifying a chord against the installed pi's built-in keymap before writing it to the shortcut config.

## [1.6.2] - 2026-07-09

### Changed

- Raised the autoresearch auto-resume ceiling from 20 to 200 turns, while adding a stuck-loop override that stops auto-resume after more than 20 consecutive `discard` or `crash` results in the current segment.

## [1.6.1] - 2026-07-02

### Fixed

- Redirected `workingDir` logs no longer auto-activate autoresearch in unrelated pi sessions.
- `/autoresearch off` now persists across `/tree`, compaction, and reloads: a manual off is recorded as a session activation decision and is no longer overridden just because `log.jsonl` still exists.

## [1.6.0] - 2026-06-08

### Changed

- Autoresearch now stores session files under the `.auto/` subfolder by default, with legacy file fallback for existing sessions.
- The dashboard widget is now always expanded — the full results table renders inline above the editor at all times. Removed the collapsed one-liner mode and the `Ctrl+Shift+T` expand/collapse toggle (and its `shortcuts.toggleDashboard` config key). Fullscreen (`Ctrl+Shift+F`) remains the only dashboard toggle.
- Migrated Pi package imports and dependencies from the `@mariozechner` npm scope to `@earendil-works`.

## [1.5.0] - 2026-06-04

### Changed

- The `init_experiment`, `run_experiment`, and `log_experiment` tools are now revealed to the agent only while autoresearch mode is active, instead of being callable in every session. Outside autoresearch mode the tools are absent from the LLM's schema and system prompt, so the agent can no longer self-start a research loop — entry is via `/autoresearch` or resuming a session with an existing `autoresearch.jsonl`.

## [1.4.0] - 2026-05-06

### Added

- Configurable dashboard keyboard shortcuts. Users can now override or disable the toggle and fullscreen shortcuts with a profile-aware `<agent-dir>/extensions/pi-autoresearch.json` config file, helping autoresearch coexist with other pi extensions that bind the same keys.
- Shortcut resolution tests covering defaults, overrides, disabled shortcuts, partial configs, malformed configs, and extension registration.

### Changed

- Dashboard hints and README documentation now reflect the effective shortcuts from config.

## [1.3.0] - 2026-04-29

### Added

- Deterministic compaction summary. When pi compacts context, autoresearch now bypasses the LLM summarization and injects a lossless markdown summary built from persisted state (experiment rules, ideas backlog, and last 50 runs with ASI fields). This eliminates information loss across compaction boundaries.
- Recent-run deltas in the compaction summary use the full segment baseline, not just the first visible run in the window — percentages stay accurate even for long sessions.
- New test coverage for compaction summary assembly, empty state, re-init segments, 50-run cap, and hidden-baseline delta correctness.

### Fixed

- Post-turn auto-resume no longer tells the agent "don't re-read files" when no compaction happened. Split into two resume messages: a generic one for normal turns and a compaction-specific one that correctly references the summary.

## [1.2.0] - 2026-04-28

### Changed

- Long-running loops now ride pi's auto-compaction instead of stopping. When pi summarizes older messages on context overflow, autoresearch detects the resulting idle and re-prompts the agent to re-read `autoresearch.md`, the tail of `autoresearch.jsonl`, `autoresearch.ideas.md`, and `git log` before continuing.

### Fixed

- Manual `/compact` mid-iteration no longer leaves the loop stuck. `session_compact` now schedules a fresh resume even when no `agent_end` fired for the interrupted turn (so no `pendingResumeMessage` was waiting to be rescheduled). Same fix covers split-turn auto-compactions.
- Compaction during agent setup (before the first `log_experiment`) now resumes. The post-turn gate still requires an experiment this turn to avoid resuming on plain chat replies, but the post-compaction gate is permissive — compaction itself is evidence the loop should continue.
- Rapid back-to-back compactions all resume. Dropped the 5-minute auto-resume cooldown that was sized for a different threat model (chat-only `agent_end` loops); the experiment-this-turn gate plus `MAX_AUTORESUME_TURNS = 20` already cover the looping cases the cooldown was guarding against.

### Removed

- Removed the next-iteration token-cost prediction and its `isContextExhausted` guard — pi's auto-compaction handles overflow, so autoresearch no longer needs to estimate or stop early.
- Removed the `iterationTokens` field from `ExperimentResult` and `autoresearch.jsonl`. Existing log files remain readable; the field is simply ignored. The `token-budget.sh` hook example, which relied on it, has been dropped.
- Removed the never-shipped `autoCompactResume` config option (it was opt-in for an earlier draft of this change).

## [1.1.1] - 2026-04-28

### Added

- Published to the npm registry. Install with `pi install npm:pi-autoresearch`.
- Releases now publish automatically from GitHub Actions via npm trusted publisher (OIDC) with provenance attestation.

## [1.1.0] - 2026-04-24

### Added

- Added optional `autoresearch.hooks/before.sh` and `autoresearch.hooks/after.sh` lifecycle hooks for prospective and retrospective iteration automation.
- Added the `autoresearch-hooks` skill plus example hook scripts for research fetching, learnings capture, notifications, anti-thrash, and idea rotation.

## [1.0.1] - 2026-04-22

### Fixed

- Updated the default dashboard shortcuts to `Ctrl+Shift+T` (toggle) and `Ctrl+Shift+F` (fullscreen).
- Avoided the shortcut conflict with Pi's built-in `Ctrl+X` binding introduced in newer Pi releases.

## [1.0.0] - 2026-04-20

### Added

- Initial stable release of `pi-autoresearch`.
