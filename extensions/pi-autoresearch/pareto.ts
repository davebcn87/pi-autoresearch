/**
 * Prototype multi-objective Pareto frontier engine over `.auto/log.jsonl` runs.
 *
 * Pure and dependency-free so `projection.ts`, `run_experiment`, TUI widgets,
 * and `tips.ts` can all share one exact dominance definition.
 */

export type Direction = "lower" | "higher";

export interface ObjectiveDef {
  name: string;
  unit?: string;
  direction: Direction;
  /** Optional minimum relative improvement (%) to prevent noise-driven frontier bloat. */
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

export const FRONTIER_BRANCH_PREFIX = "autoresearch/frontier/run-";

export function frontierBranchName(run: number): string {
  return `${FRONTIER_BRANCH_PREFIX}${run}`;
}

export interface CrossoverSuggestion {
  left: CandidatePoint;
  leftObjective: string;
  right: CandidatePoint;
  rightObjective: string;
}

function isStrictlyBetter(a: number, b: number, dir: Direction): boolean {
  return dir === "lower" ? a < b : a > b;
}

function isAtLeastAsGood(a: number, b: number, dir: Direction): boolean {
  return dir === "lower" ? a <= b : a >= b;
}

/**
 * Returns true iff candidate `a` Pareto-dominates `b`:
 * `a` is at least as good as `b` on every objective and strictly better on at least one.
 */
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

function hasAllObjectives(values: Record<string, number>, objectives: readonly ObjectiveDef[]): boolean {
  return objectives.every((o) => Number.isFinite(values[o.name]));
}

function isExactTie(
  a: Record<string, number>,
  b: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  return objectives.every((o) => a[o.name] === b[o.name]);
}

export type CandidateVerdict =
  | { status: "keep"; dominatedRuns: number[] }
  | { status: "discard"; dominatedBy: number[]; isTie: boolean };

/**
 * Decide whether a new candidate advances the current Pareto frontier.
 * - Dominated by any existing frontier point -> `discard`
 * - Exact tie on all objectives with an existing frontier point -> `discard` (unless `keepOnTie`)
 * - Otherwise -> `keep`, returning any existing frontier runs now dominated by it.
 */
function clearsNoiseMargin(
  candidate: Record<string, number>,
  existing: Record<string, number>,
  objectives: readonly ObjectiveDef[],
): boolean {
  // True if candidate improves at least one objective beyond its minDeltaPercent threshold
  // (when all minDeltaPercent are 0/undefined, any strict improvement qualifies).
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

export function classifyCandidate(
  candidate: Record<string, number>,
  currentFrontier: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
  keepOnTie: boolean = false,
): CandidateVerdict {
  if (!hasAllObjectives(candidate, objectives)) {
    return { status: "discard", dominatedBy: [], isTie: false };
  }

  const dominatedBy: number[] = [];
  for (const existing of currentFrontier) {
    if (dominates(existing.values, candidate, objectives)) {
      dominatedBy.push(existing.run);
    }
  }
  if (dominatedBy.length > 0) {
    return { status: "discard", dominatedBy, isTie: false };
  }

  if (!keepOnTie) {
    const tied = currentFrontier.filter((e) => isExactTie(e.values, candidate, objectives));
    if (tied.length > 0) {
      return { status: "discard", dominatedBy: tied.map((t) => t.run), isTie: true };
    }
    // Epsilon-dominance noise guard: if minDeltaPercent is configured on objectives,
    // reject a new point that sits within the noise band of an existing frontier point.
    const hasNoiseMargin = objectives.some((o) => (o.minDeltaPercent ?? 0) > 0);
    if (hasNoiseMargin && currentFrontier.length > 0) {
      const withinNoiseOf = currentFrontier.filter(
        (e) => !clearsNoiseMargin(candidate, e.values, objectives),
      );
      if (withinNoiseOf.length > 0) {
        return { status: "discard", dominatedBy: withinNoiseOf.map((w) => w.run), isTie: true };
      }
    }
  }

  const dominatedRuns = currentFrontier
    .filter((existing) => dominates(candidate, existing.values, objectives))
    .map((existing) => existing.run);
  return { status: "keep", dominatedRuns };
}

/** Fold an ordered sequence of valid candidates into the exact Pareto frontier. */
export function computeParetoFrontier(
  candidates: readonly CandidatePoint[],
  objectives: readonly ObjectiveDef[],
): ParetoFrontier {
  let frontier: CandidatePoint[] = [];

  for (const c of candidates) {
    if (!hasAllObjectives(c.values, objectives)) continue;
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

/**
 * Find two distinct frontier champions that each lead a different objective —
 * prime candidates for GEPA-style reflective crossover via `git diff`.
 */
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
