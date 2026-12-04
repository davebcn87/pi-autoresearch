/**
 * Single pure projection over the durable `.auto/log.jsonl` event log.
 *
 * Every consumer (TUI dashboard, HTTP/HTML dashboard, compaction summary,
 * and `experiment`) can derive baseline, best, secondary directions/deltas,
 * counts, and learnings from this one reducer.
 */

import {
  firstComparableBaseline,
  firstSuccessfulRun,
  reconstructJsonlState,
  type ReconstructedMetricDef,
  type ReconstructedRun,
} from "./jsonl.ts";
import {
  buildParetoCandidates,
  computeParetoFrontier,
  findGeoMeanBest,
  findValidBaseline,
  type CandidatePoint,
  type CandidateSource,
  type ObjectiveDef,
  type SelectionStrategy,
} from "./pareto.ts";

export type Direction = "lower" | "higher";

export interface SecondaryMetricView {
  name: string;
  unit: string;
  direction: Direction;
  baseline: number | null;
  best: number | null;
  deltaPct: number | null;
  better: boolean | null;
}

export interface LearningView {
  run: number;
  status: ReconstructedRun["status"];
  description: string;
  hypothesis?: string;
  learning?: string;
}

export interface AutoresearchView {
  name: string | null;
  primary: {
    name: string;
    unit: string;
    direction: Direction;
  };
  currentSegment: number;
  counts: {
    total: number;
    keep: number;
    discard: number;
    crash: number;
    checks_failed: number;
  };
  baseline: {
    run: number;
    metric: number;
    metrics: Record<string, number>;
  } | null;
  firstBaseline: {
    run: number;
    segment: number;
    metric: number;
  } | null;
  best: {
    run: number;
    metric: number;
    metrics: Record<string, number>;
    deltaPct: number | null;
    overallDeltaPct: number | null;
  } | null;
  secondary: SecondaryMetricView[];
  learnings: LearningView[];
  runs: ReconstructedRun[];
}

export function isBetterMetric(current: number, best: number, direction: Direction): boolean {
  return direction === "lower" ? current < best : current > best;
}

const HIGHER_IS_BETTER_RE =
  /(^|[\s_\-.])(tps|tok_?s|throughput|ops|qps|rps|fps|bw|bandwidth|gbps|gbs|tbs|hit_?rate|accept(ance)?|acc(uracy)?|score|f1|pass_?rate|speedup|util(ization)?)($|[\s_\-.])|tok\/s/i;
const LOWER_IS_BETTER_RE =
  /(^|[\s_\-.])(us|ms|sec|s|latency|lat|ttft|itl|tpot|time|duration|kb|mb|gb|mib|gib|bytes|mem|vram|hbm|rss|spill(s)?|stall(s)?|loss|err(or)?|ppl|perplexity|brier|kl)($|[\s_\-.])|µs/i;

export function resolveSecondaryDirection(
  sm: Pick<ReconstructedMetricDef, "name" | "unit" | "direction">,
  fallback: Direction,
): Direction {
  if (sm.direction === "lower" || sm.direction === "higher") {
    return sm.direction;
  }
  const haystack = `${sm.name} ${sm.unit}`.trim();
  if (HIGHER_IS_BETTER_RE.test(haystack)) return "higher";
  if (LOWER_IS_BETTER_RE.test(haystack)) return "lower";
  return fallback;
}

function deltaPercent(val: number, base: number): number | null {
  if (!Number.isFinite(val) || !Number.isFinite(base) || base === 0) return null;
  return ((val - base) / Math.abs(base)) * 100;
}

export function projectLog(jsonlText: string): AutoresearchView {
  const st = reconstructJsonlState(jsonlText);
  const cur = st.results.filter((r) => r.segment === st.currentSegment);

  const counts = {
    total: cur.length,
    keep: 0,
    discard: 0,
    crash: 0,
    checks_failed: 0,
  };
  for (const r of cur) counts[r.status]++;

  const baseRun = firstSuccessfulRun(cur, st.currentSegment);
  const baseline = baseRun
    ? { run: baseRun.run, metric: baseRun.metric, metrics: { ...baseRun.metrics } }
    : null;

  const firstBaseRun = firstComparableBaseline(
    st.results,
    st.metricName,
    st.metricUnit,
    st.bestDirection,
  );
  const firstBaseline = firstBaseRun
    ? { run: firstBaseRun.run, segment: firstBaseRun.segment, metric: firstBaseRun.metric }
    : null;

  let bestRun: ReconstructedRun | null = null;
  for (const r of cur) {
    if (r.status === "keep" && Number.isFinite(r.metric) && r.metric > 0) {
      if (!bestRun || isBetterMetric(r.metric, bestRun.metric, st.bestDirection)) {
        bestRun = r;
      }
    }
  }

  const best = bestRun
    ? {
        run: bestRun.run,
        metric: bestRun.metric,
        metrics: { ...bestRun.metrics },
        deltaPct: baseline ? deltaPercent(bestRun.metric, baseline.metric) : null,
        overallDeltaPct:
          firstBaseline && firstBaseline.segment !== st.currentSegment
            ? deltaPercent(bestRun.metric, firstBaseline.metric)
            : null,
      }
    : null;

  const secondary: SecondaryMetricView[] = st.secondaryMetrics.map((sm) => {
    const direction = resolveSecondaryDirection(sm, st.bestDirection);
    const bv = baseline?.metrics[sm.name] ?? null;
    const val = best?.metrics[sm.name] ?? null;
    const dPct = bv !== null && val !== null ? deltaPercent(val, bv) : null;
    const better =
      bv !== null && val !== null && val !== bv ? isBetterMetric(val, bv, direction) : null;
    return {
      name: sm.name,
      unit: sm.unit,
      direction,
      baseline: bv,
      best: val,
      deltaPct: dPct,
      better,
    };
  });

  const learnings: LearningView[] = [];
  for (const r of cur) {
    const hyp = typeof r.asi?.hypothesis === "string" ? r.asi.hypothesis : undefined;
    const learn =
      typeof r.asi?.learning === "string"
        ? r.asi.learning
        : typeof r.asi?.prev_learning === "string"
          ? r.asi.prev_learning
          : undefined;
    if (hyp || learn || r.status === "keep") {
      learnings.push({
        run: r.run,
        status: r.status,
        description: r.description,
        ...(hyp ? { hypothesis: hyp } : {}),
        ...(learn ? { learning: learn } : {}),
      });
    }
  }

  return {
    name: st.name,
    primary: {
      name: st.metricName,
      unit: st.metricUnit,
      direction: st.bestDirection,
    },
    currentSegment: st.currentSegment,
    counts,
    baseline,
    firstBaseline,
    best,
    secondary,
    learnings,
    runs: st.results,
  };
}

export interface MetricChangeView {
  name: string;
  unit: string;
  direction: Direction;
  weight: number;
  baseline: number | null;
  value: number | null;
  deltaPct: number | null;
  better: boolean | null;
}

/** A multi-objective session as the dashboard shows it: every metric at the knee run against the baseline. */
export interface ObjectivesView {
  strategy: SelectionStrategy;
  baselineRun: number | null;
  kneeRun: number | null;
  kneeDeltaPct: number | null;
  frontierRuns: number[];
  objectives: MetricChangeView[];
  monitors: MetricChangeView[];
}

/** The effective session settings, after `.auto/config.json` weights, directions and strategy apply. */
export interface ObjectiveSession {
  results: readonly CandidateSource[];
  currentSegment: number;
  metricName: string;
  metricUnit: string;
  bestDirection: Direction;
  objectives: readonly ObjectiveDef[];
  secondaryMetrics: readonly Pick<ReconstructedMetricDef, "name" | "unit" | "direction">[];
  selectionStrategy: SelectionStrategy;
  maxRegressionPercent: number | null;
}

/**
 * The knee (weighted geo-mean best) is the one run whose values are shown, in both strategies,
 * so every number on the dashboard and share image was measured together.
 */
export function projectObjectives(session: ObjectiveSession): ObjectivesView | null {
  if (session.objectives.length < 2) return null;
  const candidates = buildParetoCandidates(session.results, session.currentSegment, session.metricName);
  const knee = findGeoMeanBest(candidates, session.objectives, session.maxRegressionPercent);
  const baseline = knee?.baseline ?? findValidBaseline(candidates, session.objectives);
  const selected = knee?.best ?? null;
  return {
    strategy: session.selectionStrategy,
    baselineRun: baseline?.run ?? null,
    kneeRun: selected?.run ?? null,
    kneeDeltaPct: knee?.score.deltaPct ?? null,
    frontierRuns: frontierRuns(session, candidates),
    objectives: session.objectives.map((o) =>
      metricChange({ name: o.name, unit: o.unit ?? "", direction: o.direction, weight: o.weight ?? 1 }, baseline, selected)
    ),
    monitors: monitorDefinitions(session).map((def) => metricChange(def, baseline, selected)),
  };
}

function frontierRuns(session: ObjectiveSession, candidates: CandidatePoint[]): number[] {
  if (session.selectionStrategy !== "pareto") return [];
  return computeParetoFrontier(candidates, session.objectives).frontier.map((c) => c.run);
}

type MetricDefinition = Pick<MetricChangeView, "name" | "unit" | "direction" | "weight">;

function monitorDefinitions(session: ObjectiveSession): MetricDefinition[] {
  const objectiveNames = new Set(session.objectives.map((o) => o.name));
  const primary = { name: session.metricName, unit: session.metricUnit, direction: session.bestDirection };
  return [primary, ...session.secondaryMetrics]
    .filter((def) => !objectiveNames.has(def.name))
    .map((def) => ({
      name: def.name,
      unit: def.unit,
      direction: resolveSecondaryDirection(def, session.bestDirection),
      weight: 0,
    }));
}

function metricChange(
  def: MetricDefinition,
  baseline: CandidatePoint | null,
  selected: CandidatePoint | null,
): MetricChangeView {
  const base = finiteOrNull(baseline?.values[def.name]);
  const value = finiteOrNull(selected?.values[def.name]);
  const comparable = base !== null && value !== null;
  return {
    ...def,
    baseline: base,
    value,
    deltaPct: comparable ? deltaPercent(value, base) : null,
    better: comparable && value !== base ? isBetterMetric(value, base, def.direction) : null,
  };
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
