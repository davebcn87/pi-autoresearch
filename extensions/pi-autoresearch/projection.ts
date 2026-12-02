/**
 * Single pure projection over the durable `.auto/log.jsonl` event log.
 *
 * Every consumer (TUI dashboard, HTTP/HTML dashboard, compaction summary,
 * and `experiment_run`) can derive baseline, best, secondary directions/deltas,
 * counts, and learnings from this one reducer.
 */

import {
  firstComparableBaseline,
  firstSuccessfulRun,
  reconstructJsonlState,
  type ReconstructedMetricDef,
  type ReconstructedRun,
} from "./jsonl.ts";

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
