/**
 * Multi-objective optimization engine over `.auto/log.jsonl` / Pi session runs.
 *
 * Supports two live-switchable selection strategies:
 * - `"geomean"` (default): Weighted geometric-mean Pareto knee (scale-invariant
 *   Nash bargaining score). Naturally penalizes cliffs (e.g. -50% requires +100%
 *   elsewhere) and always selects a point on the true Pareto frontier.
 * - `"pareto"`: Full non-dominated Pareto frontier with convention-named
 *   `autoresearch/frontier/run-<N>` git branches and ε-dominance noise guards.
 */

export type Direction = "lower" | "higher";
export type SelectionStrategy = "geomean" | "pareto";

export interface ObjectiveDef {
  name: string;
  unit?: string;
  direction: Direction;
  /** Relative importance weight in geomean mode (default 1.0). */
  weight?: number;
  /** Optional minimum relative improvement (%) to prevent noise-driven keeps. */
  minDeltaPercent?: number;
}

export interface CandidatePoint {
  run: number;
  commit: string;
  description: string;
  values: Record<string, number>;
}

export interface ParetoFrontier {
  objectives: ObjectiveDef[];
  /** Non-dominated candidates in run order. */
  frontier: CandidatePoint[];
  /** Best candidate per objective (first to achieve the best value). */
  champions: Record<string, CandidatePoint>;
}

export interface CrossoverSuggestion {
  left: CandidatePoint;
  leftObjective: string;
  right: CandidatePoint;
  rightObjective: string;
}

export interface GeoMeanScore {
  /** Weighted geometric mean ratio vs baseline (1.0 = equal to baseline). */
  ratio: number;
  /** Overall percentage improvement vs baseline: (ratio - 1) * 100. */
  deltaPct: number;
  /** Per-objective signed % change in natural direction (positive = better). */
  perObjectiveGainPct: Record<string, number>;
  /** Raw signed % change: ((val - base) / |base|) * 100. */
  perObjectiveRawPct: Record<string, number>;
  /** Objectives that regressed worse than maxRegressionPercent, if configured. */
  violatedFloors: Array<{ name: string; regressionPct: number }>;
}

/** The run fields candidate selection reads; both live state and the reconstructed log satisfy it. */
export interface CandidateSource {
  commit: string;
  description: string;
  metric: number;
  metrics?: Record<string, number>;
  status: string;
  segment: number;
  ignored?: boolean;
}

/** Kept, non-ignored runs of one segment as candidates; run numbers are 1-based positions in the log. */
export function buildParetoCandidates(
  results: readonly CandidateSource[],
  segment: number,
  primaryName: string,
): CandidatePoint[] {
  const out: CandidatePoint[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.ignored || r.segment !== segment || r.status !== "keep") continue;
    out.push({
      run: i + 1,
      commit: r.commit,
      description: r.description,
      values: { [primaryName]: r.metric, ...(r.metrics ?? {}) },
    });
  }
  return out;
}

export const FRONTIER_BRANCH_PREFIX = "autoresearch/frontier/run-";

export function frontierBranchName(run: number): string {
  return `${FRONTIER_BRANCH_PREFIX}${run}`;
}

function isStrictlyBetter(a: number, b: number, dir: Direction): boolean {
  return dir === "lower" ? a < b : a > b;
}

function isAtLeastAsGood(a: number, b: number, dir: Direction): boolean {
  return dir === "lower" ? a <= b : a >= b;
}

/**
 * Validate that all objectives are finite — and strictly > 0 for `higher` objectives
 * (preventing broken harness zeros like `prefill_tps=0` from anchoring the frontier/baseline).
 */
export function hasValidObjectives(
  values: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  return objectives.every((o) => {
    const v = values[o.name];
    if (!Number.isFinite(v)) return false;
    if (o.direction === "higher" && v <= 0) return false;
    if (o.direction === "lower" && v < 0) return false;
    return true;
  });
}

/**
 * Compute scale-invariant weighted geometric-mean score vs baseline:
 *   ratio = exp(sum(w_i * ln(r_i)) / sum(w_i))
 * where r_i = val_i / base_i (higher) or base_i / val_i (lower).
 */
export function computeGeoMeanScore(
  candidate: Record<string, number>,
  baseline: Record<string, number>,
  objectives: readonly ObjectiveDef[],
  maxRegressionPercent?: number | null,
): GeoMeanScore | null {
  if (!hasValidObjectives(candidate, objectives) || !hasValidObjectives(baseline, objectives)) {
    return null;
  }

  let weightSum = 0;
  let logSum = 0;
  const perObjectiveGainPct: Record<string, number> = {};
  const perObjectiveRawPct: Record<string, number> = {};
  const violatedFloors: Array<{ name: string; regressionPct: number }> = [];

  for (const obj of objectives) {
    const vc = candidate[obj.name];
    const vb = baseline[obj.name];
    if (vc <= 0 || vb <= 0) return null;
    const w = typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0 ? obj.weight : 1;
    const r = obj.direction === "higher" ? vc / vb : vb / vc;
    weightSum += w;
    logSum += w * Math.log(r);

    const rawPct = ((vc - vb) / Math.abs(vb)) * 100;
    const gainPct = (r - 1) * 100;
    perObjectiveRawPct[obj.name] = rawPct;
    perObjectiveGainPct[obj.name] = gainPct;

    if (typeof maxRegressionPercent === "number" && maxRegressionPercent > 0) {
      const regressionPct = (1 - r) * 100;
      if (regressionPct > maxRegressionPercent) {
        violatedFloors.push({ name: obj.name, regressionPct });
      }
    }
  }

  if (weightSum <= 0) return null;
  const ratio = Math.exp(logSum / weightSum);
  return {
    ratio,
    deltaPct: (ratio - 1) * 100,
    perObjectiveGainPct,
    perObjectiveRawPct,
    violatedFloors,
  };
}

export function findValidBaseline(
  candidates: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
): CandidatePoint | null {
  return candidates.find((c) => hasValidObjectives(c.values, objectives)) ?? null;
}

export function findGeoMeanBest(
  candidates: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
  maxRegressionPercent?: number | null,
): { baseline: CandidatePoint; best: CandidatePoint; score: GeoMeanScore } | null {
  const baseline = findValidBaseline(candidates, objectives);
  if (!baseline) return null;

  let best = baseline;
  let bestScore = computeGeoMeanScore(baseline.values, baseline.values, objectives, maxRegressionPercent);
  if (!bestScore) return null;

  for (const c of candidates) {
    const sc = computeGeoMeanScore(c.values, baseline.values, objectives, maxRegressionPercent);
    if (!sc || sc.violatedFloors.length > 0) continue;
    if (sc.ratio > bestScore.ratio) {
      best = c;
      bestScore = sc;
    }
  }
  return { baseline, best, score: bestScore };
}

function formatPercentValue(pct: number): string {
  const rounded = Number(pct.toFixed(2));
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(2)}%`;
}

/**
 * Propagate per-objective `minDeltaPercent` noise margins through the weighted
 * geometric mean in log-space quadrature:
 *   sigma_ln = sqrt(sum(((w_i / W) * ln(1 + minDelta_i / 100))^2))
 *   minDeltaPct = (exp(sigma_ln) - 1) * 100
 *
 * Properties:
 * - Exact identity for a single objective (`minDeltaPercent` unchanged).
 * - Blocks any single-objective noise spike <= its own `minDeltaPercent`.
 * - Respects objective weights and prevents one noisy metric from slapping its
 *   full margin onto the entire multi-objective geometric mean.
 */
export function computeGeoMeanMinDeltaPercent(objectives: readonly ObjectiveDef[]): number {
  let weightSum = 0;
  for (const obj of objectives) {
    const w = typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0 ? obj.weight : 1;
    weightSum += w;
  }
  if (weightSum <= 0) return 0;

  let variance = 0;
  for (const obj of objectives) {
    const deltaPct = typeof obj.minDeltaPercent === "number" && Number.isFinite(obj.minDeltaPercent) && obj.minDeltaPercent > 0
      ? obj.minDeltaPercent
      : 0;
    if (deltaPct <= 0) continue;
    const w = typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0 ? obj.weight : 1;
    const term = (w / weightSum) * Math.log(1 + deltaPct / 100);
    variance += term * term;
  }
  if (variance <= 0) return 0;
  return (Math.exp(Math.sqrt(variance)) - 1) * 100;
}

export type GeoMeanVerdict =
  | { status: "keep"; score: GeoMeanScore }
  | { status: "discard"; score: GeoMeanScore | null; reason: string };

export function classifyGeoMeanCandidate(
  candidate: Record<string, number>,
  existingKept: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
  maxRegressionPercent?: number | null,
  keepOnTie: boolean = false,
): GeoMeanVerdict {
  if (!hasValidObjectives(candidate, objectives)) {
    return { status: "discard", score: null, reason: "invalid or zero objective value" };
  }
  const bestSoFar = findGeoMeanBest(existingKept, objectives, maxRegressionPercent);
  if (!bestSoFar) {
    // First valid baseline!
    const selfScore = computeGeoMeanScore(candidate, candidate, objectives, null)!;
    return { status: "keep", score: selfScore };
  }
  const score = computeGeoMeanScore(candidate, bestSoFar.baseline.values, objectives, maxRegressionPercent);
  if (!score) {
    return { status: "discard", score: null, reason: "invalid objective ratio" };
  }
  if (score.violatedFloors.length > 0) {
    const desc = score.violatedFloors
      .map((f) => `${f.name} (-${f.regressionPct.toFixed(1)}%)`)
      .join(", ");
    return { status: "discard", score, reason: `exceeded max regression floor: ${desc}` };
  }
  const improvementPct = ((score.ratio / bestSoFar.score.ratio) - 1) * 100;
  const minDelta = computeGeoMeanMinDeltaPercent(objectives);
  if (score.ratio > bestSoFar.score.ratio && (minDelta <= 0 || improvementPct >= minDelta)) {
    return { status: "keep", score };
  }
  if (keepOnTie && Math.abs(improvementPct) < 1e-6) {
    return { status: "keep", score };
  }
  return {
    status: "discard",
    score,
    reason:
      improvementPct > 0
        ? `geo-mean gain +${improvementPct.toFixed(2)}% below effective min_delta_percent (${formatPercentValue(minDelta)})`
        : Math.abs(improvementPct) < 1e-6
          ? `geo-mean tied best (${bestSoFar.score.deltaPct >= 0 ? "+" : ""}${bestSoFar.score.deltaPct.toFixed(1)}%; pass keep_on_tie: true to keep)`
          : `geo-mean ${score.deltaPct >= 0 ? "+" : ""}${score.deltaPct.toFixed(1)}% did not beat best (${bestSoFar.score.deltaPct >= 0 ? "+" : ""}${bestSoFar.score.deltaPct.toFixed(1)}%)`,
  };
}

// ---------------------------------------------------------------------------
// Full Pareto frontier mode
// ---------------------------------------------------------------------------

export function dominates(
  a: Record<string, number>,
  b: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  let strictlyBetterOnOne = false;
  for (const obj of objectives) {
    const va = a[obj.name];
    const vb = b[obj.name];
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return false;
    if (!isAtLeastAsGood(va, vb, obj.direction)) return false;
    if (isStrictlyBetter(va, vb, obj.direction)) strictlyBetterOnOne = true;
  }
  return strictlyBetterOnOne;
}

function isExactTie(
  a: Record<string, number>,
  b: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  return objectives.every((o) => a[o.name] === b[o.name]);
}

function clearsNoiseMargin(
  candidate: Record<string, number>,
  existing: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  for (const obj of objectives) {
    const vc = candidate[obj.name];
    const ve = existing[obj.name];
    if (!Number.isFinite(vc) || !Number.isFinite(ve)) continue;
    if (!isStrictlyBetter(vc, ve, obj.direction)) continue;
    const minPct = obj.minDeltaPercent ?? 0;
    if (minPct <= 0 || ve === 0) return true;
    const relPct = (Math.abs(vc - ve) / Math.abs(ve)) * 100;
    if (relPct >= minPct) return true;
  }
  return false;
}

export type CandidateVerdict =
  | { status: "keep"; dominatedRuns: number[] }
  | { status: "discard"; dominatedBy: number[]; isTie: boolean; reason: string };

export function classifyCandidate(
  candidate: Record<string, number>,
  currentFrontier: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
  keepOnTie: boolean = false,
): CandidateVerdict {
  if (!hasValidObjectives(candidate, objectives)) {
    return { status: "discard", dominatedBy: [], isTie: false, reason: "invalid or zero objective value" };
  }

  const dominatedBy: number[] = [];
  for (const existing of currentFrontier) {
    if (dominates(existing.values, candidate, objectives)) {
      dominatedBy.push(existing.run);
    }
  }
  if (dominatedBy.length > 0) {
    const runs = dominatedBy.map((n) => `#${n}`).join(", ");
    return {
      status: "discard",
      dominatedBy,
      isTie: false,
      reason: `dominated by frontier run${dominatedBy.length > 1 ? "s" : ""} ${runs}`,
    };
  }

  if (!keepOnTie) {
    const tied = currentFrontier.filter((e) => isExactTie(e.values, candidate, objectives));
    if (tied.length > 0) {
      const runs = tied.map((t) => `#${t.run}`).join(", ");
      return {
        status: "discard",
        dominatedBy: tied.map((t) => t.run),
        isTie: true,
        reason: `exact tie with frontier run${tied.length > 1 ? "s" : ""} ${runs} (pass keep_on_tie: true to keep)`,
      };
    }
    const hasNoiseMargin = objectives.some((o) => (o.minDeltaPercent ?? 0) > 0);
    if (hasNoiseMargin && currentFrontier.length > 0) {
      const withinNoiseOf = currentFrontier.filter(
        (e) => !clearsNoiseMargin(candidate, e.values, objectives),
      );
      if (withinNoiseOf.length > 0) {
        const runs = withinNoiseOf.map((w) => `#${w.run}`).join(", ");
        return {
          status: "discard",
          dominatedBy: withinNoiseOf.map((w) => w.run),
          isTie: true,
          reason: `within min_delta_percent noise margin of frontier run${withinNoiseOf.length > 1 ? "s" : ""} ${runs}`,
        };
      }
    }
  }

  const dominatedRuns = currentFrontier
    .filter((existing) => dominates(candidate, existing.values, objectives))
    .map((existing) => existing.run);
  return { status: "keep", dominatedRuns };
}

export function computeParetoFrontier(
  candidates: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
): ParetoFrontier {
  let frontier: CandidatePoint[] = [];

  for (const c of candidates) {
    if (!hasValidObjectives(c.values, objectives)) continue;
    const verdict = classifyCandidate(c.values, frontier, objectives, false);
    if (verdict.status === "keep") {
      const pruned = new Set(verdict.dominatedRuns);
      frontier = [...frontier.filter((f) => !pruned.has(f.run)), c];
    }
  }

  const champions: Record<string, CandidatePoint> = {};
  for (const obj of objectives) {
    let best: CandidatePoint | null = null;
    for (const pt of frontier) {
      if (!best || isStrictlyBetter(pt.values[obj.name], best.values[obj.name], obj.direction)) {
        best = pt;
      }
    }
    if (best) champions[obj.name] = best;
  }

  return { objectives: [...objectives], frontier, champions };
}

export function findCrossoverPair(pf: ParetoFrontier): CrossoverSuggestion | null {
  const entries = Object.entries(pf.champions);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [objA, candA] = entries[i];
      const [objB, candB] = entries[j];
      if (candA.run !== candB.run) {
        return {
          left: candA,
          leftObjective: objA,
          right: candB,
          rightObjective: objB,
        };
      }
    }
  }
  return null;
}
