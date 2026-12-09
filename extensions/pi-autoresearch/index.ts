/**
 * autoresearch — Pi Extension
 *
 * Generic autonomous experiment loop infrastructure.
 * Domain-specific behavior comes from skills (what command to run, what to optimize).
 *
 * Provides:
 * - `experiment_set` tool — configures session objective, metric, unit, and direction
 * - `experiment` tool — runs benchmark + checks, parses METRIC/TIMING, auto-decides keep/discard/crash/checks_failed, auto-commits on keep (and on non-keep saves the attempt and reverts to the last kept code), and persists .auto/ learnings
 * - Status widget showing experiment count + best metric + loop timing
 * - Fullscreen dashboard overlay via /autoresearch dashboard (opt-in shortcuts available)
 * - Adds autoresearch guidance via before_agent_start systemPromptOptions.sections (cache-safe)
 * - Auto-resumes cleanly via agent_before_settle (and supports compactAtPercent / compactEvery resets)
 */

import type {
  CustomEntry,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBoundaryDraft,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { truncateTail, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text, truncateToWidth, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type, type TSchema } from "typebox";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server, type ServerResponse } from "node:http";

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

import {
  runHook,
  steerMessageFor,
  appendHookLogEntryIfConfigured,
  type HookPayload,
  type SessionSnapshot,
} from "./hooks.ts";
import {
  parseJsonlEntry,
  isAutoresearchRunEntry,
  extractAutoresearchSessionName,
  reconstructJsonlState,
  firstSuccessfulRun,
  firstComparableBaseline,
} from "./jsonl.ts";
import { resolveSecondaryDirection, projectLog, projectObjectives, type ObjectivesView } from "./projection.ts";
import { restoreLastKeptCode, SESSION_FILE_EXCLUDES } from "./attempts.ts";
import {
  buildParetoCandidates,
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeGeoMeanMinDeltaPercent,
  computeGeoMeanScore,
  computeParetoFrontier,
  findCrossoverPair,
  findGeoMeanBest,
  findValidBaseline,
  frontierBranchName,
  hasValidObjectives,
  type ObjectiveDef,
  type SelectionStrategy,
} from "./pareto.ts";
import {
  DEFAULT_TIME_GOAL_SECONDS,
  selectExperimentTips,
  type SecondaryRegression,
} from "./tips.ts";
import {
  CONFIG_ENTRY_TYPE,
  IGNORE_ENTRY_TYPE,
  RUN_ENTRY_TYPE,
  ensureAutoGitExcluded,
  mirrorOfBranch,
  mirrorRecordsOnlyOnDisk,
  reconstructFromSessionBranch,
  runsRecordedIn,
  type SessionEntryLike,
} from "./session-log.ts";
export { resolveSecondaryDirection, projectLog, selectExperimentTips };
import { TimingCollector, summarizeTiming, timingSummary, formatDuration, type ExperimentTiming } from "./timing.ts";
import {
  autoresearchSummaryPathsFor,
  buildAutoresearchCompactionSummary,
} from "./compaction.ts";
import { resolveAutoresearchShortcuts, SHORTCUT_ACTIONS } from "./shortcuts.ts";
import { getAutoresearchArgumentCompletions, isHelpRequest, renderAutoresearchHelp } from "./commands.ts";
import { sessionFilePath, sessionFileCandidates, ensureParentDir, AUTO_DIR } from "./paths.ts";
import * as loop from "./loop.ts";

// ---------------------------------------------------------------------------
// Experiment output limits (sent to LLM — keep small to save context)
// ---------------------------------------------------------------------------
const EXPERIMENT_MAX_LINES = 10;
const EXPERIMENT_MAX_BYTES = 4 * 1024; // 4KB

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Actionable Side Information (ASI) — free-form diagnostics per experiment run.
 * The agent decides what to record. Any key/value pair is valid.
 */
interface ASI {
  [key: string]: unknown;
}

interface ExperimentResult {
  commit: string;
  metric: number;
  /** Additional tracked metrics: { name: value } */
  metrics: Record<string, number>;
  status: "keep" | "discard" | "crash" | "checks_failed";
  description: string;
  timestamp: number;
  /** Segment index — increments on each config header. Current segment = highest. */
  segment: number;
  /** Session-level confidence score at the time this result was logged. null if insufficient data. */
  confidence: number | null;
  /** Actionable Side Information — structured diagnostics for this run */
  asi?: ASI;
  timing?: ExperimentTiming;
  metricName?: string;
  metricUnit?: string;
  direction?: "lower" | "higher";
  ignored?: boolean;
  ignoreReason?: string;
}

interface MetricDef {
  name: string;
  unit: string;
  direction?: "lower" | "higher";
}

interface ExperimentState {
  results: ExperimentResult[];
  /** Baseline primary metric (from first experiment in current segment) */
  bestMetric: number | null;
  bestDirection: "lower" | "higher";
  metricName: string;
  metricUnit: string;
  /** Optional multi-objective Pareto definitions (length >= 2 enables multi-objective mode) */
  objectives: ObjectiveDef[];
  /** Selection strategy in multi-objective mode: "geomean" (Pareto knee, default) or "pareto" (full frontier). */
  selectionStrategy: SelectionStrategy;
  /** Optional max regression % floor for any objective in geomean mode (null = disabled). */
  maxRegressionPercent: number | null;
  /** Definitions for secondary metrics (order preserved) */
  secondaryMetrics: MetricDef[];
  name: string | null;
  /** Current segment index (incremented on each experiment_set) */
  currentSegment: number;
  /** Maximum number of experiments before auto-stopping. null = unlimited. */
  maxExperiments: number | null;
  /** Optional periodic deterministic compaction cadence (every N logged experiments). null = disabled. */
  compactEvery: number | null;
  /** Context window % ceiling for deterministic compaction between iterations (default 70). null = disabled. */
  compactAtPercent: number | null;
  /** Optional absolute token ceiling override for deterministic compaction. null = use compactAtPercent. */
  compactAtTokens: number | null;
  /** Marginal confidence score (latest improvement over previous best / noise floor). null if insufficient data. */
  confidence: number | null;
}

export const DEFAULT_COMPACT_AT_PERCENT = 70;

export const AUTORESUME_TURN_LIMIT = loop.LIMITS.resumes;
export const CONSECUTIVE_FAILURE_OVERRIDE_LIMIT = loop.LIMITS.failureStreak;

type AutoResumeGuardState = Pick<ExperimentState, "results" | "currentSegment">;
type AutoResumeGuardRuntime = {
  autoResumeTurns: number;
  state: AutoResumeGuardState;
};

/** Count trailing discard/crash results in the current segment. */
export function countConsecutiveDiscardOrCrashResults(state: AutoResumeGuardState): number {
  let count = 0;
  for (let i = state.results.length - 1; i >= 0; i--) {
    const result = state.results[i];
    if (result.segment !== state.currentSegment) break;
    if (result.status === "discard" || result.status === "crash") {
      count++;
      continue;
    }
    break;
  }
  return count;
}

function stopCauseText(cause: loop.StopCause): string {
  return cause.limit === "resumes"
    ? `Autoresearch auto-resume limit reached (${cause.count} turns)`
    : `Autoresearch auto-resume stopped — ${cause.count} consecutive discards/crashes`;
}

export function autoResumeStopReasonFor(runtime: AutoResumeGuardRuntime): string | null {
  const cause = loop.stopCause(
    loop.LIMITS,
    runtime.autoResumeTurns,
    countConsecutiveDiscardOrCrashResults(runtime.state),
  );
  return cause ? stopCauseText(cause) : null;
}

interface RunDetails {
  command: string;
  exitCode: number | null;
  durationSeconds: number;
  passed: boolean;
  crashed: boolean;
  timedOut: boolean;
  tailOutput: string;
  /** null = checks not run (no file or benchmark failed), true/false = ran */
  checksPass: boolean | null;
  checksTimedOut: boolean;
  checksOutput: string;
  checksDuration: number;
  /** Metrics parsed from METRIC lines in output. null if none found. */
  parsedMetrics: Record<string, number> | null;
  /** Primary metric value extracted from parsedMetrics (matching metricName). null if not found. */
  parsedPrimary: number | null;
  /** Name of the primary metric (for display) */
  metricName: string;
  metricUnit: string;
  timing?: ExperimentTiming;
  discardReason?: string;
  logged?: boolean;
  incompatibleOutput?: boolean;
  experiment?: ExperimentResult;
  state?: ExperimentState;
}

interface RunningBenchmark {
  readonly startedAt: number;
  readonly command: string;
}

interface AutoresearchRuntime {
  /** The lifecycle machine's state: only `dispatch` writes it. */
  loop: loop.State;
  state: ExperimentState;
  /** Runs while the loop is on; a logged experiment laps it. */
  iterationStartedAt?: number;
  /** The benchmark process in flight, for the spinner. */
  benchmark: RunningBenchmark | null;
  /** The loop asked Pi to abort the run in flight, and it has not settled yet. */
  abortRequested: boolean;
}

const AUTORESEARCH_RESUME_MESSAGE = "pi-autoresearch.resume";

interface AutoresearchResumeDetails {
  turn: number;
  compacted: boolean;
}

// ---------------------------------------------------------------------------
// Tool Schemas
// ---------------------------------------------------------------------------

export const RunParams = Type.Object({
  description: Type.String({
    description:
      "Short description of what this experiment tries (used as commit message on keep and log entry description).",
  }),
  hypothesis: Type.Optional(
    Type.String({
      description: "Why you expect this change to improve the primary metric (recorded before seeing results).",
    })
  ),
  command: Type.Optional(
    Type.String({
      description:
        "Shell command to run. Optional — defaults to ./.auto/measure.sh (or ./autoresearch.sh) when present.",
    })
  ),
  timeout_seconds: Type.Optional(
    Type.Number({
      description: "Kill benchmark after this many seconds (default: 600)",
    })
  ),
  checks_timeout_seconds: Type.Optional(
    Type.Number({
      description:
        "Kill .auto/checks.sh after this many seconds (default: 300). Only relevant when the checks file exists.",
    })
  ),
  keep_on_tie: Type.Optional(
    Type.Boolean({
      description:
        "Keep the change even if the primary metric ties current best (useful for pure code simplifications).",
    })
  ),
  revisits_run: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Earlier discarded run number retried after its assumptions changed.",
    })
  ),
  prev_learning: Type.Optional(
    Type.String({
      description:
        "Optional takeaway from the previous run's output (attached to the previous run's ASI in .auto/log.jsonl with zero extra turns).",
    })
  ),
  asi: Type.Optional(
    Type.Object(
      {},
      {
        additionalProperties: Type.Unknown(),
        description:
          "Optional extra structured notes (key/value pairs) persisted in .auto/log.jsonl alongside hypothesis.",
      }
    )
  ),
});

const InitParams = Type.Object({
  mode: Type.Optional(
    StringEnum(["on", "paused", "off"] as const, {
      description:
        'Optional lifecycle transition: "on" (start/resume autonomous loop), "paused" (pause continuation while keeping tools available), or "off" (stop session).',
    })
  ),
  name: Type.Optional(
    Type.String({
      description:
        'Human-readable name for this experiment session (e.g. "Optimizing liquid for fastest execution and parsing")',
    })
  ),
  metric_name: Type.Optional(
    Type.String({
      description:
        'Primary metric name for single-metric mode (e.g. "total_µs", "bundle_kb", "val_bpb"). Optional when using `objectives` or patching an existing session.',
    })
  ),
  metric_unit: Type.Optional(
    Type.String({
      description:
        'Unit for the primary metric. Use "µs", "ms", "s", "kb", "mb", or "" for unitless. Default: ""',
    })
  ),
  direction: Type.Optional(
    StringEnum(["lower", "higher"] as const, {
      description:
        'Whether "lower" or "higher" is better for the primary metric. Default: "lower".',
    })
  ),
  objectives: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ description: "Metric name emitted on METRIC lines" }),
        unit: Type.Optional(Type.String({ description: "Display unit (e.g. 'tok/s', 'ms', '')" })),
        direction: StringEnum(["lower", "higher"] as const, {
          description: 'Whether "lower" or "higher" is better for this objective',
        }),
        weight: Type.Optional(
          Type.Number({
            description: "Relative importance weight (0 = monitor-only, >0 = active objective; default: 1.0).",
          })
        ),
        min_delta_percent: Type.Optional(
          Type.Number({
            description:
              "Optional minimum relative improvement (%) required to keep (noise guard).",
          })
        ),
      }),
      {
        description:
          "Unified metric/objective definitions (1 active = single-metric; 2+ active = multi-objective).",
      }
    )
  ),
  strategy: Type.Optional(
    StringEnum(["geomean", "pareto"] as const, {
      description:
        'Selection strategy for 2+ objectives: "geomean" (weighted geometric-mean Pareto knee, default) or "pareto" (full non-dominated frontier with git branches).',
    })
  ),
  max_regression_percent: Type.Optional(
    Type.Union([Type.Number({ minimum: 0 }), Type.Null()], {
      description: "Optional max regression % floor per objective in geomean mode (null = disabled).",
    })
  ),
  reset_baseline: Type.Optional(
    Type.Boolean({
      description: "Start a new baseline segment (use when changing benchmark/workload).",
    })
  ),
  max_iterations: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
      description: "Optional total experiments in the current segment before auto-pausing (null = unlimited).",
    })
  ),
  time_goal_seconds: Type.Optional(
    Type.Number({
      minimum: 1,
      description: "Target wall time per experiment in seconds (default: 300).",
    })
  ),
  ignore_runs: Type.Optional(
    Type.Array(
      Type.Object({
        run: Type.Integer({ minimum: 1, description: "1-based run number to mark as ignored" }),
        reason: Type.String({ description: "Required reason (e.g. broken harness, jitter, overfit)" }),
      }),
      {
        description:
          "Mark broken/noisy/overfit prior runs as ignored (excluded from baseline/best/frontier/confidence while preserved in the audit log). Use sparingly.",
      }
    )
  ),
  unignore_runs: Type.Optional(
    Type.Array(Type.Integer({ minimum: 1 }), {
      description: "Re-include previously ignored run numbers.",
    })
  ),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Prefix for structured metric output lines: `METRIC name=value` */
const METRIC_LINE_PREFIX = "METRIC";

/**
 * Parse structured METRIC lines from command output.
 * Format: METRIC name=value (one per line)
 * Example:
 *   METRIC total_µs=15200
 *   METRIC compile_µs=4200
 *
 * Names must be word chars, dots, or µ (rejects `=` and other specials).
 * Values must be finite numbers (rejects Infinity, NaN, hex, etc.).
 * Duplicate names: last occurrence wins (allows scripts to refine values).
 * Returns a Map preserving insertion order of first occurrence per key.
 */
/** Metric names that could cause prototype pollution if used as object keys */
const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  const regex = new RegExp(`^${METRIC_LINE_PREFIX}\\s+([\\w.µ]+)=(\\S+)\\s*$`, "gm");
  let match;
  while ((match = regex.exec(output)) !== null) {
    const name = match[1];
    if (DENIED_METRIC_NAMES.has(name)) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) {
      metrics.set(name, value);
    }
  }
  return metrics;
}

/** Format a number with comma-separated thousands: 15586 → "15,586" */
function commas(n: number): string {
  const s = String(Math.round(n));
  const parts: string[] = [];
  for (let i = s.length; i > 0; i -= 3) {
    parts.unshift(s.slice(Math.max(0, i - 3), i));
  }
  return parts.join(",");
}

/** Format number with commas, preserving one decimal for fractional values */
function fmtNum(n: number, decimals: number = 0): string {
  if (decimals > 0) {
    const int = Math.floor(Math.abs(n));
    const frac = (Math.abs(n) - int).toFixed(decimals).slice(1); // ".3"
    return (n < 0 ? "-" : "") + commas(int) + frac;
  }
  return commas(n);
}

function formatNum(value: number | null, unit: string): string {
  if (value === null) return "—";
  const u = unit || "";
  // Integers: no decimals
  if (value === Math.round(value)) return fmtNum(value) + u;
  // Fractional: 2 decimal places
  return fmtNum(value, 2) + u;
}

/** Lazy temp file allocator — returns the same path on subsequent calls */
function createTempFileAllocator(): () => string {
  let p: string | undefined;
  return () => {
    if (!p) {
      const id = randomBytes(8).toString("hex");
      p = path.join(tmpdir(), `pi-experiment-${id}.log`);
    }
    return p;
  };
}

/** Format elapsed milliseconds as "Xm XXs" or "XXs" */
function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function interruptedError(): Error {
  return new Error("aborted");
}

/** Kill a process tree (best effort, tries process group first) */
function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may have already exited
    }
  }
}

/**
 * Check if a command's primary purpose is running the benchmark script.
 *
 * Strategy: strip common harmless prefixes (env vars, env/time/nice wrappers)
 * then check that the core command is the benchmark script invoked via a known
 * pattern. Rejects chaining tricks like "evil.py; measure.sh" because we require
 * the benchmark script to be the *first* real command.
 */
function isAutoresearchShCommand(command: string): boolean {
  let cmd = command.trim();

  // Strip leading env variable assignments: FOO=bar BAZ="qux" ...
  cmd = cmd.replace(/^(?:\w+=\S*\s+)+/, "");

  // Strip known harmless command wrappers (env, time, nice, nohup) repeatedly
  // Allows flags and their numeric values: e.g. "nice -n 10 time env ..."
  let prev: string;
  do {
    prev = cmd;
    cmd = cmd.replace(/^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/, "");
  } while (cmd !== prev);

  // Now the core command must be the benchmark script via a known invocation.
  // Current layout requires the `.auto/measure.sh` path; legacy `autoresearch.sh`
  // is still accepted for in-flight sessions. An optional path prefix allows
  //   ./.auto/measure.sh, /abs/path/.auto/measure.sh, bash [-flags] autoresearch.sh, etc.
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(cmd);
}

function isBetter(
  current: number,
  best: number,
  direction: "lower" | "higher"
): boolean {
  return direction === "lower" ? current < best : current > best;
}

/** Compute the median of a numeric array (returns 0 for empty arrays) */
function sortedMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Compute confidence score for the latest kept improvement vs. local noise floor.
 *
 * Uses the marginal gain of the best kept metric over the *previous* best kept
 * metric (falling back to baseline when only one improvement exists), divided by
 * a local noise floor: min(MAD of segment values, median adjacent step delta)
 * so monotonic progress across many runs doesn't mask a tiny marginal blip.
 *
 * Returns null when there are fewer than 3 valid data points or zero noise.
 */
export function computeConfidence(
  results: ExperimentResult[],
  segment: number,
  direction: "lower" | "higher"
): number | null {
  const cur = currentResults(results, segment).filter((r) => (r.status === "keep" || r.status === "discard") && r.metric > 0);
  if (cur.length < 3) return null;

  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const deviations = values.map((v) => Math.abs(v - median));
  const mad = sortedMedian(deviations);

  const stepDeltas: number[] = [];
  for (let i = 1; i < values.length; i++) {
    const d = Math.abs(values[i] - values[i - 1]);
    if (d > 0) stepDeltas.push(d);
  }
  const stepMedian = stepDeltas.length > 0 ? sortedMedian(stepDeltas) : 0;
  const noiseFloor = mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : (mad || stepMedian);

  if (noiseFloor === 0) return null;

  const baseline = findBaselineMetric(results, segment);
  if (baseline === null) return null;

  // Track best and previous-best kept improvements in chronological order.
  let bestKept: number | null = null;
  let prevBestKept: number | null = null;
  for (const r of cur) {
    if (r.status === "keep" && r.metric > 0) {
      if (bestKept === null) {
        bestKept = r.metric;
      } else if (isBetter(r.metric, bestKept, direction)) {
        prevBestKept = bestKept;
        bestKept = r.metric;
      }
    }
  }
  if (bestKept === null || bestKept === baseline) return null;

  const reference = prevBestKept ?? baseline;
  const marginalDelta = Math.abs(bestKept - reference);
  return marginalDelta / noiseFloor;
}

/** Get results in the current segment only */
function currentResults(results: ExperimentResult[], segment: number): ExperimentResult[] {
  return results.filter((r) => r.segment === segment);
}

interface AutoresearchConfig {
  maxIterations?: number;
  compactEvery?: number;
  compactAtPercent?: number | false;
  compactAtTokens?: number | false;
  workingDir?: string;
  experimentTimeGoalSeconds?: number;
  selectionStrategy?: SelectionStrategy;
  /** Per-metric weights (0 = unselected monitor-only, >0 = active objective in knee/pareto calculation). */
  objectiveWeights?: Record<string, number>;
  /** Per-metric direction overrides ("higher" | "lower"). */
  objectiveDirections?: Record<string, "lower" | "higher">;
  maxRegressionPercent?: number | null;
}

function writeConfigPatch(cwd: string, patch: Partial<AutoresearchConfig>): AutoresearchConfig {
  const configPath = autoresearchConfigPath(cwd);
  ensureParentDir(configPath);
  const current = readConfig(cwd);
  const next: AutoresearchConfig = { ...current, ...patch };
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n");
  return next;
}

/**
 * The config entry for the session tree: the metric definition plus every live setting,
 * so `/tree` and `/fork` can put back the settings that were in force at that point.
 */
function configEntryPayload(state: ExperimentState, cwd: string, startsNewBaseline: boolean): Record<string, unknown> {
  const file = readConfig(cwd);
  const payload: Record<string, unknown> = {
    name: state.name,
    metricName: state.metricName,
    metricUnit: state.metricUnit,
    bestDirection: state.bestDirection,
    selectionStrategy: state.selectionStrategy,
    maxRegressionPercent: state.maxRegressionPercent,
    maxIterations: state.maxExperiments,
    experimentTimeGoalSeconds: readExperimentTimeGoalSeconds(cwd),
  };
  if (state.objectives.length >= 2 || !startsNewBaseline) payload.objectives = state.objectives;
  if (file.objectiveWeights) payload.objectiveWeights = file.objectiveWeights;
  if (file.objectiveDirections) payload.objectiveDirections = file.objectiveDirections;
  if (!startsNewBaseline) payload.resetBaseline = false;
  return payload;
}

/**
 * Put the settings recorded in the log back into `.auto/config.json`, the working copy every run reads.
 * `maxIterations` stays out: it is a spending cap users set by hand in the file, and rewinding must not lift it.
 */
function restoreSettingsFile(cwd: string, recorded: ReturnType<typeof reconstructJsonlState>): void {
  if (recorded.selectionStrategy === undefined) return;
  try {
    writeConfigPatch(cwd, {
      selectionStrategy: recorded.selectionStrategy,
      maxRegressionPercent: recorded.maxRegressionPercent,
      experimentTimeGoalSeconds: recorded.experimentTimeGoalSeconds,
      objectiveWeights: recorded.objectiveWeights,
      objectiveDirections: recorded.objectiveDirections,
    });
  } catch {
    // best-effort: the file keeps its current settings
  }
}

/**
 * After a move in the session tree, make `.auto/log.jsonl` hold the branch the session is now on,
 * so the dashboard, the compaction summary and finalize stop seeing the runs that were left behind.
 * Pi's session tree still holds those runs, and moving back to them adds them to the file again.
 */
function trimMirrorToBranch(workDir: string, branchEntries: readonly SessionEntryLike[]): void {
  const mirrorPath = autoresearchJsonlPath(workDir);
  try {
    if (!fs.existsSync(mirrorPath)) return;
    const mirror = mirrorOfBranch(fs.readFileSync(mirrorPath, "utf-8"), branchEntries);
    if (mirror !== null) fs.writeFileSync(mirrorPath, mirror);
  } catch {
    // best-effort: a stale mirror is better than a failed session restore
  }
}

/**
 * What to tell the user after a move leaves runs behind, or `null` when it leaves none.
 * `staying` is the branch the session is on, `leaving` the entries it moved away from.
 * A tree move keeps the runs in the same session; a fork keeps them in the session it came from.
 */
export function leftBehindNotice(
  staying: readonly SessionEntryLike[],
  leaving: readonly SessionEntryLike[],
  move: "tree" | "fork",
): string | null {
  const left = runsRecordedIn(leaving);
  if (left.length === 0) return null;

  const one = left.length === 1;
  const named = one ? `run #${left[0].run}` : `runs #${left[0].run}–#${left.at(-1)!.run}`;
  const where =
    move === "tree"
      ? `${one ? "It stays" : "They stay"} in Pi's session tree: move back and ${one ? "it returns" : "they return"}.`
      : `${one ? "It stays" : "They stay"} in the session you forked from.`;
  const lines = [`${move === "tree" ? "Left" : "Forking leaves"} autoresearch ${named} behind. ${where}`];

  const keptCount = left.filter((run) => run.status === "keep").length;
  if (keptCount > 0) {
    const lastKeptCommit = runsRecordedIn(staying).filter((run) => run.status === "keep" && run.commit).at(-1)?.commit;
    const putBack = lastKeptCommit ? ` To put the code back too: git reset --hard ${lastKeptCommit}` : "";
    lines.push(`Your code does not move: ${keptCount} of ${left.length} ${keptCount === 1 ? "was" : "were"} kept, and the commits stay in git.${putBack}`);
  }
  return lines.join("\n");
}

/** The one move that destroys something: log entries no branch of this session holds would leave the file. */
export function removalQuestion(recordsOnlyOnDisk: number): { title: string; message: string } {
  const one = recordsOnlyOnDisk === 1;
  return {
    title: `Remove ${recordsOnlyOnDisk} log ${one ? "entry" : "entries"} for good?`,
    message:
      `${recordsOnlyOnDisk} ${one ? "entry" : "entries"} in \`.auto/log.jsonl\` ${one ? "was" : "were"} written by another Pi session and ${one ? "is" : "are"} not in this tree. ` +
      `This move removes ${one ? "it" : "them"} from the file, and ${one ? "it" : "they"} cannot be brought back.`,
  };
}

/** Read the config file (.auto/config.json, legacy autoresearch.config.json) from the given directory (always ctx.cwd) */
function readConfig(cwd: string): AutoresearchConfig {
  try {
    const configPath = autoresearchConfigPath(cwd);
    if (!fs.existsSync(configPath)) return {};
    return JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return {};
  }
}

/** Read experiment time goal in seconds from config (defaults to 300s / 5m). */
function readExperimentTimeGoalSeconds(cwd: string): number {
  const config = readConfig(cwd);
  return (typeof config.experimentTimeGoalSeconds === "number" && Number.isFinite(config.experimentTimeGoalSeconds) && config.experimentTimeGoalSeconds > 0)
    ? config.experimentTimeGoalSeconds
    : DEFAULT_TIME_GOAL_SECONDS;
}

/** Read maxExperiments from the config file (if it exists) */
function readMaxExperiments(cwd: string): number | null {
  const config = readConfig(cwd);
  return (typeof config.maxIterations === "number" && config.maxIterations > 0)
    ? Math.floor(config.maxIterations)
    : null;
}

/** Read optional periodic deterministic compaction cadence from config */
function readCompactEvery(cwd: string): number | null {
  const config = readConfig(cwd);
  return (typeof config.compactEvery === "number" && config.compactEvery > 0)
    ? Math.floor(config.compactEvery)
    : null;
}

/** Read context-window % ceiling for deterministic compaction (default 70%; 0 or false disables). */
function readCompactAtPercent(cwd: string): number | null {
  const config = readConfig(cwd);
  if (config.compactAtPercent === false || config.compactAtPercent === 0) return null;
  if (typeof config.compactAtPercent === "number" && config.compactAtPercent > 0) {
    return Math.min(100, config.compactAtPercent);
  }
  // If user explicitly set compactAtTokens (either a custom cap or false/0 to disable), honor that.
  if (config.compactAtTokens !== undefined) return null;
  return DEFAULT_COMPACT_AT_PERCENT;
}

/** Read optional absolute token ceiling override for deterministic compaction. */
function readCompactAtTokens(cwd: string): number | null {
  const config = readConfig(cwd);
  if (typeof config.compactAtTokens === "number" && config.compactAtTokens > 0) {
    return Math.floor(config.compactAtTokens);
  }
  return null;
}

/**
 * Resolve the effective working directory.
 * Reads workingDir from the config file (.auto/config.json) in ctxCwd.
 * Returns ctxCwd if not set. Supports relative (resolved against ctxCwd) and absolute paths.
 */
function resolveWorkDir(ctxCwd: string): string {
  const config = readConfig(ctxCwd);
  if (!config.workingDir) return ctxCwd;
  return path.isAbsolute(config.workingDir)
    ? config.workingDir
    : path.resolve(ctxCwd, config.workingDir);
}

function canonicalPath(existingPath: string): string {
  try {
    return fs.realpathSync.native(existingPath);
  } catch {
    return path.resolve(existingPath);
  }
}

function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

const AUTORESEARCH_ACTIVATION_ENTRY = "pi-autoresearch.activation";

interface AutoresearchActivationEntryData {
  version?: number;
  workDir?: string;
  active?: boolean;
  paused?: boolean;
}

export function shouldAutoActivateAutoresearch(
  _ctxCwd: string,
  _workDir: string,
  hasSessionFiles: boolean,
  recordedDecision: boolean | null = null,
): boolean {
  if (!hasSessionFiles) return false;
  // Every Pi session must explicitly opt in (/autoresearch, /autoresearch resume, or a skill).
  // Opening a brand-new Pi in a directory that already has .auto/ stays cleanly off (no panel hijack).
  return recordedDecision === true;
}

function autoresearchActivationData(
  entry: CustomEntry,
): (AutoresearchActivationEntryData & { workDir: string }) | null {
  if (entry.customType !== AUTORESEARCH_ACTIVATION_ENTRY) return null;

  const data = entry.data as AutoresearchActivationEntryData | undefined;
  if (typeof data?.workDir !== "string") return null;

  return { ...data, workDir: data.workDir };
}

function recordedActivationDecision(ctx: ExtensionContext, workDir: string): boolean | null {
  const canonicalWorkDir = canonicalPath(workDir);
  let decision: boolean | null = null;

  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom") continue;

    const data = autoresearchActivationData(entry);
    if (!data || canonicalPath(data.workDir) !== canonicalWorkDir) continue;

    decision = data.active === true;
  }

  return decision;
}

/**
 * Validate that the resolved working directory exists.
 * Returns an error message if it doesn't exist, or null if OK.
 */
function validateWorkDir(ctxCwd: string): string | null {
  const workDir = resolveWorkDir(ctxCwd);
  if (workDir === ctxCwd) return null;
  try {
    const stat = fs.statSync(workDir);
    if (!stat.isDirectory()) {
      return `workingDir "${workDir}" (from .auto/config.json) is not a directory.`;
    }
  } catch {
    return `workingDir "${workDir}" (from .auto/config.json) does not exist.`;
  }
  return null;
}

/** Baseline = first successful (kept) measurement in the current segment. */
function findBaselineMetric(results: ExperimentResult[], segment: number): number | null {
  return firstSuccessfulRun(results, segment)?.metric ?? null;
}

/** Best = optimal metric across kept experiments in current segment (min for lower, max for higher) */
function findBestMetric(
  results: ExperimentResult[],
  segment: number,
  direction: "lower" | "higher",
): number | null {
  const kept = currentResults(results, segment)
    .filter((r) => !r.ignored && r.status === "keep")
    .map((r) => r.metric);
  if (kept.length === 0) return null;
  return direction === "lower" ? Math.min(...kept) : Math.max(...kept);
}

// -----------------------------------------------------------------------
// Session file paths (single source of truth for autoresearch.* filenames)
// -----------------------------------------------------------------------

const autoresearchJsonlPath  = (dir: string) => sessionFilePath(dir, "log");
const autoresearchMdPath     = (dir: string) => sessionFilePath(dir, "prompt");
const autoresearchIdeasPath  = (dir: string) => sessionFilePath(dir, "ideas");
const autoresearchChecksPath = (dir: string) => sessionFilePath(dir, "checks");
const autoresearchScriptPath = (dir: string) => sessionFilePath(dir, "measure");
const autoresearchConfigPath = (dir: string) => sessionFilePath(dir, "config");

function findBaselineRunNumber(results: ExperimentResult[], segment: number): number | null {
  const index = results.indexOf(firstSuccessfulRun(results, segment)!);
  return index >= 0 ? index + 1 : null;
}

/**
 * Find secondary metric baselines from the first successful experiment in current segment.
 * For metrics that didn't exist at baseline time, falls back to the first
 * occurrence of that metric in the current segment.
 */
function findBaselineSecondary(
  results: ExperimentResult[],
  segment: number,
  knownMetrics?: MetricDef[]
): Record<string, number> {
  const cur = currentResults(results, segment).filter((r) => r.status === "keep" || r.status === "discard");
  const baseline = firstSuccessfulRun(cur, segment);
  const base: Record<string, number> = { ...baseline?.metrics };

  // Fill in any known metrics missing from baseline with their first occurrence
  if (knownMetrics) {
    for (const sm of knownMetrics) {
      if (base[sm.name] === undefined) {
        for (const r of cur) {
          const val = (r.metrics ?? {})[sm.name];
          if (val !== undefined) {
            base[sm.name] = val;
            break;
          }
        }
      }
    }
  }

  return base;
}

function cloneExperimentState(state: ExperimentState): ExperimentState {
  return {
    ...state,
    objectives: (state.objectives ?? []).map((o) => ({ ...o })),
    results: state.results.map((result) => ({
      ...result,
      metrics: { ...result.metrics },
    })),
    secondaryMetrics: state.secondaryMetrics.map((metric) => ({ ...metric })),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncateDisplayText(text: string, width: number): string {
  if (width <= 0) return "";
  return truncateToWidth(text, width, "…", true);
}

function joinPartsToWidth(parts: string[], width: number): string {
  let line = "";
  for (const part of parts) {
    if (!part) continue;
    const next = line + part;
    if (visibleWidth(next) <= width) {
      line = next;
      continue;
    }
    return truncateToWidth(line || part, width, "…", true);
  }
  return truncateToWidth(line, width, "…", true);
}

function appendRightAlignedAdaptiveHint(
  left: string,
  width: number,
  theme: Theme,
  candidates: string[]
): string {
  if (width <= 0) return "";
  const leftWidth = visibleWidth(left);
  for (const candidate of candidates) {
    const hint = theme.fg("dim", ` ${candidate}`);
    const hintWidth = visibleWidth(hint);
    if (hintWidth > width) continue;
    if (leftWidth + hintWidth <= width) {
      return left + " ".repeat(Math.max(0, width - leftWidth - hintWidth)) + hint;
    }
    const availableLeftWidth = Math.max(0, width - hintWidth);
    const truncatedLeft = truncateToWidth(left, availableLeftWidth, "…", true);
    const truncatedLeftWidth = visibleWidth(truncatedLeft);
    return truncatedLeft + " ".repeat(Math.max(0, width - truncatedLeftWidth - hintWidth)) + hint;
  }
  return truncateToWidth(left, width, "…", true);
}

function getTuiSize(tui: { terminal?: { columns?: number; rows?: number } }): { width: number; height: number } {
  return {
    width: tui.terminal?.columns ?? process.stdout.columns ?? 120,
    height: tui.terminal?.rows ?? process.stdout.rows ?? 40,
  };
}

function createExperimentState(): ExperimentState {
  return {
    results: [],
    bestMetric: null,
    bestDirection: "lower",
    metricName: "metric",
    metricUnit: "",
    objectives: [],
    selectionStrategy: "geomean",
    maxRegressionPercent: null,
    secondaryMetrics: [],
    name: null,
    currentSegment: 0,
    maxExperiments: null,
    compactEvery: null,
    compactAtPercent: DEFAULT_COMPACT_AT_PERCENT,
    compactAtTokens: null,
    confidence: null,
  };
}

/** Refresh config-driven limits from .auto/config.json so live edits take effect immediately. */
function refreshConfigLimits(cwd: string, state: ExperimentState): void {
  const cfg = readConfig(cwd);
  state.maxExperiments = readMaxExperiments(cwd);
  state.compactEvery = readCompactEvery(cwd);
  state.compactAtPercent = readCompactAtPercent(cwd);
  state.compactAtTokens = readCompactAtTokens(cwd);
  if (cfg.selectionStrategy === "geomean" || cfg.selectionStrategy === "pareto") {
    state.selectionStrategy = cfg.selectionStrategy;
  }
  if (cfg.maxRegressionPercent === null) {
    state.maxRegressionPercent = null;
  } else if (typeof cfg.maxRegressionPercent === "number" && Number.isFinite(cfg.maxRegressionPercent) && cfg.maxRegressionPercent > 0) {
    state.maxRegressionPercent = cfg.maxRegressionPercent;
  }

  // Apply per-metric direction overrides to primary, objectives, and secondary metrics
  if (cfg.objectiveDirections && typeof cfg.objectiveDirections === "object") {
    const primaryDir = cfg.objectiveDirections[state.metricName];
    if (primaryDir === "lower" || primaryDir === "higher") state.bestDirection = primaryDir;
    for (const sm of state.secondaryMetrics) {
      const d = cfg.objectiveDirections[sm.name];
      if (d === "lower" || d === "higher") sm.direction = d;
    }
  }

  // Unified metric-weight model: any metric with weight > 0 becomes an active objective;
  // weight === 0 unselects it back to monitor-only.
  if (cfg.objectiveWeights && typeof cfg.objectiveWeights === "object") {
    const known = new Map<string, ObjectiveDef>();
    known.set(state.metricName, {
      name: state.metricName,
      unit: state.metricUnit,
      direction: state.bestDirection,
      weight: 1,
    });
    for (const obj of state.objectives) {
      known.set(obj.name, { ...obj });
    }
    for (const sm of state.secondaryMetrics) {
      if (!known.has(sm.name)) {
        known.set(sm.name, {
          name: sm.name,
          unit: sm.unit,
          direction: resolveSecondaryDirection(sm, state.bestDirection),
          weight: 0,
        });
      }
    }

    const nextActive: ObjectiveDef[] = [];
    for (const [name, def] of known.entries()) {
      const overrideDir = cfg.objectiveDirections?.[name];
      const dir = overrideDir === "lower" || overrideDir === "higher" ? overrideDir : def.direction;
      const w = cfg.objectiveWeights[name];
      const effWeight =
        typeof w === "number" && Number.isFinite(w)
          ? w
          : (state.objectives.find((o) => o.name === name)?.weight ?? (name === state.metricName ? 1 : 0));
      if (effWeight > 0) {
        nextActive.push({ ...def, direction: dir, weight: effWeight });
      }
    }
    if (nextActive.length >= 2) {
      state.objectives = nextActive;
    } else if (nextActive.length === 1) {
      // Single active objective -> collapse cleanly back to single-metric mode
      state.objectives = [];
      state.metricName = nextActive[0].name;
      state.metricUnit = nextActive[0].unit ?? "";
      state.bestDirection = nextActive[0].direction;
    }
  } else if (cfg.objectiveDirections && typeof cfg.objectiveDirections === "object") {
    for (const obj of state.objectives) {
      const d = cfg.objectiveDirections[obj.name];
      if (d === "lower" || d === "higher") obj.direction = d;
    }
  }
}

function applyReconstructedState(state: ExperimentState, reconstructed: ReturnType<typeof reconstructJsonlState>): void {
  state.name = reconstructed.name;
  state.metricName = reconstructed.metricName;
  state.metricUnit = reconstructed.metricUnit;
  state.bestDirection = reconstructed.bestDirection;
  state.objectives = reconstructed.objectives.map((o) => ({ ...o }));
  if (reconstructed.selectionStrategy) state.selectionStrategy = reconstructed.selectionStrategy;
  if (reconstructed.maxRegressionPercent !== undefined) state.maxRegressionPercent = reconstructed.maxRegressionPercent;
  if (reconstructed.maxIterations !== undefined) state.maxExperiments = reconstructed.maxIterations;
  state.currentSegment = reconstructed.currentSegment;
  state.results = reconstructed.results.map((result) => ({
    ...result,
    metrics: { ...result.metrics },
  }));
  state.secondaryMetrics = reconstructed.secondaryMetrics.map((metric) => ({ ...metric }));
  if (state.results.length === 0) return;
  state.bestMetric = findBaselineMetric(state.results, state.currentSegment);
  state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
}

/** What the browser dashboard reads beside the raw log: the objectives as the TUI sees them, config.json applied. */
export function dashboardView(cwd: string, jsonlContent: string): { objectives: ObjectivesView | null } {
  const state = createExperimentState();
  applyReconstructedState(state, reconstructJsonlState(jsonlContent));
  refreshConfigLimits(cwd, state);
  return { objectives: projectObjectives(state) };
}

function createSessionRuntime(): AutoresearchRuntime {
  return {
    loop: loop.init(),
    state: createExperimentState(),
    benchmark: null,
    abortRequested: false,
  };
}

function createRuntimeStore() {
  const runtimes = new Map<string, AutoresearchRuntime>();

  return {
    ensure(sessionKey: string): AutoresearchRuntime {
      let runtime = runtimes.get(sessionKey);
      if (!runtime) {
        runtime = createSessionRuntime();
        runtimes.set(sessionKey, runtime);
      }
      return runtime;
    },

    clear(sessionKey: string): void {
      runtimes.delete(sessionKey);
    },
  };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Dashboard table renderer (pure function, no UI deps)
// ---------------------------------------------------------------------------

export function renderRecentSparkline(
  runs: readonly ExperimentResult[],
  unit: string,
  th: Pick<Theme, "fg">,
  maxRuns: number = 24,
  runOffset: number = 0,
  frontierRuns?: ReadonlySet<number>,
  runLabels?: ReadonlyMap<number, string>
): string {
  if (runs.length === 0) return "";
  const start = Math.max(0, runs.length - maxRuns);
  const items: string[] = [];
  // Newest on the left so truncation on the right always preserves the latest runs.
  for (let i = runs.length - 1; i >= start; i--) {
    const r = runs[i];
    const runNum = runOffset + i + 1;
    if (r.status === "keep") {
      const label = runLabels?.get(runNum) ?? (Number.isFinite(r.metric) ? formatNum(r.metric, unit) : "•");
      const prefix = frontierRuns?.has(runNum) ? th.fg("warning", "★") : "";
      items.push(`${prefix}${th.fg("dim", `#${runNum}`)} ${th.fg("success", label)}`);
    } else if (r.status === "discard") {
      items.push(th.fg("warning", "·"));
    } else {
      items.push(th.fg("error", "·"));
    }
  }
  return items.join(" ");
}

function renderDashboardLines(
  st: ExperimentState,
  width: number,
  th: Theme,
  maxRows: number = 6,
  headerHints: string[] = []
): string[] {
  const lines: string[] = [];

  if (st.results.length === 0) {
    lines.push(`  ${th.fg("dim", "No experiments yet.")}`);
    return lines;
  }

  const cur = currentResults(st.results, st.currentSegment);
  const kept = cur.filter((r) => r.status === "keep").length;
  const discarded = cur.filter((r) => r.status === "discard").length;
  const crashed = cur.filter((r) => r.status === "crash").length;
  const checksFailed = cur.filter((r) => r.status === "checks_failed").length;

  const baseline = st.bestMetric;
  const baselineRunNumber = findBaselineRunNumber(st.results, st.currentSegment);
  const baselineSec = findBaselineSecondary(st.results, st.currentSegment, st.secondaryMetrics);

  // Find best kept primary metric and its run number (current segment only)
  let bestPrimary: number | null = null;
  let bestSecondary: Record<string, number> = {};
  let bestRunNum = 0;
  for (let i = st.results.length - 1; i >= 0; i--) {
    const r = st.results[i];
    if (r.segment !== st.currentSegment) continue;
    if (r.status === "keep" && r.metric > 0) {
      if (bestPrimary === null || isBetter(r.metric, bestPrimary, st.bestDirection)) {
        bestPrimary = r.metric;
        bestSecondary = r.metrics ?? {};
        bestRunNum = i + 1;
      }
    }
  }

  const latestTiming = cur.at(-1)?.timing;
  const timingInline = latestTiming ? `  ${th.fg("dim", "·")}  ${th.fg("muted", timingSummary(latestTiming))}` : "";

  // Runs summary (with inline loop timing to save vertical space)
  const confSuffix = st.confidence !== null
    ? (() => {
        const confStr = st.confidence!.toFixed(1);
        const confColor: Parameters<typeof th.fg>[0] = st.confidence! >= 2.0 ? "success" : st.confidence! >= 1.0 ? "warning" : "error";
        return `  ${th.fg(confColor, `(conf: ${confStr}×)`)}`;
      })()
    : "";
  lines.push(
    truncateToWidth(
      `  ${th.fg("muted", "Runs:")} ${th.fg("text", String(st.results.length))}` +
        `  ${th.fg("success", `${kept} kept`)}` +
        confSuffix +
        (discarded > 0 ? `  ${th.fg("warning", `${discarded} discarded`)}` : "") +
        (crashed > 0 ? `  ${th.fg("error", `${crashed} crashed`)}` : "") +
        (checksFailed > 0 ? `  ${th.fg("error", `${checksFailed} checks failed`)}` : "") +
        timingInline,
      width
    )
  );

  const isMultiObj = st.objectives.length >= 2;

  // Baseline line: only shown in single-objective mode (multi-objective mode displays
  // per-objective % deltas inline on the Knee/Frontier line to eliminate clutter).
  if (!isMultiObj) {
    const baselineSuffix = baselineRunNumber === null ? "" : ` #${baselineRunNumber}`;
    lines.push(
      truncateToWidth(
        `  ${th.fg("muted", "Baseline:")} ${th.fg("muted", `★ ${st.metricName}: ${formatNum(baseline, st.metricUnit)}${baselineSuffix}`)}`,
        width
      )
    );
  }

  // Progress: Weighted Geo-Mean Knee (default) or Pareto Frontier in multi-objective mode, else primary metric
  if (isMultiObj) {
    const cands = buildParetoCandidates(st.results, st.currentSegment, st.metricName);
    const validBase = findValidBaseline(cands, st.objectives);
    if (st.selectionStrategy === "geomean") {
      const gmBest = findGeoMeanBest(cands, st.objectives, st.maxRegressionPercent);
      if (gmBest) {
        const pct = gmBest.score.deltaPct;
        const pctColor: Parameters<typeof th.fg>[0] = pct > 0.05 ? "success" : pct < -0.05 ? "error" : "muted";
        const objParts = st.objectives
          .map((obj) => {
            const val = gmBest.best.values[obj.name];
            const rawPct = gmBest.score.perObjectiveRawPct[obj.name];
            const gainPct = gmBest.score.perObjectiveGainPct[obj.name];
            const wTag = (obj.weight ?? 1) !== 1 ? th.fg("dim", `${obj.weight}×`) : "";
            const dColor: Parameters<typeof th.fg>[0] = gainPct > 0.05 ? "success" : gainPct < -0.05 ? "error" : "muted";
            const dStr = Math.abs(rawPct) >= 0.05 ? th.fg(dColor, ` (${rawPct > 0 ? "+" : ""}${rawPct.toFixed(1)}%)`) : "";
            return `${wTag}${th.fg("text", `${obj.name} ${formatNum(val, obj.unit ?? "")}`)}${dStr}`;
          })
          .join(th.fg("dim", " · "));
        const head = `  ${th.fg("muted", "Knee")} ${th.fg(pctColor, th.bold(`${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`))}${th.fg("dim", ` #${gmBest.best.run}:`)} `;
        lines.push(...wrapTextWithAnsi(head + objParts, Math.max(1, width)));
      }
    } else {
      const pf = computeParetoFrontier(cands, st.objectives);
      if (pf.frontier.length > 0) {
        const champParts = st.objectives
          .map((obj) => {
            const ch = pf.champions[obj.name];
            if (!ch) return "";
            const val = ch.values[obj.name];
            const bv = validBase?.values[obj.name];
            let dStr = "";
            if (bv !== undefined && bv > 0 && val !== bv) {
              const p = ((val - bv) / Math.abs(bv)) * 100;
              const col = isBetter(val, bv, obj.direction) ? "success" : "error";
              dStr = th.fg(col, ` ${p > 0 ? "+" : ""}${p.toFixed(1)}%`);
            }
            return `${th.fg("warning", th.bold(`★ ${obj.name}: ${formatNum(val, obj.unit ?? "")}`))}${dStr}${th.fg("dim", ` #${ch.run}`)}`;
          })
          .filter(Boolean)
          .join(th.fg("dim", " · "));
        const frontierLine = `  ${th.fg("muted", `Frontier (${pf.frontier.length}):`)} ${champParts}`;
        lines.push(...wrapTextWithAnsi(frontierLine, Math.max(1, width)));
      }
    }
  } else if (bestPrimary !== null) {
    let progressLine = `  ${th.fg("muted", "Progress:")} ${th.fg("warning", th.bold(`★ ${st.metricName}: ${formatNum(bestPrimary, st.metricUnit)}`))}${th.fg("dim", ` #${bestRunNum}`)}`;

    if (baseline !== null && baseline !== 0 && bestPrimary !== baseline) {
      const pct = ((bestPrimary - baseline) / baseline) * 100;
      const sign = pct > 0 ? "+" : "";
      const color = isBetter(bestPrimary, baseline, st.bestDirection) ? "success" : "error";
      progressLine += th.fg(color, ` (${sign}${pct.toFixed(1)}%)`);
    }

    const original = firstComparableBaseline(st.results, st.metricName, st.metricUnit, st.bestDirection);
    if (original && original.segment !== st.currentSegment && original.metric !== 0) {
      const pct = ((bestPrimary - original.metric) / Math.abs(original.metric)) * 100;
      progressLine += th.fg("dim", ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline)`);
    }
    // Keep both comparisons readable in narrow panes and with long metric
    // names. Truncating this line silently hid the first-baseline suffix.
    lines.push(...wrapTextWithAnsi(progressLine, Math.max(1, width)));

    // Progress secondary metrics — compact single line showing only major changes (|delta| >= 1%)
    if (st.secondaryMetrics.length > 0) {
      const indent = "            "; // 12 chars to align under progress value
      const majorParts: Array<{ absPct: number; part: string }> = [];
      for (const sm of st.secondaryMetrics) {
        const val = bestSecondary[sm.name];
        const bv = baselineSec[sm.name];
        if (val !== undefined && bv !== undefined && bv !== 0 && val !== bv) {
          const p = ((val - bv) / bv) * 100;
          if (Math.abs(p) < 1.0) continue;
          const s = p > 0 ? "+" : "";
          const dir = resolveSecondaryDirection(sm, st.bestDirection);
          const c = isBetter(val, bv, dir) ? "success" : "error";
          const part = th.fg("muted", `${sm.name}: ${formatNum(val, sm.unit)}`) + th.fg(c, ` ${s}${p.toFixed(1)}%`);
          majorParts.push({ absPct: Math.abs(p), part });
        }
      }
      if (majorParts.length > 0) {
        majorParts.sort((a, b) => b.absPct - a.absPct);
        const top = majorParts.slice(0, 4).map((x) => x.part).join("  ");
        lines.push(truncateToWidth(`  ${th.fg("dim", indent)}${top}`, width));
      }
    }
  }

  // Determine visible rows once — used for both column sizing and rendering
  const effectiveMax = maxRows <= 0 ? st.results.length : maxRows;
  const startIdx = Math.max(0, st.results.length - effectiveMax);
  const rowsToRender = st.results.slice(startIdx);

  // Only show secondary metric columns that have at least one value in rendered rows
  const secMetrics = st.secondaryMetrics.filter((sm) =>
    rowsToRender.some((r) => (r.metrics ?? {})[sm.name] !== undefined)
  );

  // Column definitions
  // Primary column: "★ " prefix (2 visible) + metric name + 1 padding, clamped to 25% of width
  const primaryLabel = "★ " + (st.metricName || "metric");
  const primaryW = Math.max(11, Math.min(Math.floor(width * 0.25), visibleWidth(primaryLabel) + 1));
  const col = { idx: 3, commit: 8, primary: primaryW, status: 15 };
  const minDescW = Math.max(10, Math.floor(width * 0.25));
  const fixedW = col.idx + col.commit + col.primary + col.status + 6;

  // Compute each secondary column width from actual content: max(name, widest value) + 1 padding
  const secColWidths: number[] = secMetrics.map((sm) => {
    let maxW = visibleWidth(sm.name);
    for (const r of rowsToRender) {
      const val = (r.metrics ?? {})[sm.name];
      if (val !== undefined) {
        maxW = Math.max(maxW, visibleWidth(formatNum(val, sm.unit)));
      }
    }
    return maxW + 1;
  });

  const totalSecWidth = () => secColWidths.slice(0, visibleSecMetrics.length).reduce((a, b) => a + b, 0);

  // Drop secondary columns from the right until they fit
  let visibleSecMetrics = secMetrics;
  while (visibleSecMetrics.length > 0 && totalSecWidth() > width - fixedW - minDescW) {
    visibleSecMetrics = visibleSecMetrics.slice(0, -1);
  }

  const descW = Math.max(minDescW, width - fixedW - totalSecWidth());

  // Table header — primary metric name bolded with ★
  let headerLine =
    `  ${th.fg("muted", "#".padEnd(col.idx))}` +
    `${th.fg("muted", "commit".padEnd(col.commit))}` +
    `${th.fg("warning", th.bold(truncateToWidth(primaryLabel, col.primary - 1).padEnd(col.primary)))}`;

  for (let si = 0; si < visibleSecMetrics.length; si++) {
    const sm = visibleSecMetrics[si];
    headerLine += th.fg(
      "muted",
      sm.name.padEnd(secColWidths[si])
    );
  }

  headerLine +=
    `${th.fg("muted", "status".padEnd(col.status))}` +
    `${th.fg("muted", "description")}`;

  lines.push(
    headerHints.length > 0
      ? appendRightAlignedAdaptiveHint(headerLine, width, th, headerHints)
      : truncateToWidth(headerLine, width, "…", true)
  );
  lines.push(
    truncateToWidth(
      `  ${th.fg("borderMuted", "─".repeat(Math.max(0, width - 4)))}`,
      width
    )
  );

  // Baseline values for delta display (current segment only)
  const baselinePrimary = findBaselineMetric(st.results, st.currentSegment);
  const baselineSecondary = findBaselineSecondary(
    st.results,
    st.currentSegment,
    st.secondaryMetrics
  );

  // Show max 6 recent runs, with a note about hidden earlier ones
  if (startIdx > 0) {
    lines.push(
      truncateToWidth(
        `  ${th.fg("dim", `… ${startIdx} earlier run${startIdx === 1 ? "" : "s"}`)}`,
        width
      )
    );
  }

  const baselineIndex = st.results.indexOf(firstSuccessfulRun(st.results, st.currentSegment)!);

  for (let i = startIdx; i < st.results.length; i++) {
    const r = st.results[i];
    const isOld = r.segment !== st.currentSegment;
    const isBaseline = !isOld && i === baselineIndex;

    const color = isOld
      ? "dim"
      : r.status === "keep"
        ? "success"
        : r.status === "crash" || r.status === "checks_failed"
          ? "error"
          : "warning";

    // Primary metric with color coding
    const primaryStr = formatNum(r.metric, st.metricUnit);
    let primaryColor: Parameters<typeof th.fg>[0] = isOld ? "dim" : "text";
    if (!isOld) {
      if (isBaseline) {
        primaryColor = "text"; // baseline row — normal text
      } else if (
        baselinePrimary !== null &&
        r.status === "keep" &&
        r.metric > 0
      ) {
        if (isBetter(r.metric, baselinePrimary, st.bestDirection)) {
          primaryColor = "success";
        } else if (r.metric !== baselinePrimary) {
          primaryColor = "error";
        }
      }
    }

    const idxStr = th.fg("dim", String(i + 1).padEnd(col.idx));
    const commitStr = isOld
      ? "(old)".padEnd(col.commit)
      : r.status !== "keep"
        ? "—".padStart(Math.ceil(col.commit / 2)).padEnd(col.commit)
        : r.commit.padEnd(col.commit);

    let rowLine =
      `  ${idxStr}` +
      `${th.fg(isOld ? "dim" : "accent", commitStr)}` +
      `${th.fg(primaryColor, isOld ? primaryStr.padEnd(col.primary) : th.bold(primaryStr.padEnd(col.primary)))}`;

    // Secondary metrics (only visible columns)
    const rowMetrics = r.metrics ?? {};
    for (let si = 0; si < visibleSecMetrics.length; si++) {
      const sm = visibleSecMetrics[si];
      const colW = secColWidths[si];
      const val = rowMetrics[sm.name];
      if (val !== undefined) {
        const secStr = formatNum(val, sm.unit);
        let secColor: Parameters<typeof th.fg>[0] = "dim";
        if (!isOld) {
          const bv = baselineSecondary[sm.name];
          if (isBaseline) {
            secColor = "text";
          } else if (bv !== undefined && bv !== 0) {
            const dir = resolveSecondaryDirection(sm, st.bestDirection);
            secColor = val === bv ? "muted" : isBetter(val, bv, dir) ? "success" : "error";
          }
        }
        rowLine += th.fg(secColor, secStr.padEnd(colW));
      } else {
        rowLine += th.fg("dim", "—".padEnd(colW));
      }
    }

    rowLine +=
      `${th.fg(color, r.status.padEnd(col.status))}` +
      `${th.fg("muted", r.description.slice(0, descW))}`;

    lines.push(truncateToWidth(rowLine, width));
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function autoresearchExtension(pi: ExtensionAPI) {
  const BENCHMARK_GUARDRAIL =
    "Be careful not to overfit to the benchmarks and do not cheat on the benchmarks.";

  const shortcuts = resolveAutoresearchShortcuts();

  // The widget shows the first hint that fits its width, so a configured
  // shortcut must come before the longer subcommand or it is never shown.
  const dashboardHintVariants = (): string[] => {
    const shortcut = shortcuts.fullscreenDashboard;
    return shortcut ? [`${shortcut} fullscreen`, shortcut] : ["/autoresearch dashboard"];
  };

  const runtimeStore = createRuntimeStore();
  const getSessionKey = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
  const getRuntime = (ctx: ExtensionContext): AutoresearchRuntime =>
    runtimeStore.ensure(getSessionKey(ctx));

  // Registering through this gates the tool with defaultActive: false so it is
  // never exposed until autoresearch mode is explicitly activated.
  const gatedToolNames = new Set<string>();
  const registerGatedTool = <TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void => {
    gatedToolNames.add(tool.name);
    pi.registerTool({ ...tool, defaultActive: false });
  };

  // The experiment tools are declared to the model exactly while the loop is on.
  const syncGatedTools = (enabled: boolean): void => {
    const current = pi.getActiveTools();
    const activeTools = new Set(current); // setActiveTools replaces the whole set
    for (const tool of gatedToolNames) {
      enabled ? activeTools.add(tool) : activeTools.delete(tool);
    }
    if (activeTools.size !== current.length || current.some((tool) => !activeTools.has(tool))) {
      pi.setActiveTools([...activeTools]);
    }
  };

  const isAutoresearchActive = (runtime: AutoresearchRuntime): boolean =>
    loop.isOn(runtime.loop);

  // -----------------------------------------------------------------------
  // Facts for the machine, read where they live
  // -----------------------------------------------------------------------

  const isBusy = (ctx: ExtensionContext): boolean => !ctx.isIdle();

  // Pi does not say whether the run in flight is being aborted: its signal
  // shows an Esc during a turn, and the loop remembers its own aborts.
  const isAborting = (ctx: ExtensionContext): boolean =>
    isBusy(ctx) && (getRuntime(ctx).abortRequested || ctx.signal?.aborted === true);

  const failureStreakOf = (runtime: AutoresearchRuntime): number =>
    countConsecutiveDiscardOrCrashResults(runtime.state);

  const hasDiskSessionLog = (ctx: ExtensionContext): boolean =>
    fs.existsSync(autoresearchJsonlPath(resolveWorkDir(ctx.cwd)));

  const hasSessionLog = (ctx: ExtensionContext): boolean => {
    if (hasDiskSessionLog(ctx)) return true;
    const branchEntries = ctx.sessionManager.getBranch() as unknown as Array<{
      type?: string;
      customType?: string;
      data?: unknown;
    }>;
    return reconstructFromSessionBranch(branchEntries) !== null;
  };

  // Session files can appear after startup (the create skill writes them) and
  // can be deleted to stop. MUST check disk files only — Pi's append-only session
  // branch retains old custom entries forever, so checking it here would make
  // deleting .auto/ unable to stop or clear a paused session!
  const filesObserved = (ctx: ExtensionContext, atTurnEnd: boolean): loop.Event => {
    const present = hasDiskSessionLog(ctx) || hasAutoresearchRules(ctx);
    return { type: "files_observed", present, mode: present ? restoredMode(ctx, present) : "off", atTurnEnd };
  };

  // -----------------------------------------------------------------------
  // perform: the one place the lifecycle touches the world
  // -----------------------------------------------------------------------

  const NOTICES: Record<loop.Notice, readonly [text: string, level: "info" | "error"]> = {
    paused: ["Autoresearch paused — resume with '/autoresearch resume'; stop with finalize or delete .auto", "info"],
    off: ["Autoresearch mode OFF", "info"],
    off_aborting: ["Autoresearch mode OFF — aborting current run", "info"],
    finalized: ["Autoresearch finalized — loop stopped", "info"],
    loading_finalize: ["Loading autoresearch-finalize skill", "info"],
    nothing_to_finalize: ["No logged experiments to finalize — use '/autoresearch <goal>' to start a session", "error"],
    nothing_to_resume: ["No autoresearch session to resume — start with '/autoresearch <goal>'", "info"],
    already_active: ["Autoresearch already active — use '/autoresearch pause' to pause or finalize to stop", "info"],
    started_with_playbook: ["Autoresearch mode ON — rules loaded from .auto/prompt.md", "info"],
    started_with_create_skill: ["Autoresearch mode ON — no .auto/prompt.md found, loading autoresearch-create skill", "info"],
    create_skill_started: ["Autoresearch mode ON — create skill activated experiment tools", "info"],
    recovered: ["Autoresearch mode ON — recovered from session files", "info"],
  };

  const recordMode = (ctx: ExtensionContext, mode: loop.Mode): void => {
    pi.appendEntry(AUTORESEARCH_ACTIVATION_ENTRY, {
      version: 1,
      workDir: canonicalPath(resolveWorkDir(ctx.cwd)),
      active: mode === "on",
      paused: mode === "paused",
    });
  };

  const beforeHookSteer = (ctx: ExtensionContext): Promise<string | null> => {
    const workDir = resolveWorkDir(ctx.cwd);
    const state = getRuntime(ctx).state;
    return fireHook({
      event: "before",
      cwd: workDir,
      next_run: state.results.length + 1,
      last_run: readLastRun(workDir),
      session: buildSessionSnapshot(state),
    });
  };

  const announceIteration = async (ctx: ExtensionContext): Promise<void> => {
    const steer = await beforeHookSteer(ctx);
    if (steer) pi.sendUserMessage(steer, { deliverAs: "steer" });
  };

  // No .auto/prompt.md yet: load the create skill so the agent follows the
  // setup guidelines. `/skill:<name>` is expanded to the full SKILL.md when
  // sent with `expandPromptTemplates` (see sendWhenReady), and trailing args
  // become the session goal. The message must START with `/skill:` for the
  // expansion to trigger, so hook output is prepended only when prompt.md exists.
  const kickoff = async (ctx: ExtensionContext, playbook: boolean, goal: string): Promise<void> => {
    const message = playbook
      ? ["Autoresearch mode active.", goal, BENCHMARK_GUARDRAIL].filter(Boolean).join(" ")
      : ["/skill:autoresearch-create", goal, BENCHMARK_GUARDRAIL].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    const steer = await beforeHookSteer(ctx);
    sendWhenReady(ctx, steer && playbook ? `${steer}\n\n${message}` : message);
  };

  const clearLog = (ctx: ExtensionContext, paused: boolean): void => {
    const workDir = resolveWorkDir(ctx.cwd);
    getRuntime(ctx).state = createExperimentState();
    stopDashboardServer();
    updateWidget(ctx);

    const mode = paused ? "paused" : "OFF";
    const deletedPaths: string[] = [];
    for (const jsonlPath of Object.values(sessionFileCandidates(workDir, "log"))) {
      if (!fs.existsSync(jsonlPath)) continue;
      const shown = path.relative(workDir, jsonlPath) || path.basename(jsonlPath);
      try {
        fs.unlinkSync(jsonlPath);
        deletedPaths.push(shown);
      } catch (error) {
        ctx.ui.notify(`Failed to delete ${shown}: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
    }
    ctx.ui.notify(
      deletedPaths.length > 0
        ? `Deleted ${deletedPaths.join(", ")}. Autoresearch ${mode}`
        : `No session log found. Autoresearch ${mode}`,
      "info",
    );
  };

  type Reply = loop.Event | void;

  const perform = (ctx: ExtensionContext, effect: loop.Effect): Reply | Promise<Reply> => {
    switch (effect.type) {
      case "abort":
        getRuntime(ctx).abortRequested = isBusy(ctx);
        ctx.abort();
        return;
      case "record":
        recordMode(ctx, effect.mode);
        return;
      case "notify":
        ctx.ui.notify(...NOTICES[effect.message]);
        return;
      case "notify_stopped":
        ctx.ui.notify(stopCauseText(effect), "info");
        return;
      case "continue":
      case "repair_turn":
        // Performed by the boundary handler: Pi takes them as its return value.
        return;
      case "reload_session":
        reloadExperimentData(ctx);
        return {
          type: "session_reloaded",
          aborting: isAborting(ctx),
          failureStreak: failureStreakOf(getRuntime(ctx)),
          atTurnEnd: effect.atTurnEnd,
        };
      case "announce_iteration":
        return announceIteration(ctx);
      case "kickoff":
        return kickoff(ctx, effect.playbook, effect.goal);
      case "clear_ui":
        stopDashboardServer();
        clearSessionUi(ctx);
        return;
      case "clear_log":
        clearLog(ctx, effect.paused);
        return;
      case "await_idle":
        return (ctx as ExtensionCommandContext).waitForIdle();
      case "load_finalize_skill":
        sendWhenReady(ctx, FINALIZE_KICKOFF);
        return;
    }
  };

  // -----------------------------------------------------------------------
  // The loop: event → step → perform, replies fed straight back
  // -----------------------------------------------------------------------

  type Pending = void | Promise<void>;
  const isPending = (value: unknown): value is Promise<unknown> =>
    typeof (value as { then?: unknown } | null | undefined)?.then === "function";

  type Widget = "paused" | "on" | "hidden";
  const widgetOf = (state: loop.State): Widget =>
    state.phase === "paused" ? "paused" : loop.isOn(state) ? "on" : "hidden";

  // What follows from the state rather than from any one transition: the tool
  // loadout, the iteration stopwatch and the widget.
  // Keep experiment_set & experiment available while paused (phase !== "off")
  // so the user can interactively run a manual check or tweak config without
  // resuming the autonomous loop; only hide tools when phase === "off".
  const reconcile = (ctx: ExtensionContext, before: loop.State, event: loop.Event): void => {
    const runtime = getRuntime(ctx);
    const on = loop.isOn(runtime.loop);
    const toolsAvailable = runtime.loop.phase !== "off";
    if ((loop.isOn(before) && !on) || event.type === "session_restored") runtime.iterationStartedAt = undefined;
    if (on && runtime.iterationStartedAt === undefined) runtime.iterationStartedAt = Date.now();
    syncGatedTools(toolsAvailable);
    if (widgetOf(before) !== widgetOf(runtime.loop)) updateWidget(ctx);
  };

  const performFrom = (
    ctx: ExtensionContext,
    effects: readonly loop.Effect[],
    index: number,
    performed: loop.Effect[],
  ): Pending => {
    for (let i = index; i < effects.length; i++) {
      performed.push(effects[i]);
      const reply = perform(ctx, effects[i]);
      const answer = (answered: Reply): Pending => (answered ? feed(ctx, answered, performed) : undefined);
      // Stay synchronous unless an effect really waits, so a handler's state
      // and its effects are settled before anything else can run.
      const pending = isPending(reply) ? reply.then(answer) : answer(reply);
      if (isPending(pending)) return pending.then(() => performFrom(ctx, effects, i + 1, performed));
    }
  };

  const feed = (ctx: ExtensionContext, event: loop.Event, performed: loop.Effect[]): Pending => {
    const runtime = getRuntime(ctx);
    const before = runtime.loop;
    const [state, effects] = loop.step(before, event);
    runtime.loop = state;
    reconcile(ctx, before, event);
    return performFrom(ctx, effects, 0, performed);
  };

  /** Hands the machine an event and performs what it asks for. Resolves to every effect performed. */
  const dispatch = async (ctx: ExtensionContext, event: loop.Event): Promise<readonly loop.Effect[]> => {
    const performed: loop.Effect[] = [];
    const pending = feed(ctx, event, performed);
    if (isPending(pending)) await pending;
    return performed;
  };

  type ContinueEffect = Extract<loop.Effect, { type: "continue" }>;

  const buildBoundaryContinuation = (
    ctx: ExtensionContext,
    existingEntries: readonly SessionBoundaryDraft[],
    effect: ContinueEffect,
    canContinue = false,
    experimentTurnEntryId: string | null = null,
  ): { entries: SessionBoundaryDraft[]; continue: true } => {
    const entries: SessionBoundaryDraft[] = [...existingEntries];
    if (effect.compact) {
      entries.push({
        type: "compaction",
        summary: buildAutoresearchCompactionSummary(
          autoresearchSummaryPathsFor(resolveWorkDir(ctx.cwd)),
        ),
        firstKeptEntryId: experimentTurnEntryId,
      });
    } else if (!canContinue) {
      // Pi's boundary validator rejects `continue: true` when the trailing LLM
      // message has role "assistant". A hidden (`display: false`) custom_message
      // supplies runnable model context without cluttering the chat transcript,
      // and Pi still suppresses continuation if the user presses Esc.
      entries.push({
        type: "custom_message",
        customType: AUTORESEARCH_RESUME_MESSAGE,
        content: effect.compacted
          ? "Continue the next autoresearch iteration from the compaction summary."
          : "Continue the next autoresearch iteration.",
        display: false,
        details: { turn: effect.turn, compacted: effect.compacted },
      });
    }
    return { entries, continue: true };
  };

  const REPAIR_TURN_MESSAGE =
    "Autoresearch mode is now active; experiment_set and experiment are available. Use these tools, not manual shell/log substitutes. If no tool-managed config exists, call experiment_set and measure a fresh baseline. Preserve existing work and history; do not invent historical tool runs.";

  // `continue` and `repair_turn` are performed here: Pi takes them as the
  // return value of the boundary handler the event came from.
  const boundaryResult = (
    ctx: ExtensionContext,
    boundary: { entries: readonly SessionBoundaryDraft[]; context?: { canContinue?: boolean }; messageEntryId?: string },
    effects: readonly loop.Effect[],
  ): { entries: SessionBoundaryDraft[]; continue: true } | undefined => {
    const continuation = effects.find((effect): effect is ContinueEffect => effect.type === "continue");
    if (continuation) {
      return buildBoundaryContinuation(
        ctx,
        boundary.entries,
        continuation,
        boundary.context?.canContinue === true,
        boundary.messageEntryId ?? null,
      );
    }
    if (!effects.some((effect) => effect.type === "repair_turn")) return undefined;
    return {
      entries: [...boundary.entries, {
        type: "custom_message" as const,
        customType: AUTORESEARCH_ACTIVATION_ENTRY,
        content: REPAIR_TURN_MESSAGE,
        display: true,
      }],
      continue: true,
    };
  };

  // Render old session history only; new continuations never append messages.
  pi.registerMessageRenderer?.<AutoresearchResumeDetails>(
    AUTORESEARCH_RESUME_MESSAGE,
    (message, { expanded }, theme) => {
      const turn = message.details?.turn;
      const compacted = message.details?.compacted === true;
      const label = compacted
        ? `↻ Autoresearch continuing after compaction${turn ? ` (turn ${turn})` : ""}`
        : `↻ Autoresearch continuing${turn ? ` (turn ${turn})` : ""}`;
      const body = typeof message.content === "string" ? message.content : "";
      const text = expanded && body
        ? `${theme.fg("accent", label)}\n${theme.fg("dim", body)}`
        : theme.fg("dim", label);
      return new Text(text, 0, 0);
    },
  );

  const autoresearchCompactionFor = (
    ctx: ExtensionContext,
    event: SessionBeforeCompactEvent,
  ) => {
    if (!isAutoresearchActive(getRuntime(ctx))) return undefined;
    return {
      compaction: {
        summary: buildAutoresearchCompactionSummary(
          autoresearchSummaryPathsFor(resolveWorkDir(ctx.cwd)),
        ),
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    };
  };

  // Without `expandPromptTemplates` a `/skill:<name>` kickoff reaches the model as literal text.
  const sendWhenReady = (ctx: ExtensionContext, message: string): void => {
    if (ctx.isIdle()) {
      pi.sendUserMessage(message, { expandPromptTemplates: true });
      return;
    }
    pi.sendUserMessage(message, { expandPromptTemplates: true, deliverAs: "followUp" });
  };

  const hasAutoresearchRules = (ctx: ExtensionContext): boolean =>
    fs.existsSync(autoresearchMdPath(resolveWorkDir(ctx.cwd)));

  const hasLoggedExperiment = (ctxCwd: string): boolean => {
    try {
      const jsonlPath = autoresearchJsonlPath(resolveWorkDir(ctxCwd));
      if (!fs.existsSync(jsonlPath)) return false;
      return reconstructJsonlState(fs.readFileSync(jsonlPath, "utf-8")).results.length > 0;
    } catch {
      return false;
    }
  };

  const readJsonlLines = (workDir: string): string[] => {
    const jsonlPath = autoresearchJsonlPath(workDir);
    if (!fs.existsSync(jsonlPath)) return [];
    return fs.readFileSync(jsonlPath, "utf-8").split("\n").filter(Boolean);
  };

  const readLastRun = (workDir: string): Record<string, unknown> | null => {
    const lines = readJsonlLines(workDir);
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = parseJsonlEntry(lines[i]);
      if (isAutoresearchRunEntry(entry)) return entry;
    }
    return null;
  };

  const buildSessionSnapshot = (state: ExperimentState): SessionSnapshot => ({
    metric_name: state.metricName,
    metric_unit: state.metricUnit,
    direction: state.bestDirection,
    baseline_metric: state.bestMetric,
    best_metric: findBestMetric(state.results, state.currentSegment, state.bestDirection),
    run_count: state.results.length,
    goal: state.name ?? "",
  });

  const fireHook = async (payload: HookPayload): Promise<string | null> => {
    const result = await runHook(payload);
    appendHookLogEntryIfConfigured(autoresearchJsonlPath(payload.cwd), payload.event, result);
    return steerMessageFor(payload.event, result);
  };

  // Running experiment state (for spinner in fullscreen overlay)
  let overlayTui: { requestRender: () => void } | null = null;
  let spinnerInterval: ReturnType<typeof setInterval> | null = null;
  let spinnerFrame = 0;
  const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  const clearOverlay = () => {
    overlayTui = null;
    if (spinnerInterval) {
      clearInterval(spinnerInterval);
      spinnerInterval = null;
    }
  };

  const clearSessionUi = (ctx: ExtensionContext) => {
    clearOverlay();
    if (ctx.hasUI) {
      ctx.ui.setWidget("autoresearch", undefined);
      ctx.ui.setStatus?.("autoresearch", undefined);
    }
  };

  /** Record the settings now in force, without starting a new baseline, in the session tree and its mirror. */
  const recordSettings = (ctx: ExtensionContext): void => {
    if (!hasSessionLog(ctx)) return;
    const state = getRuntime(ctx).state;
    refreshConfigLimits(ctx.cwd, state);
    const payload = configEntryPayload(state, ctx.cwd, false);
    pi.appendEntry(CONFIG_ENTRY_TYPE, payload);
    try {
      fs.appendFileSync(autoresearchJsonlPath(resolveWorkDir(ctx.cwd)), JSON.stringify({ type: "config", ...payload }) + "\n");
    } catch {
      // best-effort mirror
    }
  };

  // -----------------------------------------------------------------------
  // State reconstruction
  // -----------------------------------------------------------------------

  const reloadExperimentData = (ctx: ExtensionContext, movedInTree = false): void => {
    const runtime = getRuntime(ctx);
    runtime.state = createExperimentState();

    let state = runtime.state;

    // Resolve effective working directory (config stays in ctx.cwd, files in workDir)
    const workDir = resolveWorkDir(ctx.cwd);

    // Primary: Pi-native session tree (`sessionManager.getBranch()`) — automatically
    // follows Pi /tree forks & rewinds and never conflicts with git branch checkouts.
    const branchEntries = ctx.sessionManager.getBranch() as unknown as Array<{
      type?: string;
      customType?: string;
      data?: unknown;
    }>;
    let loadedFromSessionOrJsonl = false;
    const applyReconstructed = (reconstructed: ReturnType<typeof reconstructJsonlState>) => {
      if (movedInTree) restoreSettingsFile(ctx.cwd, reconstructed);
      applyReconstructedState(state, reconstructed);
      if (state.results.length > 0) loadedFromSessionOrJsonl = true;
    };

    if (movedInTree) {
      trimMirrorToBranch(workDir, branchEntries);
      broadcastDashboardUpdate(workDir);
    }
    const fromBranch = reconstructFromSessionBranch(branchEntries);
    if (fromBranch) {
      applyReconstructed(fromBranch);
    }

    // Fallback: read from .auto/log.jsonl mirror (backward compat / fresh sessions opting in via /autoresearch resume)
    const jsonlPath = autoresearchJsonlPath(workDir);
    const hasPersistedLog = fs.existsSync(jsonlPath);
    if (!fromBranch) {
      try {
        if (hasPersistedLog) {
          applyReconstructed(reconstructJsonlState(fs.readFileSync(jsonlPath, "utf-8")));
        }
      } catch {
        // Fall through to legacy message history
      }
    }

    // Legacy fallback: reconstruct from old toolResult messages (pre-v2)
    if (!loadedFromSessionOrJsonl) {
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "message") continue;
        const msg = entry.message;
        if (msg.role !== "toolResult" || (msg.toolName !== "experiment" && msg.toolName !== "log_experiment"))
          continue;
        const details = msg.details as { state?: ExperimentState } | undefined;
        if (details?.state) {
          runtime.state = cloneExperimentState(details.state);
          state = runtime.state;
          if (!state.secondaryMetrics) state.secondaryMetrics = [];
          if (state.metricUnit === "s" && state.metricName === "metric") {
            state.metricUnit = "";
          }
          for (const r of state.results) {
            if (!r.metrics) r.metrics = {};
            if (r.confidence === undefined) r.confidence = null;
          }
          if (state.confidence === undefined) {
            state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
          }
        }
      }
    }


    // Read max experiments and optional compaction cadence from config file
    refreshConfigLimits(ctx.cwd, state);

  };

  // A playbook already establishes intent, even before the first tool-managed
  // log exists. Manual off and redirected-workingDir isolation still win.
  const restoredMode = (ctx: ExtensionContext, files: boolean): loop.Mode => {
    const workDir = resolveWorkDir(ctx.cwd);
    if (shouldAutoActivateAutoresearch(ctx.cwd, workDir, files, recordedActivationDecision(ctx, workDir))) return "on";
    const lastActivation = ctx.sessionManager.getBranch()
      .filter((entry): entry is CustomEntry => entry.type === "custom")
      .map(autoresearchActivationData)
      .filter((data) => data && samePath(data.workDir!, workDir)).at(-1);
    return lastActivation?.paused && files ? "paused" : "off";
  };

  const restoreSession = async (ctx: ExtensionContext, movedInTree = false): Promise<void> => {
    reloadExperimentData(ctx, movedInTree);
    const files = hasSessionLog(ctx) || hasAutoresearchRules(ctx);
    await dispatch(ctx, { type: "session_restored", mode: restoredMode(ctx, files), files });
    updateWidget(ctx);
  };

function buildHistoryAnnotations(
  state: ExperimentState,
): { frontierRuns?: ReadonlySet<number>; runLabels?: ReadonlyMap<number, string> } {
  if (state.objectives.length < 2) return {};
  const cands = buildParetoCandidates(state.results, state.currentSegment, state.metricName);
  const base = findValidBaseline(cands, state.objectives);
  const runLabels = new Map<number, string>();

  if (state.selectionStrategy === "geomean") {
    for (const c of cands) {
      if (!base) continue;
      const sc = computeGeoMeanScore(c.values, base.values, state.objectives, null);
      if (sc) {
        const s = sc.deltaPct >= 0 ? "+" : "";
        runLabels.set(c.run, `${s}${sc.deltaPct.toFixed(1)}%`);
      }
    }
    const best = findGeoMeanBest(cands, state.objectives, state.maxRegressionPercent);
    const frontierRuns = best ? new Set([best.best.run]) : undefined;
    return { frontierRuns, runLabels };
  }

  const pf = computeParetoFrontier(cands, state.objectives);
  const frontierRuns = new Set(pf.frontier.map((p) => p.run));
  for (const c of cands) {
    // Show which objective this run champions, or its geo-mean delta vs baseline
    const wonObj = state.objectives.find((o) => pf.champions[o.name]?.run === c.run);
    if (wonObj && base) {
      const val = c.values[wonObj.name];
      const bv = base.values[wonObj.name];
      const pct = bv > 0 ? ((val - bv) / Math.abs(bv)) * 100 : 0;
      const shortName = wonObj.name.split("_")[0];
      const s = pct >= 0 ? "+" : "";
      runLabels.set(c.run, `${shortName} ${s}${pct.toFixed(1)}%`);
    } else if (base) {
      const sc = computeGeoMeanScore(c.values, base.values, state.objectives, null);
      if (sc) {
        const s = sc.deltaPct >= 0 ? "+" : "";
        runLabels.set(c.run, `${s}${sc.deltaPct.toFixed(1)}%`);
      }
    }
  }
  return { frontierRuns, runLabels };
}

  const updateWidget = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;

    const runtime = getRuntime(ctx);
    const state = runtime.state;

    if (runtime.loop.phase === "paused") {
      ctx.ui.setWidget("autoresearch", ["🔬 autoresearch paused — /autoresearch resume to continue"]);
      ctx.ui.setStatus?.("autoresearch", "autoresearch paused");
      return;
    }
    ctx.ui.setStatus?.("autoresearch", undefined);
    if (!isAutoresearchActive(runtime)) {
      ctx.ui.setWidget("autoresearch", undefined);
      return;
    }

    if (state.results.length === 0) {
      if (!runtime.benchmark) {
        ctx.ui.setWidget("autoresearch", [runtime.state.name
          ? `🔬 autoresearch: ${runtime.state.name} — awaiting first successful baseline`
          : "🔬 autoresearch active — initialize the experiment now with experiment_set"]);
        return;
      }

      ctx.ui.setWidget("autoresearch", (tui, theme) => ({
        render(width: number): string[] {
          const safeWidth = Math.max(1, width || getTuiSize(tui).width);
          const runningLine = joinPartsToWidth(
            [
              theme.fg("accent", "🔬"),
              theme.fg("warning", " running…"),
              state.name ? theme.fg("dim", ` │ ${state.name}`) : "",
              theme.fg("dim", ` │ ${runtime.benchmark?.command ?? ""}`),
              theme.fg("dim", " │ waiting for first logged result"),
            ],
            safeWidth
          );
          return [runningLine];
        },
        invalidate(): void {},
      }));
      return;
    }

    // Compact 3–4 line Pi-native widget (cached by width); full run table lives in /autoresearch dashboard
    ctx.ui.setWidget("autoresearch", (tui, theme) => {
      let cachedWidth: number | undefined;
      let cachedLines: string[] | undefined;

      return {
        render(width: number): string[] {
          const safeWidth = Math.max(1, width || getTuiSize(tui).width);
          if (cachedLines && cachedWidth === safeWidth) return cachedLines;

          const hint = dashboardHintVariants().find((h) => h.length < safeWidth / 2) ?? "";
          const title = truncateDisplayText(
            `🔬 autoresearch${state.name ? `: ${state.name}` : ""}`,
            Math.max(0, safeWidth - 6 - (hint ? visibleWidth(hint) + 2 : 0))
          );
          const hintPart = hint ? ` ${theme.fg("dim", hint)}` : "";
          const fillLen = Math.max(
            0,
            safeWidth - 3 - 1 - visibleWidth(title) - 1 - (hint ? visibleWidth(hint) + 1 : 0)
          );

          // Compact 4–5 line widget: title, Runs+timing, Baseline, Progress (+ major secondaries),
          // and a single-line colored sparkline of the last 24 runs. Full table in /autoresearch dashboard.
          const summaryLines = renderDashboardLines(
            state,
            safeWidth,
            theme,
            0,
            dashboardHintVariants()
          );
          const compact: string[] = [
            truncateToWidth(
              theme.fg("borderMuted", "───") +
                theme.fg("accent", ` ${title} `) +
                theme.fg("borderMuted", "─".repeat(fillLen)) +
                hintPart,
              safeWidth,
              "…",
              true
            ),
          ];
          for (const line of summaryLines) {
            if (line.includes("#") && line.includes("commit") && line.includes("status")) break;
            compact.push(line);
          }
          const segRuns = currentResults(state.results, state.currentSegment);
          const runOffset = state.results.length - segRuns.length;
          const { frontierRuns, runLabels } = buildHistoryAnnotations(state);
          const spark = renderRecentSparkline(segRuns, state.metricUnit, theme, 24, runOffset, frontierRuns, runLabels);
          if (spark) {
            const latest = segRuns[segRuns.length - 1];
            const latestIdx = state.results.length;
            const latestDesc = latest?.description ? ` — ${latest.description}` : "";
            compact.push(
              truncateToWidth(
                `  ${theme.fg("muted", "History:")}  ${spark}  ${theme.fg("dim", `last #${latestIdx} ${latest?.status ?? ""}${latestDesc}`)}`,
                safeWidth
              )
            );
          }

          cachedWidth = safeWidth;
          cachedLines = compact;
          return cachedLines;
        },
        invalidate(): void {
          cachedWidth = undefined;
          cachedLines = undefined;
        },
      };
    });
  };

  // Autoresearch skills (create, hooks — excluding finalize which stops the loop)
  // activate the experiment tools across every entry path: slash input, expanded
  // <skill> tag in before_agent_start, and autonomous `read` of SKILL.md.
  const isActivatingSkillRequest = (text: string): boolean =>
    /^\/(?:skill:)?autoresearch-(?:create|hooks)(?:\s|$)/.test(text.trim());

  const isExpandedActivatingSkill = (text: string): boolean =>
    /^<skill\s+name=["']autoresearch-(?:create|hooks)["'](?:\s|>)/.test(text.trim());

  const isActivatingSkillReadPath = (rawPath: string): boolean =>
    /\/autoresearch-(?:create|hooks)\/SKILL\.md$/.test(rawPath.replace(/\\/g, "/"));

  const isFinalizeSkillRequest = (text: string): boolean =>
    /^\/(?:skill:)?autoresearch[-:]finalize(?:\s|$)/.test(text.trim());

  pi.on("input", async (event, ctx) => {
    if (isActivatingSkillRequest(event.text)) {
      await dispatch(ctx, { type: "create_skill_invoked", aborting: isAborting(ctx) });
    } else if (isFinalizeSkillRequest(event.text) && getRuntime(ctx).loop.phase !== "off") {
      await dispatch(ctx, { type: "off_requested", busy: isBusy(ctx), playbook: false });
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "read") return;
    const rawPath = (event.input as { path?: unknown } | undefined)?.path;
    if (typeof rawPath === "string" && isActivatingSkillReadPath(rawPath)) {
      await dispatch(ctx, { type: "create_skill_invoked", aborting: isAborting(ctx) });
    }
  });

  /**
   * Pi's `/tree` and `/fork` never ask, because nothing is lost. The one exception here: log entries
   * that no branch of this session holds would be removed for good. Without a UI the move goes ahead.
   */
  const confirmRemovingLogEntries = async (
    ctx: ExtensionContext,
    staying: readonly SessionEntryLike[],
  ): Promise<{ cancel: true } | undefined> => {
    const lost = recordsOnlyOnDisk(ctx, staying);
    if (lost === 0 || !ctx.hasUI) return undefined;
    const question = removalQuestion(lost);
    return (await ctx.ui.confirm(question.title, question.message)) ? undefined : { cancel: true };
  };

  const recordsOnlyOnDisk = (ctx: ExtensionContext, staying: readonly SessionEntryLike[]): number => {
    try {
      const mirror = fs.readFileSync(autoresearchJsonlPath(resolveWorkDir(ctx.cwd)), "utf-8");
      return mirrorRecordsOnlyOnDisk(mirror, staying, ctx.sessionManager.getEntries() as unknown as SessionEntryLike[]);
    } catch {
      return 0;
    }
  };

  type IdentifiedEntry = SessionEntryLike & { id?: string };
  const branchTo = (ctx: ExtensionContext, leafId?: string) =>
    ctx.sessionManager.getBranch(leafId) as unknown as IdentifiedEntry[];

  const tellWhatWasLeftBehind = (ctx: ExtensionContext, notice: string | null): void => {
    if (notice && ctx.hasUI) ctx.ui.notify(notice, "info");
  };

  pi.on("session_before_tree", async (event, ctx) =>
    confirmRemovingLogEntries(ctx, branchTo(ctx, event.preparation.targetId)));

  pi.on("session_before_fork", async (event, ctx) => {
    const current = branchTo(ctx);
    const forkedFrom = current.findIndex((entry) => entry.id === event.entryId);
    if (forkedFrom < 0) return undefined;
    const stayingCount = event.position === "at" ? forkedFrom + 1 : forkedFrom;
    const staying = current.slice(0, stayingCount);
    const declined = await confirmRemovingLogEntries(ctx, staying);
    // Said before the fork: the new session no longer holds the runs it leaves, so it could not say it after.
    if (!declined) tellWhatWasLeftBehind(ctx, leftBehindNotice(staying, current.slice(stayingCount), "fork"));
    return declined;
  });

  // Moving within the tree (or forking from it) takes the settings recorded at that point.
  // A plain start keeps `.auto/config.json` as it is, so edits made by hand survive.
  pi.on("session_start", async (e, ctx) => restoreSession(ctx, e?.reason === "fork"));
  pi.on("session_tree", async (event, ctx) => {
    await restoreSession(ctx, true);
    if (!event?.oldLeafId) return;
    const staying = branchTo(ctx);
    const stillHere = new Set(staying.map((entry) => entry.id));
    const leaving = branchTo(ctx, event.oldLeafId).filter((entry) => !stillHere.has(entry.id));
    tellWhatWasLeftBehind(ctx, leftBehindNotice(staying, leaving, "tree"));
  });
  pi.on("session_before_switch", async () => {
    clearOverlay();
  });
  pi.on("session_shutdown", async (_e, ctx) => {
    clearSessionUi(ctx);
    runtimeStore.clear(getSessionKey(ctx));
    ctx.ui.setStatus?.("autoresearch", undefined);
    stopDashboardServer();
  });

  pi.on("session_before_compact", async (event, ctx) => {
    return autoresearchCompactionFor(ctx, event);
  });

  pi.on("session_compact", async (event, ctx) => {
    await dispatch(ctx, {
      type: "session_compact",
      reason: event.reason,
      willRetry: event.willRetry,
      idle: !isBusy(ctx),
    });
  });

  pi.on("session_compact_failed", async (_event, ctx) => {
    await dispatch(ctx, { type: "session_compact_failed" });
  });

  const isContextOverCompactionLimit = (ctx: ExtensionContext, state: ExperimentState): boolean => {
    const usage = ctx.getContextUsage?.();
    if (!usage) return false;
    if (state.compactAtTokens !== null && typeof usage.tokens === "number" && Number.isFinite(usage.tokens)) {
      if (usage.tokens >= state.compactAtTokens) return true;
    }
    if (state.compactAtPercent !== null) {
      const pct = typeof usage.percent === "number" && Number.isFinite(usage.percent)
        ? usage.percent
        : (typeof usage.tokens === "number" && Number.isFinite(usage.tokens) && usage.contextWindow > 0)
          ? (usage.tokens / usage.contextWindow) * 100
          : null;
      if (pct !== null && pct >= state.compactAtPercent) return true;
    }
    return false;
  };

  pi.on("turn_end", async (event, ctx) => {
    const observed = event.outcome === "completed" ? await dispatch(ctx, filesObserved(ctx, true)) : [];
    const runtime = getRuntime(ctx);
    refreshConfigLimits(ctx.cwd, runtime.state);
    const ended = await dispatch(ctx, {
      type: "turn_end",
      outcome: event.outcome,
      compactEvery: runtime.state.compactEvery,
      contextOverLimit: isContextOverCompactionLimit(ctx, runtime.state),
      failureStreak: failureStreakOf(runtime),
      playbook: hasAutoresearchRules(ctx),
    });
    return boundaryResult(ctx, event, [...ended, ...observed]);
  });

  pi.on("agent_end", async () => {
    if (overlayTui) overlayTui.requestRender();
  });

  // Final actionable boundary: fires only after Pi has finished retries,
  // auto-compaction, and queued user follow-ups.
  pi.on("agent_before_settle", async (event, ctx) => {
    const runtime = getRuntime(ctx);
    refreshConfigLimits(ctx.cwd, runtime.state);
    const effects = await dispatch(ctx, {
      type: "agent_before_settle",
      outcome: event.outcome,
      failureStreak: failureStreakOf(runtime),
      playbook: hasAutoresearchRules(ctx),
    });
    return boundaryResult(ctx, { entries: event.entries, context: event.context }, effects);
  });

  pi.on("agent_settled", async (event, ctx) => {
    await dispatch(ctx, { type: "agent_settled", aborted: event.aborted });
    getRuntime(ctx).abortRequested = false;
    if (overlayTui) overlayTui.requestRender();
  });

  // When in autoresearch mode, attach a structured prompt section instead of
  // forcing a full systemPrompt override — Pi diffs sections mid-conversation
  // so toggling checks/ideas or autoresearch mode preserves the prompt cache.
  pi.on("before_agent_start", async (event, ctx) => {
    // A new run is starting, so no abort of an earlier one is still in flight.
    getRuntime(ctx).abortRequested = false;
    // Also handle callers that already expanded the skill before delivery.
    const prompt = event.prompt ?? "";
    if (isActivatingSkillRequest(prompt) || isExpandedActivatingSkill(prompt)) {
      await dispatch(ctx, { type: "create_skill_invoked", aborting: isAborting(ctx) });
    }
    await dispatch(ctx, filesObserved(ctx, false));
    const runtime = getRuntime(ctx);
    const sections = event.systemPromptOptions?.sections;

    if (!isAutoresearchActive(runtime)) {
      if (sections) delete sections.autoresearch;
      return;
    }

    refreshConfigLimits(ctx.cwd, runtime.state);

    const workDir = resolveWorkDir(ctx.cwd);
    const mdPath = autoresearchMdPath(workDir);
    const ideasPath = autoresearchIdeasPath(workDir);
    const checksPath = autoresearchChecksPath(workDir);

    // Keep this section completely static across turns (never branch on fs.existsSync
    // of .auto/checks.sh or .auto/ideas.md) so creating/updating session files never
    // busts the LLM prompt cache mid-loop.
    const extra =
      "## Autoresearch Mode (ACTIVE)" +
      "\nYou are in autoresearch mode. Optimize your metric(s) through an autonomous experiment loop." +
      "\nCall experiment_set as soon as the objective(s) are known, before implementation or optimization — pass a single metric or 2+ co-equal `objectives` for Pareto frontier mode. Then call experiment for every attempt: it runs the benchmark (+ checks if present), tees full output to temp logs, logs results directly into Pi's session tree (with a gitignored `.auto/log.jsonl` mirror), auto-commits clean code on `keep` (maintaining `autoresearch/frontier/run-<N>` branches in Pareto mode), and on non-keep saves the attempt under a git ref and reverts to the last kept code, so every run starts clean. Keep iterating autonomously until interrupted or the user asks to pause or stop." +
      `\nExperiment rules: ${mdPath} — read this file at the start of every session and after compaction.` +
      `\nOptional backpressure checks (${checksPath}): when present, run automatically after passing benchmarks; failures log as checks_failed and revert like a discard.` +
      `\nOptional ideas backlog (${ideasPath}): record promising deferred ideas and prune tried/stale entries.` +
      "\nSession files under `.auto/` are auto-excluded in `.git/info/exclude` so code branches stay pure and switching Pareto frontier branches never rewinds your Pi session log." +
      `\n${BENCHMARK_GUARDRAIL}` +
      '\nIf the user sends a message while an experiment is running, let experiment finish first, then address their message. Because the extension auto-continues after logged experiments while mode is `on`, call `experiment_set({ mode: "paused" })` (or `mode: "off"` to end the session, or `max_iterations` for a fixed run count) whenever the user asks in conversation to pause or stop, or when waiting for their answer before running another experiment.';

    if (sections) {
      sections.autoresearch = extra;
      return;
    }

    return {
      systemPrompt: event.systemPrompt + "\n\n" + extra,
    };
  });

  // -----------------------------------------------------------------------
  // experiment_set tool — setup, live settings, and lifecycle control
  // -----------------------------------------------------------------------

  registerGatedTool({
    name: "experiment_set",
    executionMode: "sequential",
    label: "Configure Experiment",
    description:
      'Configure the experiment session, update live settings (`max_iterations`, `ignore_runs`, `strategy`, `objectives`), or change loop lifecycle (`mode`: "on" | "paused" | "off"). Call before the first `experiment` to set the name and single metric or 2+ co-equal Pareto `objectives`. Persists config into Pi\'s session tree, excludes `.auto/` via `.git/info/exclude`, and writes a gitignored `.auto/log.jsonl` mirror.',
    promptSnippet:
      "Configure experiment session (metrics/objectives, max_iterations, ignore_runs) or change loop mode (on/paused/off).",
    promptGuidelines: [
      "Call experiment_set before the first experiment to set the session name and metric or Pareto objectives; do not re-pass name, metric_name, or objectives unless changing the target (which starts a new baseline segment).",
      "Use `objectives` (2+ metrics with optional `min_delta_percent`) when optimizing co-equal tradeoffs (e.g. throughput + latency) to maintain a Pareto frontier.",
      'Call experiment_set with `mode: "paused"` (or `mode: "off"`) whenever the user asks in conversation to pause or stop, or when waiting for their reply before another run; pass `mode: "on"` when they ask to resume (then run the next experiment), and `max_iterations` for a fixed total run count in the current segment.',
    ],
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    parameters: InitParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const state = runtime.state;

      // Validate working directory exists
      const workDirError = validateWorkDir(ctx.cwd);
      if (workDirError) {
        return {
          content: [{ type: "text", text: `❌ ${workDirError}` }],
          details: {},
        };
      }

      const workDir = resolveWorkDir(ctx.cwd);
      ensureAutoGitExcluded(workDir, AUTO_DIR);
      const changes: string[] = [];

      // 1. Apply ignore_runs / unignore_runs (audit-preserving log hygiene)
      const jsonlPath = autoresearchJsonlPath(workDir);
      const appendLogEntry = (customType: string, payload: Record<string, unknown>) => {
        pi.appendEntry(customType, payload);
        try {
          ensureParentDir(jsonlPath);
          fs.appendFileSync(jsonlPath, JSON.stringify(payload) + "\n");
        } catch {
          // best-effort mirror
        }
      };

      if (Array.isArray(params.ignore_runs) && params.ignore_runs.length > 0) {
        for (const item of params.ignore_runs) {
          const target = state.results[item.run - 1];
          if (target) {
            target.ignored = true;
            target.ignoreReason = item.reason;
          }
          appendLogEntry(IGNORE_ENTRY_TYPE, { type: "ignore", run: item.run, reason: item.reason });
          changes.push(`ignored #${item.run} (${item.reason})`);
        }
      }
      if (Array.isArray(params.unignore_runs) && params.unignore_runs.length > 0) {
        for (const runNum of params.unignore_runs) {
          const target = state.results[runNum - 1];
          if (target) {
            target.ignored = false;
            target.ignoreReason = undefined;
          }
          appendLogEntry(IGNORE_ENTRY_TYPE, { type: "unignore", run: runNum });
          changes.push(`unignored #${runNum}`);
        }
      }

      // 2. Patch live config fields (.auto/config.json)
      const cfgPatch: Partial<AutoresearchConfig> = {};
      if (params.strategy === "pareto" || params.strategy === "geomean") {
        state.selectionStrategy = params.strategy;
        cfgPatch.selectionStrategy = params.strategy;
        changes.push(`strategy=${params.strategy}`);
      }
      if (params.max_regression_percent !== undefined) {
        state.maxRegressionPercent = params.max_regression_percent;
        cfgPatch.maxRegressionPercent = params.max_regression_percent;
        changes.push(`max_regression_percent=${params.max_regression_percent ?? "off"}`);
      }
      if (params.max_iterations !== undefined) {
        state.maxExperiments = params.max_iterations;
        cfgPatch.maxIterations = params.max_iterations === null ? undefined : params.max_iterations;
        changes.push(`max_iterations=${params.max_iterations ?? "unlimited"}`);
      }
      if (typeof params.time_goal_seconds === "number" && params.time_goal_seconds > 0) {
        cfgPatch.experimentTimeGoalSeconds = params.time_goal_seconds;
        changes.push(`time_goal_seconds=${params.time_goal_seconds}`);
      }
      if (Object.keys(cfgPatch).length > 0) {
        try {
          writeConfigPatch(ctx.cwd, cfgPatch);
        } catch {
          // best-effort persist
        }
      }

      // 3. Configure/update session name, primary metric, or unified objectives[]
      const hasConfigUpdate =
        params.name !== undefined ||
        params.metric_name !== undefined ||
        params.objectives !== undefined ||
        params.reset_baseline === true;

      const isReinit =
        params.reset_baseline === true ||
        (state.results.length > 0 &&
          (params.metric_name !== undefined || params.objectives !== undefined) &&
          params.mode === undefined &&
          !params.ignore_runs?.length &&
          !params.unignore_runs?.length);

      if (hasConfigUpdate) {
        if (params.name !== undefined) state.name = params.name;
        if (Array.isArray(params.objectives) && params.objectives.length > 0) {
          const allDefs: ObjectiveDef[] = params.objectives.map((o) => ({
            name: o.name.trim(),
            unit: o.unit ?? "",
            direction: o.direction === "higher" ? "higher" : "lower",
            weight: typeof o.weight === "number" && Number.isFinite(o.weight) ? o.weight : 1,
            ...(typeof o.min_delta_percent === "number" && o.min_delta_percent > 0
              ? { minDeltaPercent: o.min_delta_percent }
              : {}),
          }));
          const active = allDefs.filter((o) => (o.weight ?? 1) > 0);
          state.objectives = active.length >= 2 ? active : [];
          const lead = active[0] ?? allDefs[0];
          state.metricName = lead.name;
          state.metricUnit = lead.unit ?? "";
          state.bestDirection = lead.direction;
          state.secondaryMetrics = allDefs
            .filter((o) => o.name !== lead.name)
            .map((o) => ({ name: o.name, unit: o.unit ?? "", direction: o.direction }));
        } else {
          if (params.metric_name !== undefined) {
            state.objectives = [];
            state.metricName = params.metric_name;
          }
          if (params.metric_unit !== undefined) state.metricUnit = params.metric_unit;
          if (params.direction === "lower" || params.direction === "higher") {
            state.bestDirection = params.direction;
          }
        }

        if (isReinit) {
          state.currentSegment++;
          state.bestMetric = null;
          state.confidence = null;
        }

        refreshConfigLimits(ctx.cwd, state);

        const configPayload = configEntryPayload(state, ctx.cwd, isReinit || state.results.length === 0);
        pi.appendEntry(CONFIG_ENTRY_TYPE, configPayload);
        try {
          ensureParentDir(jsonlPath);
          const config = JSON.stringify({ type: "config", ...configPayload });
          if (fs.existsSync(jsonlPath)) {
            fs.appendFileSync(jsonlPath, config + "\n");
          } else {
            fs.writeFileSync(jsonlPath, config + "\n");
          }
          broadcastDashboardUpdate(workDir);
        } catch (e) {
          return {
            content: [{
              type: "text",
              text: `⚠️ Failed to write .auto/log.jsonl: ${e instanceof Error ? e.message : String(e)}`,
            }],
            details: {},
          };
        }
      } else {
        if (Object.keys(cfgPatch).length > 0) recordSettings(ctx);
        // Recompute baseline & confidence after ignore/unignore or config-only patch
        state.bestMetric = findBaselineMetric(state.results, state.currentSegment);
        state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
        broadcastDashboardUpdate(workDir);
      }

      // 4. Lifecycle transition (self-pause, self-resume, stop, or default init -> on)
      if (params.mode === "paused") {
        await dispatch(ctx, { type: "pause_requested", busy: false });
        changes.push("mode=paused");
      } else if (params.mode === "off") {
        await dispatch(ctx, { type: "off_requested", busy: false, playbook: false });
        changes.push("mode=off");
      } else if (params.mode === "on" || hasConfigUpdate) {
        await dispatch(ctx, { type: "experiment_initialized", reinit: isReinit });
        if (params.mode === "on") changes.push("mode=on");
      }

      updateWidget(ctx);
      if (overlayTui) overlayTui.requestRender();

      const reinitNote = isReinit ? " (re-initialized — previous results archived, new baseline needed)" : "";
      const limitNote = state.maxExperiments !== null ? `\nMax iterations: ${state.maxExperiments} (from .auto/config.json)` : "";
      const workDirNote = workDir !== ctx.cwd ? `\nWorking directory: ${workDir}` : "";
      const changesNote = changes.length > 0 ? `\nUpdated: ${changes.join(", ")}` : "";
      const effectiveGeoMeanMinDelta =
        state.objectives.length >= 2 && state.selectionStrategy === "geomean"
          ? computeGeoMeanMinDeltaPercent(state.objectives)
          : 0;
      const effectiveMinDeltaNote = effectiveGeoMeanMinDelta > 0
        ? ` (effective geo-mean min_delta_percent: ${effectiveGeoMeanMinDelta.toFixed(2)}%)`
        : "";
      const objectivesSummary = state.objectives.length >= 2
        ? `\nMulti-objective (${state.selectionStrategy === "geomean" ? "weighted geo-mean Pareto knee" : "full Pareto frontier"}): ${state.objectives.map((o) => `${o.name} (${o.unit || "unitless"}, ${o.direction}${(o.weight ?? 1) !== 1 ? `, ${o.weight}×` : ""}${o.minDeltaPercent ? `, min Δ ${o.minDeltaPercent}%` : ""})`).join(", ")}${effectiveMinDeltaNote} — edit weights/strategy anytime via /autoresearch config`
        : `\nMetric: ${state.metricName} (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)`;
      const lifecycleHeadings: Record<"on" | "paused" | "off", string> = {
        paused: "⏸️ Autoresearch paused",
        off: "⏹️ Autoresearch stopped",
        on: "▶️ Autoresearch resumed",
      };
      const heading = !hasConfigUpdate && params.mode
        ? `${lifecycleHeadings[params.mode]}: "${state.name ?? "Autoresearch"}"`
        : `✅ Experiment configured: "${state.name ?? "Autoresearch"}"${reinitNote}`;
      return {
        content: [{
          type: "text",
          text: `${heading}${objectivesSummary}${changesNote}${limitNote}${workDirNote}`,
        }],
        details: { state: cloneExperimentState(state) },
      };
    },

    renderCall(args, theme, context) {
      let text = theme.fg("toolTitle", theme.bold("experiment_set "));
      const summary = args.name
        ?? (args.mode ? `mode=${args.mode}` : undefined)
        ?? (args.max_iterations !== undefined ? `max_iterations=${args.max_iterations ?? "unlimited"}` : undefined)
        ?? (args.ignore_runs?.length ? `ignore ${args.ignore_runs.map((r: { run: number }) => `#${r.run}`).join(", ")}` : undefined)
        ?? (args.unignore_runs?.length ? `unignore ${args.unignore_runs.map((n: number) => `#${n}`).join(", ")}` : undefined)
        ?? "";
      text += theme.fg("accent", summary);
      const comp = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      comp.setText(text);
      return comp;
    },

    renderResult(result, _options, _theme, context) {
      const t = result.content[0];
      const comp = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      comp.setText(t?.type === "text" ? t.text : "");
      return comp;
    },
  });

  // -----------------------------------------------------------------------
  // experiment tool (unified: run, check, decide, commit/revert, log)
  // -----------------------------------------------------------------------

  const appendPrevLearningToLog = (workDir: string, runNumber: number, learning: string): void => {
    try {
      const jsonlPath = autoresearchJsonlPath(workDir);
      if (!fs.existsSync(jsonlPath)) return;
      const raw = fs.readFileSync(jsonlPath, "utf-8");
      const lines = raw.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        const parsed = parseJsonlEntry(line);
        if (parsed && parsed.run === runNumber) {
          const existingAsi = (parsed.asi && typeof parsed.asi === "object" && !Array.isArray(parsed.asi))
            ? (parsed.asi as Record<string, unknown>)
            : {};
          parsed.asi = { ...existingAsi, learning };
          lines[i] = JSON.stringify(parsed);
          fs.writeFileSync(jsonlPath, lines.join("\n"));
          broadcastDashboardUpdate(workDir);
          return;
        }
      }
    } catch {
      // Best-effort annotation update
    }
  };

  registerGatedTool({
    name: "experiment",
    executionMode: "sequential",
    label: "Run Experiment",
    description:
      `Run an experiment, execute .auto/checks.sh when present, tee full output from byte 0 to an overwriting temp log, parse METRIC/TIMING lines, decide keep/discard/crash/checks_failed (using Pareto dominance when 2+ objectives are configured), record the run into Pi's session tree (+ gitignored .auto/log.jsonl mirror), and auto-commit clean code on keep (updating autoresearch/frontier/run-<N> branches in Pareto mode) ; on non-keep it saves the attempt under a git ref and reverts to the last kept code ('git cherry-pick -n <sha>' from the result brings an attempt back). Output is truncated to last ${EXPERIMENT_MAX_LINES} lines or ${EXPERIMENT_MAX_BYTES / 1024}KB inline. Passing commands missing required METRIC lines report a format error without logging or modifying git.`,
    promptSnippet:
      "Run an experiment (description, optional hypothesis/command/prev_learning); logs to Pi session tree and commits clean code on keep",
    promptGuidelines: [
      "Use experiment for every experiment attempt instead of bash. It handles timing, checks, keep/discard/crash decisions, Pi session logging, and clean code commits automatically.",
      "Benchmark scripts must emit 'METRIC <name>=<number>' for the primary metric (or every configured Pareto objective) plus any optional secondary metrics.",
    ],
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    parameters: RunParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      const state = runtime.state;
      // Pick up any mid-run /autoresearch config edits (strategy, weights, directions, floors) immediately.
      refreshConfigLimits(ctx.cwd, state);

      // Validate working directory exists
      const workDirError = validateWorkDir(ctx.cwd);
      if (workDirError) {
        return {
          content: [{ type: "text", text: `❌ ${workDirError}` }],
          details: {},
        };
      }
      const workDir = resolveWorkDir(ctx.cwd);

      refreshConfigLimits(ctx.cwd, state);

      // Block if max experiments limit already reached
      if (state.maxExperiments !== null) {
        const segCount = currentResults(state.results, state.currentSegment).length;
        if (segCount >= state.maxExperiments) {
          return {
            content: [{ type: "text", text: `🛑 Maximum experiments reached (${state.maxExperiments}). The experiment loop is done. To continue, call experiment_set to start a new segment.` }],
            details: {},
          };
        }
      }

      const timeout = (params.timeout_seconds ?? 600) * 1000;

      // Resolve command: default to ./.auto/measure.sh (or ./autoresearch.sh) when present
      const autoresearchShPath = autoresearchScriptPath(workDir);
      const hasMeasureScript = fs.existsSync(autoresearchShPath);
      const benchmarkScriptRel = path.relative(workDir, autoresearchShPath) || path.basename(autoresearchShPath);
      const command = (typeof params.command === "string" && params.command.trim())
        ? params.command.trim()
        : hasMeasureScript
          ? `./${benchmarkScriptRel}`
          : "";

      if (!command) {
        return {
          content: [{ type: "text", text: `❌ No command provided and no ${benchmarkScriptRel} found. Pass command or create .auto/measure.sh.` }],
          details: {},
        };
      }

      const description = (typeof params.description === "string" && params.description.trim())
        ? params.description.trim()
        : command;

      // Guard: if the benchmark script exists, only allow running it
      if (hasMeasureScript && !isAutoresearchShCommand(command)) {
        return {
          content: [{
            type: "text",
            text: `❌ ${benchmarkScriptRel} exists — you must run it instead of a custom command.\n\nFound: ${autoresearchShPath}\nYour command: ${command}\n\nOmit command (defaults to ./${benchmarkScriptRel}) or pass command: "./${benchmarkScriptRel}".`,
          }],
          details: {
            command,
            exitCode: null,
            durationSeconds: 0,
            passed: false,
            crashed: true,
            timedOut: false,
            tailOutput: "",
            checksPass: null,
            checksTimedOut: false,
            checksOutput: "",
            checksDuration: 0,
            parsedMetrics: null,
            parsedPrimary: null,
            metricName: state.metricName,
            metricUnit: state.metricUnit,
            logged: false,
          } as RunDetails,
        };
      }

      // Attach optional prev_learning to the immediately preceding run before starting this one.
      const hadPriorRun = state.results.length > 0;
      const prevLearning = typeof params.prev_learning === "string" ? params.prev_learning.trim() : "";
      if (prevLearning && hadPriorRun) {
        const prevRun = state.results[state.results.length - 1]!;
        prevRun.asi = { ...(prevRun.asi ?? {}), learning: prevLearning };
        appendPrevLearningToLog(workDir, state.results.length, prevLearning);
      }

      runtime.benchmark = { startedAt: Date.now(), command };
      updateWidget(ctx);
      if (overlayTui) overlayTui.requestRender();

      const t0 = Date.now();
      const collector = new TimingCollector(t0);
      let runTiming: ExperimentTiming;
      let runEndedAt = t0;
      const automaticStart = `TIMING start experiment ${t0}`;
      onUpdate?.({ content: [{ type: "text", text: automaticStart }], details: {} });

      // Tee full run output directly from byte 0 into an overwriting per-worktree temp log
      const workDirTag = createHash("sha256").update(workDir).digest("hex").slice(0, 8);
      const fullOutputPath = path.join(tmpdir(), `pi-autoresearch-${workDirTag}-last-run.log`);

      // Spawn the process directly (like the bash tool) for streaming output
      const { exitCode, killed: timedOut, output, actualTotalBytes } = await new Promise<{
        exitCode: number | null;
        killed: boolean;
        output: string;
        actualTotalBytes: number;
      }>((resolve, reject) => {
        let processTimedOut = false;

        const child = spawn("bash", ["-c", command], {
          cwd: workDir,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

        // Rolling buffer for tail truncation (keep 2x what we need)
        const chunks: Buffer[] = [];
        let chunksBytes = 0;
        const maxChunksBytes = DEFAULT_MAX_BYTES * 2;

        // Always stream untruncated output to the deterministic overwriting temp file
        const tempFilePath = fullOutputPath;
        let tempFileStream: ReturnType<typeof createWriteStream> | undefined;
        try {
          tempFileStream = createWriteStream(tempFilePath);
          tempFileStream.on("error", () => { tempFileStream = undefined; });
        } catch {
          tempFileStream = undefined;
        }
        let totalBytes = 0;

        // Cache for Buffer.concat — only rebuild when chunks change
        let chunksGeneration = 0;
        let cachedGeneration = -1;
        let cachedText = "";

        function getBufferText(): string {
          if (cachedGeneration === chunksGeneration) return cachedText;
          cachedText = Buffer.concat(chunks).toString("utf-8");
          cachedGeneration = chunksGeneration;
          return cachedText;
        }

        // Timer interval — update every second with elapsed time + tail output
        const timerInterval = setInterval(() => {
          if (!onUpdate) return;
          const elapsed = formatElapsed(Date.now() - t0);
          const trunc = truncateTail(getBufferText(), {
            maxLines: DEFAULT_MAX_LINES,
            maxBytes: DEFAULT_MAX_BYTES,
          });
          onUpdate({
            content: [{ type: "text", text: trunc.content || "" }],
            details: {
              phase: "running",
              elapsed,
              truncation: trunc.truncated ? trunc : undefined,
              fullOutputPath: tempFilePath,
            },
          });
        }, 1000);

        const handleData = (data: Buffer) => {
          totalBytes += data.length;

          if (tempFileStream) {
            tempFileStream.write(data);
          }

          // Keep rolling buffer of recent data
          chunks.push(data);
          chunksBytes += data.length;

          // Evict old chunks, then trim the first surviving chunk to a line
          // boundary. This avoids splitting multi-byte UTF-8 characters that
          // straddle chunk boundaries (which would produce U+FFFD on decode).
          while (chunksBytes > maxChunksBytes && chunks.length > 1) {
            const removed = chunks.shift()!;
            chunksBytes -= removed.length;
          }
          // Trim first surviving chunk to a newline boundary
          if (chunks.length > 0 && chunksBytes > maxChunksBytes) {
            const buf = chunks[0];
            const nlIdx = buf.indexOf(0x0a); // '\n'
            if (nlIdx !== -1 && nlIdx < buf.length - 1) {
              chunks[0] = buf.subarray(nlIdx + 1);
              chunksBytes -= nlIdx + 1;
            }
          }

          chunksGeneration++;
        };

        if (child.stdout) child.stdout.on("data", (data: Buffer) => { collector.feed(data, "stdout"); handleData(data); });
        if (child.stderr) child.stderr.on("data", (data: Buffer) => { collector.feed(data, "stderr"); handleData(data); });

        // Timeout
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        if (timeout > 0) {
          timeoutHandle = setTimeout(() => {
            processTimedOut = true;
            if (child.pid) killTree(child.pid);
          }, timeout);
        }

        // Abort signal — kill immediately if pid exists, otherwise queue for spawn.
        // Using child.kill() as fallback ensures the signal is never silently swallowed.
        const onAbort = () => {
          if (child.pid) killTree(child.pid);
          else {
            // pid not yet assigned — try child.kill() which works without pid,
            // and also queue killTree for spawn in case child.kill() isn't enough
            // to clean up the full process tree.
            child.kill();
            child.once("spawn", () => { if (child.pid) killTree(child.pid); });
          }
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        child.on("error", (err) => {
          clearInterval(timerInterval);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (signal) signal.removeEventListener("abort", onAbort);
          if (tempFileStream) tempFileStream.end();
          reject(err);
        });

        child.on("close", (code) => {
          clearInterval(timerInterval);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (signal) signal.removeEventListener("abort", onAbort);
          if (tempFileStream) tempFileStream.end();

          if (signal?.aborted) {
            reject(interruptedError());
            return;
          }

          const fullBuffer = Buffer.concat(chunks);
          resolve({
            exitCode: code,
            killed: processTimedOut,
            output: fullBuffer.toString("utf-8"),
            actualTotalBytes: totalBytes,
          });
        });
      }).finally(() => {
        runEndedAt = Date.now();
        const spans = collector.finish(runEndedAt);
        spans.push({ name: "experiment", startedAt: t0, endedAt: runEndedAt, source: "automatic" });
        runTiming = { ...summarizeTiming(spans), warnings: [...collector.warnings] };
        onUpdate?.({ content: [{ type: "text", text: `${automaticStart}\nTIMING end experiment ${runEndedAt}` }], details: { timing: runTiming } });
        runtime.benchmark = null;
        updateWidget(ctx);
        if (overlayTui) overlayTui.requestRender();
      });

      const durationSeconds = (runEndedAt - t0) / 1000;
      const benchmarkPassed = exitCode === 0 && !timedOut;

      // Run backpressure checks if benchmark passed and checks file exists
      let checksPass: boolean | null = null;
      let checksTimedOut = false;
      let checksOutput = "";
      let checksDuration = 0;

      const checksPath = autoresearchChecksPath(workDir);
      if (benchmarkPassed && fs.existsSync(checksPath)) {
        const checksTimeout = (params.checks_timeout_seconds ?? 300) * 1000;
        const ct0 = Date.now();
        try {
          const checksResult = await pi.exec("bash", [checksPath], {
            signal,
            timeout: checksTimeout,
            cwd: workDir,
          });
          checksDuration = (Date.now() - ct0) / 1000;
          checksTimedOut = !!checksResult.killed;
          checksPass = checksResult.code === 0 && !checksResult.killed;
          checksOutput = (checksResult.stdout + "\n" + checksResult.stderr).trim();
        } catch (e) {
          checksDuration = (Date.now() - ct0) / 1000;
          checksPass = false;
          checksOutput = e instanceof Error ? e.message : String(e);
        }
        runTiming!.spans.push({ name: "checks", startedAt: ct0, endedAt: Date.now(), source: "automatic" });
      }
      if (signal?.aborted) throw interruptedError();
      runTiming = { ...summarizeTiming(runTiming!.spans), warnings: [...collector.warnings] };

      const passed = benchmarkPassed && (checksPass === null || checksPass);

      // Tee checks output (when run) to a deterministic overwriting temp file
      let checksLogPath: string | undefined;
      if (checksPass !== null) {
        checksLogPath = path.join(tmpdir(), `pi-autoresearch-${workDirTag}-last-checks.log`);
        try {
          fs.writeFileSync(checksLogPath, checksOutput);
        } catch {
          // best-effort temp log
        }
      }

      // Wider truncation for TUI display (details.tailOutput)
      const displayTruncation = truncateTail(output, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      // Tight truncation for LLM context (10 lines / 4KB)
      const llmTruncation = truncateTail(output, {
        maxLines: EXPERIMENT_MAX_LINES,
        maxBytes: EXPERIMENT_MAX_BYTES,
      });

      // Parse structured METRIC lines from output
      const parsedMetricMap = parseMetricLines(output);
      const parsedMetrics = parsedMetricMap.size > 0
        ? Object.fromEntries(parsedMetricMap)
        : null;
      const parsedPrimary = parsedMetricMap.get(state.metricName) ?? null;
      const parsedSecondary: Record<string, number> = {};
      if (parsedMetrics) {
        for (const [k, v] of Object.entries(parsedMetrics)) {
          if (k !== state.metricName) parsedSecondary[k] = v;
        }
      }

      // Incompatible output gate: if the benchmark exited 0 (and checks did not fail)
      // without emitting valid required METRIC lines (or emitting <= 0 for a higher-is-better
      // multi-objective metric like a broken `prefill_tps=0`), report a format error without logging.
      const isMultiObjMode = state.objectives.length >= 2;
      const isParetoMode = isMultiObjMode && state.selectionStrategy === "pareto";
      const missingObjectives = isMultiObjMode
        ? state.objectives.filter((o) => !parsedMetricMap.has(o.name)).map((o) => o.name)
        : (parsedPrimary === null ? [state.metricName] : []);
      const invalidHigherObjectives = isMultiObjMode && missingObjectives.length === 0
        ? state.objectives
            .filter((o) => o.direction === "higher" && (parsedMetricMap.get(o.name) ?? 0) <= 0)
            .map((o) => `${o.name}=${parsedMetricMap.get(o.name)}`)
        : [];
      if (benchmarkPassed && checksPass !== false && (missingObjectives.length > 0 || invalidHigherObjectives.length > 0)) {
        const foundKeys = parsedMetrics ? Object.keys(parsedMetrics) : [];
        let errText = missingObjectives.length > 0
          ? `❌ Incompatible benchmark output — command exited 0 in ${formatDuration(durationSeconds)} but did not emit required METRIC line(s): ${missingObjectives.map((k) => `"METRIC ${k}=<number>"`).join(", ")}.\n`
          : `❌ Invalid benchmark output — higher-is-better objective(s) must be > 0 (got ${invalidHigherObjectives.join(", ")}); fix .auto/measure.sh so a broken zero never anchors the baseline/frontier.\n`;
        if (foundKeys.length > 0) {
          errText += `Found METRIC keys: ${foundKeys.join(", ")}.\n`;
        }
        errText += `Not logged yet; working tree was NOT committed or reverted. Fix the benchmark output format and re-run experiment.\n`;
        errText += `${automaticStart}\nTIMING end experiment ${runEndedAt}\n`;
        errText += `⏱ ${timingSummary(runTiming)}\n`;
        errText += `\n${llmTruncation.content}`;
        if (llmTruncation.truncated && fullOutputPath) {
          errText += `\n\n[Truncated. Full output: ${fullOutputPath}]`;
        }
        return {
          content: [{ type: "text", text: errText }],
          details: {
            command,
            exitCode,
            durationSeconds,
            passed: false,
            crashed: false,
            timedOut,
            tailOutput: displayTruncation.content,
            checksPass,
            checksTimedOut,
            checksOutput: checksOutput.split("\n").slice(-80).join("\n"),
            checksDuration,
            parsedMetrics,
            parsedPrimary,
            metricName: state.metricName,
            metricUnit: state.metricUnit,
            timing: runTiming,
            logged: false,
            incompatibleOutput: true,
            truncation: llmTruncation.truncated ? llmTruncation : undefined,
            fullOutputPath,
          },
        };
      }

      // Determine status & metric automatically:
      // - Crash / timeout -> crash (metric 0)
      // - Checks failed / timeout -> checks_failed (parsed primary or 0)
      // - Multi-objective "geomean" (default): keep iff weighted geometric-mean Pareto knee improves (and respects regression floor)
      // - Multi-objective "pareto": keep iff candidate is non-dominated on the Pareto frontier
      // - Single-objective: keep if first baseline, better than best, or tie with keep_on_tie
      const prevBest = findBestMetric(state.results, state.currentSegment, state.bestDirection);
      let status: ExperimentResult["status"];
      let metric: number;
      let paretoDominatedRuns: number[] = [];
      let paretoDominatedBy: number[] = [];
      let geoMeanSummaryNote = "";
      let discardReason = "";
      if (!benchmarkPassed) {
        status = "crash";
        metric = 0;
      } else if (checksPass === false) {
        status = "checks_failed";
        metric = parsedPrimary ?? 0;
      } else if (isMultiObjMode && state.selectionStrategy === "geomean") {
        metric = parsedPrimary!;
        const existingKept = buildParetoCandidates(state.results, state.currentSegment, state.metricName);
        const candidateValues: Record<string, number> = { [state.metricName]: metric, ...parsedSecondary };
        const verdict = classifyGeoMeanCandidate(
          candidateValues,
          existingKept,
          state.objectives,
          state.maxRegressionPercent,
          params.keep_on_tie === true,
        );
        status = verdict.status;
        if (verdict.score) {
          const perObj = state.objectives
            .map((o) => {
              const p = verdict.score!.perObjectiveRawPct[o.name];
              return `${o.name} ${p >= 0 ? "+" : ""}${p.toFixed(1)}%`;
            })
            .join(", ");
          geoMeanSummaryNote = `Knee (geomean): ${verdict.score.deltaPct >= 0 ? "+" : ""}${verdict.score.deltaPct.toFixed(1)}% vs baseline (${perObj})`;
        }
        if (verdict.status === "discard") {
          discardReason = verdict.reason;
        }
      } else if (isParetoMode) {
        metric = parsedPrimary!;
        const prevFrontier = computeParetoFrontier(
          buildParetoCandidates(state.results, state.currentSegment, state.metricName),
          state.objectives,
        ).frontier;
        const candidateValues: Record<string, number> = { [state.metricName]: metric, ...parsedSecondary };
        const verdict = classifyCandidate(candidateValues, prevFrontier, state.objectives, params.keep_on_tie === true);
        if (verdict.status === "keep") {
          status = "keep";
          paretoDominatedRuns = verdict.dominatedRuns;
        } else {
          status = "discard";
          paretoDominatedBy = verdict.dominatedBy;
          discardReason = verdict.reason;
        }
      } else {
        metric = parsedPrimary!;
        const improved = prevBest === null || isBetter(metric, prevBest, state.bestDirection);
        const keepTie = params.keep_on_tie === true && prevBest !== null && metric === prevBest;
        status = (improved || keepTie) ? "keep" : "discard";
        if (status === "discard" && prevBest !== null) {
          if (metric === prevBest) {
            discardReason = `tied best ${state.metricName} (${formatNum(prevBest, state.metricUnit)}; pass keep_on_tie: true to keep)`;
          } else {
            const pctNote = prevBest !== 0
              ? ` (${metric > prevBest ? "+" : ""}${(((metric - prevBest) / Math.abs(prevBest)) * 100).toFixed(1)}%)`
              : "";
            discardReason = `${state.metricName} ${formatNum(metric, state.metricUnit)} did not beat best ${formatNum(prevBest, state.metricUnit)}${pctNote}`;
          }
        }
      }

      // Build ASI from optional structured inputs + automatic failure context
      const rawAsi: Record<string, unknown> = (params.asi && typeof params.asi === "object" && !Array.isArray(params.asi))
        ? { ...(params.asi as Record<string, unknown>) }
        : {};
      if (typeof params.hypothesis === "string" && params.hypothesis.trim() && !rawAsi.hypothesis) {
        rawAsi.hypothesis = params.hypothesis.trim();
      }
      if (typeof params.revisits_run === "number" && Number.isInteger(params.revisits_run) && params.revisits_run > 0) {
        rawAsi.revisits_run = params.revisits_run;
      }
      if (status === "crash" && !rawAsi.rollback_reason) {
        rawAsi.rollback_reason = timedOut ? `benchmark timeout (${formatDuration(durationSeconds)})` : `benchmark failed (exit ${exitCode})`;
      } else if (status === "checks_failed" && !rawAsi.rollback_reason) {
        rawAsi.rollback_reason = checksTimedOut ? `checks timeout (${formatDuration(checksDuration)})` : "checks.sh failed";
      } else if (status === "discard" && discardReason && !rawAsi.discard_reason) {
        rawAsi.discard_reason = discardReason;
      }
      if (isParetoMode && status === "keep") {
        rawAsi.frontier_branch = frontierBranchName(state.results.length + 1);
        if (paretoDominatedRuns.length > 0) rawAsi.dominated_runs = paretoDominatedRuns;
      } else if (isParetoMode && status === "discard" && paretoDominatedBy.length > 0) {
        rawAsi.dominated_by = paretoDominatedBy;
      }
      const mergedASI = Object.keys(rawAsi).length > 0 ? (rawAsi as ASI) : undefined;

      // Full-loop timing from previous logged run (or activation) through this run
      const loopEndedAt = Date.now();
      const fullTiming: ExperimentTiming = {
        ...summarizeTiming(runTiming.spans, runtime.iterationStartedAt, loopEndedAt),
        warnings: runTiming.warnings,
      };
      runtime.iterationStartedAt = loopEndedAt;

      const secondaryMetrics: Record<string, number> = status === "crash" ? {} : parsedSecondary;

      // Resolve current HEAD commit (updated to new commit SHA on keep)
      let commitSha = "";
      try {
        const headResult = await pi.exec("git", ["rev-parse", "--short=7", "HEAD"], { cwd: workDir, timeout: 5000 });
        if (headResult.code === 0) commitSha = (headResult.stdout || "").trim().slice(0, 7);
      } catch {
        // Non-git workdir
      }

      const experiment: ExperimentResult = {
        commit: commitSha,
        metric,
        metrics: secondaryMetrics,
        status,
        description,
        timestamp: loopEndedAt,
        segment: state.currentSegment,
        confidence: null,
        asi: mergedASI,
        timing: fullTiming,
        metricName: state.metricName,
        metricUnit: state.metricUnit,
        direction: state.bestDirection,
      };

      state.results.push(experiment);

      // Register any new secondary metric names
      for (const name of Object.keys(secondaryMetrics)) {
        if (!state.secondaryMetrics.find((m) => m.name === name)) {
          let unit = "";
          if (name.endsWith("µs")) unit = "µs";
          else if (name.endsWith("_ms")) unit = "ms";
          else if (name.endsWith("_s") || name.endsWith("_sec")) unit = "s";
          else if (name.endsWith("_kb")) unit = "kb";
          else if (name.endsWith("_mb")) unit = "mb";
          state.secondaryMetrics.push({ name, unit });
        }
      }

      // Baseline = first successful kept run in current segment
      state.bestMetric = findBaselineMetric(state.results, state.currentSegment);

      // Marginal confidence score (latest kept gain / local noise floor)
      state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
      experiment.confidence = state.confidence;

      const segmentCount = currentResults(state.results, state.currentSegment).length;

      // Git: commit code on keep (excluding .auto/); save, then revert, code on non-keep.
      const gitExcludes = SESSION_FILE_EXCLUDES;
      let gitSummary = "";

      if (status === "keep") {
        try {
          const resultData: Record<string, unknown> = {
            status,
            [state.metricName || "metric"]: metric,
            ...secondaryMetrics,
          };
          const commitMsg = `${description}\n\nResult: ${JSON.stringify(resultData)}`;
          const execOpts = { cwd: workDir, timeout: 10000 };
          const addResult = await pi.exec("git", ["add", "-A", "--", ".", ...gitExcludes], execOpts);
          if (addResult.code !== 0) {
            const addErr = (addResult.stdout + addResult.stderr).trim();
            throw new Error(`git add failed (exit ${addResult.code}): ${addErr.slice(0, 200)}`);
          }
          const diffResult = await pi.exec("git", ["diff", "--cached", "--quiet"], execOpts);
          if (diffResult.code === 0) {
            gitSummary += `\n📝 Git: nothing to commit (code tree clean)`;
          } else {
            const gitResult = await pi.exec("git", ["commit", "-m", commitMsg], execOpts);
            const gitOutput = (gitResult.stdout + gitResult.stderr).trim();
            if (gitResult.code === 0) {
              const firstLine = gitOutput.split("\n")[0] || "";
              gitSummary += `\n📝 Git: committed — ${firstLine}`;
              try {
                const shaResult = await pi.exec("git", ["rev-parse", "--short=7", "HEAD"], { cwd: workDir, timeout: 5000 });
                const newSha = (shaResult.stdout || "").trim();
                if (newSha && newSha.length >= 7) experiment.commit = newSha;
              } catch {
                // keep prior sha
              }
            } else {
              gitSummary += `\n⚠️ Git commit failed (exit ${gitResult.code}): ${gitOutput.slice(0, 200)}`;
            }
          }

          // In Pareto mode, maintain convention-named frontier branches:
          // create/update `autoresearch/frontier/run-<N>` at HEAD and prune strictly dominated branches.
          if (isParetoMode) {
            const branch = frontierBranchName(state.results.length);
            const brRes = await pi.exec("git", ["branch", "-f", branch, "HEAD"], execOpts);
            if (brRes.code === 0) {
              gitSummary += `\n🌿 Frontier branch: ${branch}`;
            }
            for (const domRun of paretoDominatedRuns) {
              const oldBranch = frontierBranchName(domRun);
              await pi.exec("git", ["branch", "-D", oldBranch], execOpts).catch(() => {});
            }
            if (paretoDominatedRuns.length > 0) {
              gitSummary += ` (pruned dominated: ${paretoDominatedRuns.map((n) => `#${n}`).join(", ")})`;
            }
          }
        } catch (e) {
          gitSummary += `\n⚠️ Git commit error: ${e instanceof Error ? e.message : String(e)}`;
        }
      }

      // Persist run entry to Pi's native session tree (primary source of truth)
      // and mirror to gitignored .auto/log.jsonl (never committed to code branches!).
      ensureAutoGitExcluded(workDir, AUTO_DIR);
      const jsonlEntry: Record<string, unknown> = {
        run: state.results.length,
        ...experiment,
      };
      if (!mergedASI) delete jsonlEntry.asi;
      pi.appendEntry(RUN_ENTRY_TYPE, jsonlEntry);
      const jsonlLine = JSON.stringify(jsonlEntry);

      try {
        const jsonlPath = autoresearchJsonlPath(workDir);
        ensureParentDir(jsonlPath);
        fs.appendFileSync(jsonlPath, jsonlLine + "\n");
        broadcastDashboardUpdate(workDir);
      } catch (e) {
        gitSummary += `\n⚠️ Failed to write .auto/log.jsonl mirror: ${e instanceof Error ? e.message : String(e)}`;
      }

      const segRuns = currentResults(state.results, state.currentSegment);

      // Every non-keep ends on the last kept code, so the next run measures only its own change.
      if (status !== "keep") {
        gitSummary += await restoreLastKeptCode(pi.exec.bind(pi), workDir, state.results.length, status);
      }

      // Build concise, informative LLM response
      const statusBadge =
        status === "keep" ? "✅ KEEP"
          : status === "discard" ? "– DISCARD"
            : status === "checks_failed" ? "⚠️ CHECKS FAILED"
              : "💥 CRASH";
      let text = `${statusBadge} #${state.results.length}: ${description}\n`;

      if (timedOut) {
        text += `⏰ TIMEOUT after ${formatDuration(durationSeconds)}\n`;
      } else if (!benchmarkPassed) {
        text += `💥 Benchmark failed (exit code ${exitCode}) in ${formatDuration(durationSeconds)}\n`;
      } else if (checksTimedOut) {
        text += `⏰ Checks timeout (.auto/checks.sh) after ${formatDuration(checksDuration)}\n`;
      } else if (checksPass === false) {
        text += `💥 Checks failed (.auto/checks.sh) in ${formatDuration(checksDuration)}\n`;
      } else if (status === "discard" && discardReason) {
        text += `Discard reason: ${discardReason}\n`;
      }

      if (state.bestMetric !== null) {
        text += `Baseline ${state.metricName}: ${formatNum(state.bestMetric, state.metricUnit)}`;
        if (segmentCount > 1 && metric > 0 && (status === "keep" || status === "discard")) {
          const deltas: string[] = [];
          if (prevBest !== null && prevBest !== 0 && metric !== prevBest) {
            const db = metric - prevBest;
            const pb = ((db / Math.abs(prevBest)) * 100).toFixed(1);
            deltas.push(`${db > 0 ? "+" : ""}${pb}% vs best`);
          }
          if (state.bestMetric !== 0 && metric !== state.bestMetric) {
            const d0 = metric - state.bestMetric;
            const p0 = ((d0 / Math.abs(state.bestMetric)) * 100).toFixed(1);
            deltas.push(`${d0 > 0 ? "+" : ""}${p0}% vs baseline`);
          }
          text += ` | this: ${formatNum(metric, state.metricUnit)}${deltas.length ? ` (${deltas.join(", ")})` : ""}`;
        } else if (status === "keep" && metric > 0) {
          text += ` (new baseline)`;
        }
        text += "\n";
      }

      const original = firstComparableBaseline(state.results, state.metricName, state.metricUnit, state.bestDirection);
      if (original && original.segment !== state.currentSegment && original.metric !== 0 && status === "keep") {
        const pct = ((metric - original.metric) / Math.abs(original.metric)) * 100;
        text += `Overall: ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline\n`;
      }

      text += `${automaticStart}\nTIMING end experiment ${runEndedAt}\n`;
      text += `⏱ ${timingSummary(fullTiming)}\n`;
      if (collector.warnings.length) text += `Timing notes: ${collector.warnings.join("; ")}\n`;

      if (Object.keys(secondaryMetrics).length > 0) {
        const baselines = findBaselineSecondary(state.results, state.currentSegment, state.secondaryMetrics);
        const parts: string[] = [];
        for (const [name, value] of Object.entries(secondaryMetrics)) {
          const def = state.secondaryMetrics.find((m) => m.name === name);
          const unit = def?.unit ?? "";
          let part = `${name}: ${formatNum(value, unit)}`;
          const bv = baselines[name];
          if (bv !== undefined && state.results.length > 1 && bv !== 0) {
            const d = value - bv;
            const p = ((d / bv) * 100).toFixed(1);
            const s = d > 0 ? "+" : "";
            part += ` (${s}${p}%)`;
          }
          parts.push(part);
        }
        text += `Secondary: ${parts.join("  ")}\n`;
      }

      if (status === "keep" && state.confidence !== null) {
        const confStr = state.confidence.toFixed(1);
        if (state.confidence >= 2.0) {
          text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is likely real\n`;
        } else if (state.confidence >= 1.0) {
          text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is marginal\n`;
        } else {
          text += `⚠️ Marginal confidence: ${confStr}× noise floor — gain over previous best is within noise. Consider a verification rerun.\n`;
        }
      }

      text += `(${segmentCount} experiments${state.maxExperiments !== null ? ` / ${state.maxExperiments} max` : ""})${gitSummary}`;
      text += `\n📄 Full run log: ${fullOutputPath}`;
      if (checksLogPath) {
        text += `\n📄 Full checks log: ${checksLogPath}`;
      }

      // Situational, throttled coaching tips (all centralized in tips.ts)
      let consecutiveNonKeep = 0;
      for (let i = segRuns.length - 1; i >= 0; i--) {
        if (segRuns[i].status === "keep") break;
        consecutiveNonKeep++;
      }
      let consecutiveCrashes = 0;
      for (let i = segRuns.length - 1; i >= 0; i--) {
        if (segRuns[i].status !== "crash" && segRuns[i].status !== "checks_failed") break;
        consecutiveCrashes++;
      }
      const timeGoalSecs = readExperimentTimeGoalSeconds(ctx.cwd);
      const slowRunCount = segRuns.filter((r) => (r.timing?.runSeconds ?? 0) > timeGoalSecs).length +
        (durationSeconds > timeGoalSecs && (experiment.timing?.runSeconds ?? 0) <= timeGoalSecs ? 1 : 0);

      // Detect >=5% secondary metric regressions on keep using resolved directions
      const secondaryRegressions: SecondaryRegression[] = [];
      if (status === "keep" && Object.keys(secondaryMetrics).length > 0 && segRuns.length > 1) {
        const baselines = findBaselineSecondary(state.results, state.currentSegment, state.secondaryMetrics);
        for (const [name, value] of Object.entries(secondaryMetrics)) {
          const bv = baselines[name];
          if (bv === undefined || bv === 0 || value === bv) continue;
          const def = state.secondaryMetrics.find((m) => m.name === name) ?? { name, unit: "" };
          const dir = resolveSecondaryDirection(def, state.bestDirection);
          if (!isBetter(value, bv, dir)) {
            const pct = ((value - bv) / Math.abs(bv)) * 100;
            if (Math.abs(pct) >= 5.0) {
              secondaryRegressions.push({ name, deltaPct: pct });
            }
          }
        }
      }

      const hasCustomTimingSpans = fullTiming.spans.some((s) => s.source !== "automatic");
      const longestPole = fullTiming.longestPole
        ? `${fullTiming.longestPole.name} (${formatDuration(fullTiming.longestPole.durationMs / 1000)})`
        : undefined;
      const ideasPath = sessionFilePath(workDir, "ideas");
      let hasIdeas = false;
      try {
        hasIdeas = fs.existsSync(ideasPath) && fs.readFileSync(ideasPath, "utf-8").trim().length > 0;
      } catch {
        // ignore
      }
      const hasPriorDiscards = segRuns.slice(0, -1).some((r) => r.status === "discard");
      const limitReached = state.maxExperiments !== null && segmentCount >= state.maxExperiments;
      const missingParams: string[] = [];
      if (!rawAsi.hypothesis) missingParams.push("hypothesis");
      if (hadPriorRun && !prevLearning) missingParams.push("prev_learning");

      const updatedPareto = isParetoMode
        ? computeParetoFrontier(
            buildParetoCandidates(state.results, state.currentSegment, state.metricName),
            state.objectives,
          )
        : null;
      const crossover = updatedPareto ? findCrossoverPair(updatedPareto) : null;

      if (geoMeanSummaryNote) {
        text += `\n🎯 ${geoMeanSummaryNote}`;
      }
      if (updatedPareto && updatedPareto.frontier.length > 0) {
        const pts = updatedPareto.frontier
          .map((p) => `#${p.run} (${frontierBranchName(p.run)})`)
          .join(", ");
        text += `\n🧬 Pareto frontier (${updatedPareto.frontier.length}): ${pts}`;
      }

      const coachingTips = selectExperimentTips({
        status,
        segmentCount,
        durationSeconds,
        timeGoalSeconds: timeGoalSecs,
        slowRunCount,
        consecutiveNonKeep,
        consecutiveCrashes,
        hasCustomTimingSpans,
        hasIdeas,
        hasPriorDiscards,
        limitReached,
        longestPole,
        fullOutputPath,
        checksLogPath,
        secondaryRegressions,
        crossover,
        missingParams,
      });
      for (const tip of coachingTips) {
        text += `\n${tip}`;
      }

      const afterSteer = await fireHook({
        event: "after",
        cwd: workDir,
        run_entry: jsonlEntry,
        session: buildSessionSnapshot(state),
      });
      if (afterSteer) pi.sendUserMessage(afterSteer, { deliverAs: "steer" });

      if (limitReached) {
        text += `\n\n🛑 Maximum experiments reached (${state.maxExperiments}). STOP the experiment loop now.`;
      }
      await dispatch(ctx, { type: "experiment_logged", limitReached, playbook: hasAutoresearchRules(ctx) });

      text += `\n\n${llmTruncation.content}`;
      if (llmTruncation.truncated) {
        if (llmTruncation.truncatedBy === "lines") {
          text += `\n\n[Showing last ${llmTruncation.outputLines} of ${llmTruncation.totalLines} lines.]`;
        } else {
          text += `\n\n[Showing last ${llmTruncation.outputLines} lines (${formatSize(EXPERIMENT_MAX_BYTES)} limit).]`;
        }
      }
      if (checksPass === false) {
        text += `\n\n── Checks output (last 80 lines) ──\n${checksOutput.split("\n").slice(-80).join("\n")}`;
      }

      updateWidget(ctx);
      if (overlayTui) overlayTui.requestRender();

      const details: RunDetails = {
        command,
        exitCode,
        durationSeconds,
        passed,
        crashed: !passed,
        timedOut,
        tailOutput: displayTruncation.content,
        checksPass,
        checksTimedOut,
        checksOutput: checksOutput.split("\n").slice(-80).join("\n"),
        checksDuration,
        parsedMetrics,
        parsedPrimary,
        metricName: state.metricName,
        metricUnit: state.metricUnit,
        timing: fullTiming,
        ...(discardReason ? { discardReason } : {}),
        logged: true,
        experiment: { ...experiment, metrics: { ...experiment.metrics } },
        state: cloneExperimentState(state),
      };

      return {
        content: [{ type: "text", text }],
        details: { ...details, truncation: llmTruncation.truncated ? llmTruncation : undefined, fullOutputPath },
      };
    },

    renderCall(args, theme, context) {
      let text = theme.fg("toolTitle", theme.bold("experiment "));
      text += theme.fg("muted", args.description || args.command || "");
      if (args.command && args.description && args.command !== args.description) {
        text += theme.fg("dim", ` (${args.command})`);
      }
      if (args.timeout_seconds) {
        text += theme.fg("dim", ` [timeout: ${args.timeout_seconds}s]`);
      }
      const comp = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      comp.setText(text);
      return comp;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const PREVIEW_LINES = 5;
      const toText = (content: string) => {
        const comp = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        comp.setText(content);
        return comp;
      };

      if (isPartial) {
        const d = result.details as { phase?: string; elapsed?: string } | undefined;
        const elapsed = d?.elapsed ?? "";
        const outputText = result.content[0]?.type === "text" ? result.content[0].text : "";
        let text = theme.fg("warning", `⏳ Running${elapsed ? ` ${elapsed}` : ""}…`);
        if (outputText) {
          const lines = outputText.split("\n");
          const maxLines = expanded ? 20 : PREVIEW_LINES;
          const tail = lines.slice(-maxLines).join("\n");
          if (tail.trim()) text += "\n" + theme.fg("dim", tail);
        }
        return toText(text);
      }

      const d = result.details as (RunDetails & { truncation?: any; fullOutputPath?: string }) | undefined;
      if (!d) {
        const t = result.content[0];
        return toText(t?.type === "text" ? t.text : "");
      }

      const appendOutput = (text: string, output: string): string => {
        if (!output) return text;
        const lines = output.split("\n");
        if (expanded) {
          text += "\n" + theme.fg("dim", output.slice(-2000));
        } else {
          const tail = lines.slice(-PREVIEW_LINES).join("\n");
          if (tail.trim()) {
            const hidden = lines.length - PREVIEW_LINES;
            if (hidden > 0) {
              const expandHint = context?.keyHint ? ` (${context.keyHint("app.tools.expand", "to expand")})` : "";
              text += "\n" + theme.fg("muted", `… ${hidden} more lines`) + expandHint;
            }
            text += "\n" + theme.fg("dim", tail);
          }
        }
        return text;
      };

      if (d.incompatibleOutput) {
        let text = theme.fg("error", `❌ Incompatible output (missing METRIC ${d.metricName}=…) — not logged`);
        text = appendOutput(text, d.tailOutput);
        return toText(text);
      }

      const exp = d.experiment;
      const s = d.state;
      if (exp && s) {
        const color =
          exp.status === "keep"
            ? "success"
            : exp.status === "crash" || exp.status === "checks_failed"
              ? "error"
              : "warning";
        const icon =
          exp.status === "keep" ? "✓" : exp.status === "crash" ? "✗" : exp.status === "checks_failed" ? "⚠" : "–";

        let text = theme.fg(color, `${icon} `) + theme.fg("accent", `#${s.results.length}`);
        const metricParts: string[] = [`wall: ${formatDuration(d.durationSeconds)}`];
        if (exp.metric > 0) metricParts.push(`${s.metricName}: ${formatNum(exp.metric, s.metricUnit)}`);
        text += theme.fg("dim", " (") + theme.fg("warning", metricParts.join(theme.fg("dim", ", "))) + theme.fg("dim", ")");
        text += " " + theme.fg("muted", exp.description);

        if (s.bestMetric !== null) {
          const best = findBestMetric(s.results, s.currentSegment, s.bestDirection);
          if (best !== null) {
            text += theme.fg("dim", " │ ") + theme.fg("warning", `★ best: ${formatNum(best, s.metricUnit)}`);
          }
        }
        if (d.checksPass === true) {
          text += theme.fg("success", ` ✓ checks ${formatDuration(d.checksDuration)}`);
        } else if (d.checksTimedOut) {
          text += theme.fg("error", ` ⏰ checks timeout ${formatDuration(d.checksDuration)}`);
        } else if (d.checksPass === false) {
          text += theme.fg("error", ` 💥 checks failed ${formatDuration(d.checksDuration)}`);
        }

        if (d.timing) text += "\n" + theme.fg("muted", timingSummary(d.timing));
        const reason = d.discardReason
          ?? (typeof exp.asi?.discard_reason === "string" ? exp.asi.discard_reason : undefined);
        if (exp.status === "discard" && reason) {
          text += "\n" + theme.fg("warning", `Reason: ${reason}`);
        }
        const revisitsRun = exp.asi?.revisits_run;
        if (typeof revisitsRun === "number" && Number.isInteger(revisitsRun) && revisitsRun > 0) {
          text += "\n" + theme.fg("accent", `↻ Revisiting #${revisitsRun}`);
        }

        if (d.checksPass === false) {
          text = appendOutput(text, d.checksOutput);
        } else if (exp.status === "crash" || expanded) {
          text = appendOutput(text, d.tailOutput);
        }

        if (expanded && d.truncation?.truncated && d.fullOutputPath) {
          text += "\n" + theme.fg("warning", `[Truncated. Full output: ${d.fullOutputPath}]`);
        }
        return toText(text);
      }

      const fallback = result.content[0];
      return toText(fallback?.type === "text" ? fallback.text : "");
    },
  });

  // -----------------------------------------------------------------------
  // Fullscreen scrollable dashboard overlay
  // -----------------------------------------------------------------------

  function canOpenFullscreenDashboard(ctx: ExtensionContext): boolean {
    return ctx.mode === "tui";
  }

  async function openFullscreenDashboard(ctx: ExtensionContext): Promise<void> {
    if (!canOpenFullscreenDashboard(ctx)) {
      ctx.ui.notify("The fullscreen dashboard is only available in TUI mode", "info");
      return;
    }

    const runtime = getRuntime(ctx);
    const state = runtime.state;
    if (!isAutoresearchActive(runtime)) {
      ctx.ui.notify("Autoresearch mode is not active", "info");
      return;
    }
    if (state.results.length === 0) {
      ctx.ui.notify("No experiments yet", "info");
      return;
    }

    await ctx.ui.custom<void>(
      (tui, theme, kb, done) => {
      let scrollOffset = 0;
      let lastViewportRows = 8;
      let lastTotalRows = 0;
      overlayTui = tui;

      spinnerInterval = setInterval(() => {
        spinnerFrame = (spinnerFrame + 1) % SPINNER.length;
        if (runtime.benchmark) tui.requestRender();
      }, 80);

      const buildOverlayContent = (renderWidth: number): string[] => {
        const content = renderDashboardLines(state, renderWidth, theme, 0);
        const segRuns = currentResults(state.results, state.currentSegment);
        const runOffset = state.results.length - segRuns.length;
        const { frontierRuns, runLabels } = buildHistoryAnnotations(state);
        const spark = renderRecentSparkline(segRuns, state.metricUnit, theme, 32, runOffset, frontierRuns, runLabels);
        if (spark) {
          const insertAt = content.findIndex(
            (l) => l.includes("#") && l.includes("commit") && l.includes("status")
          );
          const histLine = truncateToWidth(`  ${theme.fg("muted", "History:")}  ${spark}`, renderWidth);
          if (insertAt >= 0) {
            content.splice(insertAt, 0, histLine, "");
          } else {
            content.push(histLine);
          }
        }
        if (runtime.benchmark) {
          const elapsed = formatElapsed(Date.now() - runtime.benchmark.startedAt);
          const frame = SPINNER[spinnerFrame % SPINNER.length];
          const nextIdx = state.results.length + 1;
          content.push(
            truncateToWidth(
              `  ${theme.fg("dim", String(nextIdx).padEnd(3))}` +
                theme.fg("warning", `${frame} running… ${elapsed}`),
              renderWidth,
              "…",
              true
            )
          );
        }
        return content;
      };

      return {
        render(width: number): string[] {
          const { height } = getTuiSize(tui);
          const safeWidth = Math.max(1, width || getTuiSize(tui).width);
          // Match overlayOptions.maxHeight so pi doesn't clip the footer.
          const overlayRows = Math.max(4, Math.floor(height * 0.9));
          const viewportRows = Math.max(1, overlayRows - 3);
          const content = buildOverlayContent(Math.max(4, safeWidth - 2));

          const totalRows = content.length;
          const maxScroll = Math.max(0, totalRows - viewportRows);
          scrollOffset = clamp(scrollOffset, 0, maxScroll);
          lastViewportRows = viewportRows;
          lastTotalRows = totalRows;

          const out: string[] = [];

          // Full box border: the overlay floats over the transcript, so every
          // row must be padded to full width or the background bleeds through.
          const innerWidth = Math.max(4, safeWidth - 2);
          const border = (text: string) => theme.fg("border", text);
          const boxRow = (line: string): string => {
            const clipped = truncateToWidth(line, innerWidth, "…", true);
            const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
            return border("│") + clipped + pad + border("│");
          };

          const title = truncateDisplayText(
            `🔬 autoresearch${state.name ? `: ${state.name}` : ""}`,
            Math.max(0, innerWidth - 2)
          );

          out.push(border(`╭${"─".repeat(innerWidth)}╮`));
          out.push(boxRow(` ${theme.fg("accent", title)}`));

          const visible = content.slice(scrollOffset, scrollOffset + viewportRows);
          for (const line of visible) out.push(boxRow(line));
          for (let i = visible.length; i < viewportRows; i++) out.push(boxRow(""));

          const scrollInfo = totalRows > viewportRows
            ? ` ${scrollOffset + 1}-${Math.min(scrollOffset + viewportRows, totalRows)}/${totalRows}`
            : "";
          const helpText = safeWidth >= 85
            ? ` ↑↓/j/k scroll • c config • pgup/pgdn • g/G • esc close${scrollInfo} `
            : ` j/k scroll • c cfg • esc${scrollInfo} `;
          const footFill = Math.max(0, safeWidth - 2 - visibleWidth(helpText));

          out.push(
            truncateToWidth(
              border("╰" + "─".repeat(footFill)) + theme.fg("dim", helpText) + border("╯"),
              safeWidth,
              "…",
              true
            )
          );

          return out;
        },

        handleInput(data: string): void {
          const maxScroll = Math.max(0, lastTotalRows - lastViewportRows);

          if ((kb ? kb.matches(data, "tui.select.cancel") : matchesKey(data, "escape")) || data === "q") {
            done(undefined);
            return;
          }
          if (data === "c") {
            done(undefined);
            void openConfigOverlay(ctx);
            return;
          }
          if ((kb ? kb.matches(data, "tui.select.up") : matchesKey(data, "up")) || data === "k") {
            scrollOffset = Math.max(0, scrollOffset - 1);
          } else if ((kb ? kb.matches(data, "tui.select.down") : matchesKey(data, "down")) || data === "j") {
            scrollOffset = Math.min(maxScroll, scrollOffset + 1);
          } else if ((kb ? kb.matches(data, "tui.select.pageUp") : matchesKey(data, "pageUp")) || data === "u") {
            scrollOffset = Math.max(0, scrollOffset - lastViewportRows);
          } else if ((kb ? kb.matches(data, "tui.select.pageDown") : matchesKey(data, "pageDown")) || data === "d") {
            scrollOffset = Math.min(maxScroll, scrollOffset + lastViewportRows);
          } else if (data === "g") {
            scrollOffset = 0;
          } else if (data === "G") {
            scrollOffset = maxScroll;
          }
          tui.requestRender();
        },

        invalidate(): void {},

        dispose(): void {
          clearOverlay();
        },
      };
      },
      {
        overlay: true,
        overlayOptions: {
          width: "95%",
          maxHeight: "90%",
          anchor: "center" as const,
        },
      }
    );
  }

  // -----------------------------------------------------------------------
  // Interactive live config overlay (/autoresearch config or 'c' in dashboard)
  // -----------------------------------------------------------------------

  async function openConfigOverlay(ctx: ExtensionContext): Promise<void> {
    if (!canOpenFullscreenDashboard(ctx)) {
      ctx.ui.notify("The config screen is only available in TUI mode", "info");
      return;
    }
    const runtime = getRuntime(ctx);
    const state = runtime.state;
    refreshConfigLimits(ctx.cwd, state);

    const WEIGHT_STEPS = [0, 0.5, 1, 1.5, 2, 3, 4, 5];
    const FLOOR_STEPS: Array<number | null> = [null, 5, 10, 15, 20];
    const TIME_STEPS = [180, 300, 600, 900];

    // Collect every known metric (primary + configured objectives + discovered secondaries)
    interface EditableMetric {
      name: string;
      unit: string;
      direction: "lower" | "higher";
      weight: number;
    }
    const metricMap = new Map<string, EditableMetric>();
    const cfg = readConfig(ctx.cwd);
    const addMetric = (name: string, unit: string, dir: "lower" | "higher", defaultWeight: number) => {
      if (!name || metricMap.has(name)) return;
      const wOverride = cfg.objectiveWeights?.[name];
      const dOverride = cfg.objectiveDirections?.[name];
      metricMap.set(name, {
        name,
        unit,
        direction: dOverride === "lower" || dOverride === "higher" ? dOverride : dir,
        weight: typeof wOverride === "number" && Number.isFinite(wOverride) ? wOverride : defaultWeight,
      });
    };
    if (state.objectives.length >= 2) {
      for (const o of state.objectives) addMetric(o.name, o.unit ?? "", o.direction, o.weight ?? 1);
    } else {
      addMetric(state.metricName, state.metricUnit, state.bestDirection, 1);
    }
    for (const sm of state.secondaryMetrics) {
      addMetric(sm.name, sm.unit, resolveSecondaryDirection(sm, state.bestDirection), 0);
    }
    const metrics = [...metricMap.values()];

    let strategy: SelectionStrategy = state.selectionStrategy;
    let floorPct: number | null = state.maxRegressionPercent;
    let timeGoalSecs: number = readExperimentTimeGoalSeconds(ctx.cwd);
    let selected = 0;
    let settingsChanged = false;

    const persistLive = () => {
      settingsChanged = true;
      const objectiveWeights: Record<string, number> = {};
      const objectiveDirections: Record<string, "lower" | "higher"> = {};
      for (const m of metrics) {
        objectiveWeights[m.name] = m.weight;
        objectiveDirections[m.name] = m.direction;
      }
      try {
        writeConfigPatch(ctx.cwd, {
          selectionStrategy: strategy,
          maxRegressionPercent: floorPct,
          experimentTimeGoalSeconds: timeGoalSecs,
          objectiveWeights,
          objectiveDirections,
        });
      } catch {
        // best-effort persist
      }
      refreshConfigLimits(ctx.cwd, state);
      updateWidget(ctx);
      if (overlayTui) overlayTui.requestRender();
    };

    const totalRows = 3 + metrics.length;

    await ctx.ui.custom<void>(
      (tui, theme, kb, done) => ({
        render(width: number): string[] {
          const safeWidth = Math.max(24, width || getTuiSize(tui).width);
          const inner = Math.max(20, safeWidth - 2);
          const border = (s: string) => theme.fg("border", s);
          const boxRow = (line: string): string => {
            const clipped = truncateToWidth(line, inner, "…", true);
            const pad = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
            return border("│") + clipped + pad + border("│");
          };

          const rows: string[] = [];
          const cursor = (idx: number) => (idx === selected ? theme.fg("accent", "▸ ") : "  ");

          rows.push(
            `${cursor(0)}${theme.fg("muted", "Strategy:          ")}${theme.fg("text", strategy === "geomean" ? "geomean (weighted Pareto knee)" : "pareto (full non-dominated frontier)")}`
          );
          rows.push(
            `${cursor(1)}${theme.fg("muted", "Regression floor:  ")}${theme.fg("text", floorPct === null ? "off" : `max -${floorPct}% per objective`)}`
          );
          rows.push(
            `${cursor(2)}${theme.fg("muted", "Time goal:         ")}${theme.fg("text", `${Math.round(timeGoalSecs / 60)}m (${timeGoalSecs}s)`)}`
          );
          rows.push(theme.fg("dim", "  ── Metrics (←/→ or +/- weight, d flip direction) ──"));

          metrics.forEach((m, i) => {
            const idx = 3 + i;
            const wBadge = m.weight > 0
              ? theme.fg("success", `★ ${m.weight}×`.padEnd(6))
              : theme.fg("dim", "· off ".padEnd(6));
            const dirBadge = m.direction === "higher"
              ? theme.fg("accent", "↑ higher")
              : theme.fg("warning", "↓ lower ");
            rows.push(`${cursor(idx)}${wBadge} ${theme.fg("text", m.name.padEnd(24))} ${dirBadge}`);
          });

          const help = " ↑↓ move • ←/→ or +/- change • d direction • esc done ";
          const footFill = Math.max(0, safeWidth - 2 - visibleWidth(help));
          return [
            border(`╭${"─".repeat(inner)}╮`),
            boxRow(` ${theme.fg("accent", "⚙ autoresearch config (applies immediately)")}`),
            ...rows.map(boxRow),
            truncateToWidth(border("╰" + "─".repeat(footFill)) + theme.fg("dim", help) + border("╯"), safeWidth, "…", true),
          ];
        },

        handleInput(data: string): void {
          if ((kb ? kb.matches(data, "tui.select.cancel") : matchesKey(data, "escape")) || data === "q") {
            done(undefined);
            return;
          }
          if ((kb ? kb.matches(data, "tui.select.up") : matchesKey(data, "up")) || data === "k") {
            selected = (selected - 1 + totalRows) % totalRows;
          } else if ((kb ? kb.matches(data, "tui.select.down") : matchesKey(data, "down")) || data === "j") {
            selected = (selected + 1) % totalRows;
          } else {
            const inc = matchesKey(data, "right") || data === "+" || data === "=" || data === " " || matchesKey(data, "enter");
            const dec = matchesKey(data, "left") || data === "-";
            const flipDir = data === "d" || data === "D";

            if (selected === 0 && (inc || dec)) {
              strategy = strategy === "geomean" ? "pareto" : "geomean";
              persistLive();
            } else if (selected === 1 && (inc || dec)) {
              const curIdx = Math.max(0, FLOOR_STEPS.indexOf(floorPct));
              floorPct = FLOOR_STEPS[(curIdx + (inc ? 1 : -1) + FLOOR_STEPS.length) % FLOOR_STEPS.length];
              persistLive();
            } else if (selected === 2 && (inc || dec)) {
              const curIdx = Math.max(0, TIME_STEPS.indexOf(timeGoalSecs));
              timeGoalSecs = TIME_STEPS[(curIdx + (inc ? 1 : -1) + TIME_STEPS.length) % TIME_STEPS.length];
              persistLive();
            } else if (selected >= 3) {
              const m = metrics[selected - 3];
              if (m && flipDir) {
                m.direction = m.direction === "higher" ? "lower" : "higher";
                persistLive();
              } else if (m && (inc || dec)) {
                const curIdx = WEIGHT_STEPS.findIndex((w) => w >= m.weight);
                const baseIdx = curIdx >= 0 ? curIdx : 2;
                const nextIdx = clamp(baseIdx + (inc ? 1 : -1), 0, WEIGHT_STEPS.length - 1);
                const nextWeight = WEIGHT_STEPS[nextIdx];
                // Keep at least 1 active metric with weight > 0
                const otherActive = metrics.some((other) => other !== m && other.weight > 0);
                if (nextWeight > 0 || otherActive) {
                  m.weight = nextWeight;
                  persistLive();
                }
              }
            }
          }
          tui.requestRender();
        },

        invalidate(): void {},
      }),
      {
        overlay: true,
        overlayOptions: {
          width: "75%",
          maxHeight: "75%",
          anchor: "center" as const,
        },
      }
    );
    // One entry per visit to the screen, however many values were stepped through.
    if (settingsChanged) recordSettings(ctx);
  }

  // -----------------------------------------------------------------------
  // Opt-in keyboard shortcuts (none bound by default; see shortcuts.ts)
  // -----------------------------------------------------------------------

  const shortcutActions: Record<
    (typeof SHORTCUT_ACTIONS)[number],
    { description: string; handler: (ctx: ExtensionContext) => Promise<void> | void }
  > = {
    fullscreenDashboard: {
      description: "Fullscreen autoresearch dashboard",
      handler: openFullscreenDashboard,
    },
    export: {
      description: "Open the autoresearch browser dashboard",
      handler: (ctx) => exportDashboard(ctx),
    },
    off: {
      description: "Turn autoresearch mode off",
      handler: (ctx) => turnAutoresearchOff(ctx),
    },
  };

  for (const action of SHORTCUT_ACTIONS) {
    const chord = shortcuts[action];
    if (chord) pi.registerShortcut(chord, shortcutActions[action]);
  }

  // -----------------------------------------------------------------------
  // Export: local live dashboard
  // -----------------------------------------------------------------------

  const TITLE_PLACEHOLDER = "__AUTORESEARCH_TITLE__";
  const LOGO_PLACEHOLDER = "__AUTORESEARCH_LOGO__";

  let cachedPackageRoot: string | null = null;

  function packageRoot(): string {
    if (cachedPackageRoot) return cachedPackageRoot;
    const extensionDir = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
    cachedPackageRoot = path.resolve(extensionDir, "../..");
    return cachedPackageRoot;
  }

  function templatePath(): string {
    return path.join(packageRoot(), "assets/template.html");
  }

  function readTemplate(): string {
    return fs.readFileSync(templatePath(), "utf-8");
  }

  let cachedLogoDataUrl: string | null = null;

  function logoDataUrl(): string {
    if (cachedLogoDataUrl) return cachedLogoDataUrl;
    const logoPath = path.join(packageRoot(), "assets/logo.webp");
    const bytes = fs.readFileSync(logoPath);
    cachedLogoDataUrl = `data:image/webp;base64,${bytes.toString("base64")}`;
    return cachedLogoDataUrl;
  }

  function readJsonlContent(workDir: string): string {
    return fs.readFileSync(autoresearchJsonlPath(workDir), "utf-8").trim();
  }

  function escapeHtml(text: string): string {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function injectDataIntoTemplate(template: string, title: string): string {
    const escapedTitle = escapeHtml(title);
    return template.replace(TITLE_PLACEHOLDER, () => escapedTitle);
  }

  let dashboardServer: Server | null = null;
  let dashboardServerPort: number | null = null;
  let dashboardServerWorkDir: string | null = null;
  /** Where `.auto/config.json` lives (ctx.cwd), which differs from the log's workDir when workingDir is set. */
  let dashboardServerConfigDir: string | null = null;
  let dashboardServerHtmlPath: string | null = null;
  let dashboardExportDir: string | null = null;
  const dashboardSseClients = new Set<ServerResponse>();

  function cleanupDashboardExportDir(dir: string | null): void {
    if (!dir) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  function openInBrowser(url: string): void {
    const child = process.platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], {
          detached: true,
          shell: true,
          stdio: "ignore",
        })
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
          detached: true,
          stdio: "ignore",
        });
    // Swallow launcher errors (e.g. xdg-open missing); caller prints the URL
    // so the user can open it manually.
    child.on("error", () => { /* ignore */ });
    child.unref();
  }

  function stopDashboardServer(): void {
    for (const client of dashboardSseClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    dashboardSseClients.clear();

    if (dashboardServer) {
      try { dashboardServer.close(); } catch { /* ignore */ }
    }

    cleanupDashboardExportDir(dashboardExportDir);
    dashboardServer = null;
    dashboardServerPort = null;
    dashboardServerWorkDir = null;
    dashboardServerConfigDir = null;
    dashboardServerHtmlPath = null;
    dashboardExportDir = null;
  }

  function writeDashboardFile(workDir: string): { exportDir: string; htmlPath: string } {
    const jsonlContent = readJsonlContent(workDir);
    const sessionName = extractAutoresearchSessionName(jsonlContent);
    const html = injectDataIntoTemplate(readTemplate(), sessionName)
      .replace(LOGO_PLACEHOLDER, logoDataUrl());
    const exportDir = fs.mkdtempSync(path.join(tmpdir(), "pi-autoresearch-dashboard-"));
    const htmlPath = path.join(exportDir, "index.html");
    fs.writeFileSync(htmlPath, html);
    return { exportDir, htmlPath };
  }

  const CONTENT_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".jsonl": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".webp": "image/webp",
  };

  function fileContentType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    return CONTENT_TYPES[ext] ?? "application/octet-stream";
  }

  function writeDashboardView(workDir: string, res: ServerResponse): void {
    try {
      const view = dashboardView(dashboardServerConfigDir ?? workDir, readJsonlContent(workDir));
      res.writeHead(200, { "Content-Type": CONTENT_TYPES[".json"], "Cache-Control": "no-store" });
      res.end(JSON.stringify(view));
    } catch {
      res.writeHead(404);
      res.end();
    }
  }

  function resolveServedFile(workDir: string, requestPath: string): string | null {
    if (requestPath === "/") return dashboardServerHtmlPath;
    if (requestPath === "/autoresearch.jsonl") return autoresearchJsonlPath(workDir);
    return null;
  }

  function registerSseClient(res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write("retry: 1000\n\n");
    dashboardSseClients.add(res);
    res.on("close", () => dashboardSseClients.delete(res));
  }

  function broadcastDashboardUpdate(workDir: string): void {
    if (!dashboardServer || dashboardServerWorkDir !== workDir) return;
    for (const res of dashboardSseClients) {
      try {
        res.write("event: jsonl-updated\n");
        res.write(`data: ${Date.now()}\n\n`);
      } catch {
        dashboardSseClients.delete(res);
      }
    }
  }

  function startStaticServer(
    workDir: string,
    dashboardHtmlPath: string,
    exportDir: string,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const resolvedWorkDir = path.resolve(workDir);
      const resolvedDashboardHtmlPath = path.resolve(dashboardHtmlPath);

      if (dashboardServer && dashboardServerWorkDir === resolvedWorkDir && dashboardServerPort) {
        cleanupDashboardExportDir(dashboardExportDir);
        dashboardExportDir = exportDir;
        dashboardServerHtmlPath = resolvedDashboardHtmlPath;
        resolve(dashboardServerPort);
        return;
      }

      stopDashboardServer();
      dashboardExportDir = exportDir;
      dashboardServerHtmlPath = resolvedDashboardHtmlPath;

      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (url.pathname === "/events") {
          registerSseClient(res);
          return;
        }

        if (url.pathname === "/view.json") {
          writeDashboardView(resolvedWorkDir, res);
          return;
        }

        const filePath = resolveServedFile(resolvedWorkDir, url.pathname);
        if (!filePath) {
          res.writeHead(404);
          res.end();
          return;
        }

        fs.readFile(filePath, (err, data) => {
          if (err) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": fileContentType(filePath) });
          res.end(data);
        });
      });

      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Failed to bind dashboard server"));
          return;
        }
        dashboardServer = server;
        dashboardServerPort = address.port;
        dashboardServerWorkDir = resolvedWorkDir;
        resolve(address.port);
      });

      server.on("error", reject);
    });
  }

  async function exportDashboard(ctx: ExtensionContext): Promise<void> {
    const workDir = resolveWorkDir(ctx.cwd);
    const jsonlPath = autoresearchJsonlPath(workDir);

    if (!fs.existsSync(jsonlPath)) {
      ctx.ui.notify(`No ${path.basename(jsonlPath)} found \u2014 run some experiments first`, "error");
      return;
    }

    try {
      const { exportDir, htmlPath } = writeDashboardFile(workDir);
      const port = await startStaticServer(workDir, htmlPath, exportDir);
      dashboardServerConfigDir = ctx.cwd;
      const url = `http://127.0.0.1:${port}`;
      openInBrowser(url);
      ctx.ui.notify(`Dashboard at ${url} (live updates)`, "info");
    } catch (error) {
      ctx.ui.notify(
        `Export failed: ${error instanceof Error ? error.message : String(error)}`,
        "error"
      );
    }
  }

  // -----------------------------------------------------------------------
  // /autoresearch command — enter autoresearch mode
  // -----------------------------------------------------------------------

  const FINALIZE_KICKOFF = "/skill:autoresearch-finalize";

  async function turnAutoresearchOff(ctx: ExtensionContext): Promise<void> {
    await dispatch(ctx, { type: "off_requested", busy: isBusy(ctx), playbook: hasAutoresearchRules(ctx) });
  }

  pi.registerCommand("autoresearch", {
    description: "Start, stop, finalize, clear, export, or open dashboards for autoresearch mode",
    getArgumentCompletions: getAutoresearchArgumentCompletions,
    handler: async (args, ctx) => {
      const runtime = getRuntime(ctx);
      const trimmedArgs = (args ?? "").trim();
      const command = trimmedArgs.toLowerCase();

      if (isHelpRequest(command)) {
        ctx.ui.notify(renderAutoresearchHelp(), "info");
        return;
      }

      if (command === "pause") {
        await dispatch(ctx, { type: "pause_requested", busy: isBusy(ctx) });
        return;
      }

      if (command === "off") {
        await turnAutoresearchOff(ctx);
        return;
      }

      if (command === "create" || command.startsWith("create ")) {
        const goal = command === "create" ? "" : trimmedArgs.slice("create".length).trim();
        await dispatch(ctx, {
          type: "start_requested",
          aborting: isAborting(ctx),
          resume: false,
          resumable: true,
          playbook: false,
          goal,
        });
        return;
      }

      if (command === "finalize") {
        await dispatch(ctx, {
          type: "finalize_requested",
          busy: isBusy(ctx),
          logged: hasLoggedExperiment(ctx.cwd),
          playbook: hasAutoresearchRules(ctx),
        });
        return;
      }

      if (command === "export") {
        await exportDashboard(ctx);
        return;
      }

      if (command === "dashboard") {
        await openFullscreenDashboard(ctx);
        return;
      }

      if (command === "config") {
        await openConfigOverlay(ctx);
        return;
      }

      if (command === "clear") {
        await dispatch(ctx, { type: "clear_requested", busy: isBusy(ctx), playbook: hasAutoresearchRules(ctx) });
        return;
      }

      const playbook = hasAutoresearchRules(ctx);
      const resume = command === "resume";
      await dispatch(ctx, {
        type: "start_requested",
        aborting: isAborting(ctx),
        resume,
        resumable: playbook || hasSessionLog(ctx),
        // Never send /skill:autoresearch-create on explicit `resume` — even if .auto/prompt.md is absent.
        playbook: resume ? true : playbook,
        goal: resume || command === "on" ? "" : trimmedArgs,
      });
    },
  });

  // Explicit skill-backed command aliases so /autoresearch:create and /autoresearch:finalize
  // directly own the lifecycle transition and dispatch their corresponding skills.
  pi.registerCommand("autoresearch:create", {
    description: "Start a new autoresearch session using the autoresearch-create skill",
    handler: async (args, ctx) => {
      await dispatch(ctx, {
        type: "start_requested",
        aborting: isAborting(ctx),
        resume: false,
        resumable: true,
        playbook: false,
        goal: (args ?? "").trim(),
      });
    },
  });

  pi.registerCommand("autoresearch:finalize", {
    description: "Stop the autoresearch loop and run the autoresearch-finalize skill",
    handler: async (_args, ctx) => {
      await dispatch(ctx, {
        type: "finalize_requested",
        busy: isBusy(ctx),
        logged: hasLoggedExperiment(ctx.cwd),
        playbook: hasAutoresearchRules(ctx),
      });
    },
  });
}
