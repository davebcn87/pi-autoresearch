import { parseTiming, type ExperimentTiming } from "./timing.ts";
import type { ObjectiveDef } from "./pareto.ts";

export type JsonlEntry = Record<string, unknown>;

export interface AutoresearchConfigEntry extends JsonlEntry {
  type: "config";
  name?: string;
  metricName?: string;
  metricUnit?: string;
  bestDirection?: "lower" | "higher";
  objectives?: ObjectiveDef[];
  selectionStrategy?: "geomean" | "pareto";
  maxRegressionPercent?: number | null;
  maxIterations?: number | null;
  experimentTimeGoalSeconds?: number;
  objectiveWeights?: Record<string, number>;
  objectiveDirections?: Record<string, "lower" | "higher">;
  resetBaseline?: boolean;
}

export interface AutoresearchRunEntry extends JsonlEntry {
  run: number;
}

export interface ReconstructedMetricDef {
  name: string;
  unit: string;
  direction?: "lower" | "higher";
}

export interface ReconstructedRun {
  run: number;
  commit: string;
  metric: number;
  metrics: Record<string, number>;
  status: "keep" | "discard" | "crash" | "checks_failed";
  description: string;
  timestamp: number;
  segment: number;
  confidence: number | null;
  asi?: Record<string, unknown>;
  timing?: ExperimentTiming;
  metricName?: string;
  metricUnit?: string;
  direction?: "lower" | "higher";
  ignored?: boolean;
  ignoreReason?: string;
}

export interface ReconstructedJsonlState {
  name: string | null;
  metricName: string;
  metricUnit: string;
  bestDirection: "lower" | "higher";
  objectives: ObjectiveDef[];
  selectionStrategy?: "geomean" | "pareto";
  maxRegressionPercent?: number | null;
  maxIterations?: number | null;
  experimentTimeGoalSeconds?: number;
  objectiveWeights?: Record<string, number>;
  objectiveDirections?: Record<string, "lower" | "higher">;
  currentSegment: number;
  results: ReconstructedRun[];
  secondaryMetrics: ReconstructedMetricDef[];
}

/** The first non-ignored kept, finite measurement is the baseline; failures never are. */
export function firstSuccessfulRun<T extends { segment: number; status: string; metric: number; ignored?: boolean }>(
  runs: readonly T[],
  segment: number,
): T | undefined {
  return runs.find((run) => !run.ignored && run.segment === segment && run.status === "keep" && Number.isFinite(run.metric));
}

/** Compare resets only when metric identity, unit and direction still agree. */
export function firstComparableBaseline<T extends { status: string; metric: number; segment: number; ignored?: boolean; metricName?: string; metricUnit?: string; direction?: string }>(
  runs: readonly T[], metricName: string, metricUnit: string, direction: string,
): T | undefined {
  return runs.find((run) => !run.ignored && run.status === "keep" && Number.isFinite(run.metric) &&
    run.metricName === metricName && run.metricUnit === metricUnit && run.direction === direction);
}

const DEFAULT_METRIC_NAME = "metric";
const DEFAULT_METRIC_UNIT = "";
const DEFAULT_DIRECTION = "lower" as const;

function isObjectRecord(value: unknown): value is JsonlEntry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter(Boolean);
}

function inferMetricUnit(name: string): string {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("_ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

function metricMapFrom(value: unknown): Record<string, number> {
  if (!isObjectRecord(value)) return {};

  const metrics: Record<string, number> = {};
  for (const [name, metric] of Object.entries(value)) {
    if (typeof metric === "number") metrics[name] = metric;
  }
  return metrics;
}

function statusFrom(value: unknown): ReconstructedRun["status"] {
  if (value === "discard") return "discard";
  if (value === "crash") return "crash";
  if (value === "checks_failed") return "checks_failed";
  return "keep";
}

function directionFrom(value: unknown): ReconstructedJsonlState["bestDirection"] {
  return value === "higher" ? "higher" : DEFAULT_DIRECTION;
}

function asiFrom(value: unknown): Record<string, unknown> | undefined {
  return isObjectRecord(value) ? value : undefined;
}

function objectivesFrom(value: unknown): ObjectiveDef[] {
  if (!Array.isArray(value)) return [];
  const out: ObjectiveDef[] = [];
  for (const item of value) {
    if (!isObjectRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    out.push({
      name: item.name.trim(),
      unit: typeof item.unit === "string" ? item.unit : "",
      direction: item.direction === "higher" ? "higher" : "lower",
      ...weightFrom(item.weight),
    });
  }
  return out;
}

function weightFrom(value: unknown): Pick<ObjectiveDef, "weight"> {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? { weight: value } : {};
}

function reconstructedState(): ReconstructedJsonlState {
  return {
    name: null,
    metricName: DEFAULT_METRIC_NAME,
    metricUnit: DEFAULT_METRIC_UNIT,
    bestDirection: DEFAULT_DIRECTION,
    objectives: [],
    currentSegment: 0,
    results: [],
    secondaryMetrics: [],
  };
}

function recordEntries(value: unknown): Array<[string, unknown]> {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
}

function weightsFrom(value: unknown): Record<string, number> | undefined {
  const weights = recordEntries(value).filter(([, w]) => typeof w === "number" && Number.isFinite(w));
  return weights.length > 0 ? (Object.fromEntries(weights) as Record<string, number>) : undefined;
}

function directionsFrom(value: unknown): Record<string, "lower" | "higher"> | undefined {
  const directions = recordEntries(value).filter(([, d]) => d === "lower" || d === "higher");
  return directions.length > 0 ? (Object.fromEntries(directions) as Record<string, "lower" | "higher">) : undefined;
}

function updateConfig(state: ReconstructedJsonlState, entry: AutoresearchConfigEntry): void {
  if (typeof entry.name === "string") state.name = entry.name;
  if (typeof entry.metricName === "string") state.metricName = entry.metricName;
  if (typeof entry.metricUnit === "string") state.metricUnit = entry.metricUnit;
  if (entry.bestDirection === "lower" || entry.bestDirection === "higher") {
    state.bestDirection = entry.bestDirection;
  }
  if (Array.isArray(entry.objectives)) {
    state.objectives = objectivesFrom(entry.objectives);
  }
  if (entry.selectionStrategy === "geomean" || entry.selectionStrategy === "pareto") {
    state.selectionStrategy = entry.selectionStrategy;
    // An entry that names the strategy is a full settings snapshot: absent weights mean none were set.
    state.objectiveWeights = weightsFrom(entry.objectiveWeights);
    state.objectiveDirections = directionsFrom(entry.objectiveDirections);
  }
  if (entry.maxRegressionPercent === null || (typeof entry.maxRegressionPercent === "number" && entry.maxRegressionPercent > 0)) {
    state.maxRegressionPercent = entry.maxRegressionPercent;
  }
  if (entry.maxIterations === null || (typeof entry.maxIterations === "number" && entry.maxIterations > 0)) {
    state.maxIterations = entry.maxIterations;
  }
  if (typeof entry.experimentTimeGoalSeconds === "number" && entry.experimentTimeGoalSeconds > 0) {
    state.experimentTimeGoalSeconds = entry.experimentTimeGoalSeconds;
  }
}

function nextSegment(state: ReconstructedJsonlState, segment: number): number {
  if (state.results.length === 0) return segment;
  state.secondaryMetrics = [];
  return segment + 1;
}

function runFrom(entry: AutoresearchRunEntry, segment: number): ReconstructedRun {
  return {
    run: typeof entry.run === "number" ? entry.run : 0,
    commit: typeof entry.commit === "string" ? entry.commit : "",
    metric: typeof entry.metric === "number" ? entry.metric : 0,
    metrics: metricMapFrom(entry.metrics),
    status: statusFrom(entry.status),
    description: typeof entry.description === "string" ? entry.description : "",
    timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0,
    segment,
    confidence: typeof entry.confidence === "number" ? entry.confidence : null,
    asi: asiFrom(entry.asi),
    timing: parseTiming(entry.timing),
  };
}

function registerSecondaryMetrics(state: ReconstructedJsonlState, metrics: Record<string, number>): void {
  for (const name of Object.keys(metrics)) {
    if (state.secondaryMetrics.find((metric) => metric.name === name)) continue;
    state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
  }
}

export function parseJsonlEntry(line: string): JsonlEntry | null {
  try {
    const parsed = JSON.parse(line);
    return isObjectRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isAutoresearchConfigEntry(entry: unknown): entry is AutoresearchConfigEntry {
  return isObjectRecord(entry) && entry.type === "config";
}

export function isAutoresearchRunEntry(entry: unknown): entry is AutoresearchRunEntry {
  return isObjectRecord(entry) && typeof entry.run === "number";
}

function firstConfigEntry(jsonlContent: string): AutoresearchConfigEntry | null {
  for (const line of nonEmptyLines(jsonlContent)) {
    const entry = parseJsonlEntry(line);
    if (isAutoresearchConfigEntry(entry)) return entry;
  }
  return null;
}

export function hasAutoresearchConfigHeader(jsonlContent: string): boolean {
  return firstConfigEntry(jsonlContent) !== null;
}

export function extractAutoresearchSessionName(jsonlContent: string): string {
  return firstConfigEntry(jsonlContent)?.name || "Autoresearch";
}

export function reconstructJsonlState(jsonlContent: string): ReconstructedJsonlState {
  const state = reconstructedState();
  let segment = 0;

  for (const line of nonEmptyLines(jsonlContent)) {
    const entry = parseJsonlEntry(line);
    if (!entry) continue;

    if (isAutoresearchConfigEntry(entry)) {
      const shouldReset = entry.resetBaseline !== false;
      updateConfig(state, entry);
      if (shouldReset) {
        segment = nextSegment(state, segment);
        state.currentSegment = segment;
      }
      continue;
    }
    if (entry.type === "ignore" && typeof entry.run === "number") {
      const target = state.results.find((r) => r.run === entry.run);
      if (target) {
        target.ignored = true;
        target.ignoreReason = typeof entry.reason === "string" ? entry.reason : undefined;
      }
      continue;
    }
    if (entry.type === "unignore" && typeof entry.run === "number") {
      const target = state.results.find((r) => r.run === entry.run);
      if (target) {
        target.ignored = false;
        target.ignoreReason = undefined;
      }
      continue;
    }

    if (!isAutoresearchRunEntry(entry)) continue;

    const run = runFrom(entry, segment);
    run.metricName = state.metricName;
    run.metricUnit = state.metricUnit;
    run.direction = state.bestDirection;
    state.results.push(run);
    registerSecondaryMetrics(state, run.metrics);
  }

  return state;
}
