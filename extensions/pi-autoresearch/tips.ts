/**
 * Situational, throttled coaching tip system for `experiment_run`.
 *
 * Centralizes every post-run tip in one pure module so tips never duplicate
 * each other, never spam on every run, and stay easy to test in isolation.
 */

import { AUTO_DIR } from "./paths.ts";
import { frontierBranchName, type CrossoverSuggestion } from "./pareto.ts";

export const DEFAULT_TIME_GOAL_SECONDS = 300; // 5 minutes
export const REVERT_STREAK_THRESHOLD = 5;

export interface SecondaryRegression {
  name: string;
  deltaPct: number;
}

export interface TipContext {
  status: "keep" | "discard" | "crash" | "checks_failed";
  segmentCount: number;
  durationSeconds: number;
  timeGoalSeconds?: number;
  slowRunCount?: number;
  consecutiveNonKeep: number;
  consecutiveCrashes?: number;
  lastGoodSha: string;
  hasCustomTimingSpans: boolean;
  hasIdeas?: boolean;
  hasPriorDiscards?: boolean;
  limitReached?: boolean;
  longestPole?: string;
  fullOutputPath?: string;
  checksLogPath?: string;
  secondaryRegressions?: SecondaryRegression[];
  crossover?: CrossoverSuggestion | null;
  missingParams?: string[];
}

export function buildSafeRevertCommand(autoDir: string = AUTO_DIR): string {
  return `git reset -q HEAD -- . ':(exclude,glob)**/${autoDir}' ':(exclude,glob)**/${autoDir}/**' && git checkout -- . ':(exclude,glob)**/${autoDir}' ':(exclude,glob)**/${autoDir}/**' && git clean -fd -e '${autoDir}' -e '**/${autoDir}/**'`;
}

export function selectExperimentTips(ctx: TipContext): string[] {
  const tips: string[] = [];
  const goalSecs =
    typeof ctx.timeGoalSeconds === "number" && ctx.timeGoalSeconds > 0
      ? ctx.timeGoalSeconds
      : DEFAULT_TIME_GOAL_SECONDS;

  // 1. Slow-run coaching (throttled: 1st slow run, then every 3rd)
  const slowCount = ctx.slowRunCount ?? 1;
  if (ctx.durationSeconds > goalSecs && (slowCount <= 1 || slowCount % 3 === 0)) {
    const mins = (ctx.durationSeconds / 60).toFixed(1);
    const goalMins = (goalSecs / 60).toFixed(goalSecs % 60 === 0 ? 0 : 1);
    const poleNote = ctx.longestPole ? ` Longest pole: ${ctx.longestPole}.` : "";
    const markerNote = ctx.hasCustomTimingSpans
      ? ""
      : " Consider adding `TIMING start <stage>` / `TIMING end <stage>` markers in `.auto/measure.sh` to pinpoint where time goes.";
    tips.push(
      `⏱️ Slow run (${mins}m > ${goalMins}m target): optimize \`.auto/measure.sh\` to reach benchmarkable signal faster (or raise \`experimentTimeGoalSeconds\` in \`.auto/config.json\`).${poleNote}${markerNote}`
    );
  }

  // 2. Situational discard-revisit tip on a new keep (only when prior discards exist & loop continues)
  if (ctx.status === "keep" && ctx.hasPriorDiscards && !ctx.limitReached) {
    tips.push(
      "↻ New keep: if this discovery invalidates a prior discard's assumption, weigh a targeted retry (pass `revisits_run`); otherwise move on without reviving unchanged discards."
    );
  }

  // 2b. Pareto frontier crossover suggestion (when 2+ distinct specialists exist)
  if (ctx.crossover && !ctx.limitReached) {
    const bA = frontierBranchName(ctx.crossover.left.run);
    const bB = frontierBranchName(ctx.crossover.right.run);
    tips.push(
      `🧬 Pareto frontier specialists: #${ctx.crossover.left.run} (best ${ctx.crossover.leftObjective}, branch \`${bA}\`) & #${ctx.crossover.right.run} (best ${ctx.crossover.rightObjective}, branch \`${bB}\`) — run \`git diff ${bA}..${bB}\` to combine both wins.`
    );
  }

  // 3. Secondary metric tradeoff alert on keep (>=5% worse vs baseline)
  if (ctx.status === "keep" && ctx.secondaryRegressions && ctx.secondaryRegressions.length > 0) {
    const list = ctx.secondaryRegressions
      .map((r) => `${r.name} (${r.deltaPct > 0 ? "+" : ""}${r.deltaPct.toFixed(1)}%)`)
      .join(", ");
    tips.push(`⚖️ Secondary tradeoff on keep: ${list} regressed >=5% vs baseline — verify this tradeoff is acceptable.`);
  }

  // 4. Repeated crashes / check failures -> point directly at the full log file
  if ((ctx.consecutiveCrashes ?? 0) >= 2) {
    const logRef = ctx.checksLogPath ?? ctx.fullOutputPath;
    const logHint = logRef ? ` Read \`${logRef}\` directly instead of guessing.` : "";
    tips.push(`🔎 ${ctx.consecutiveCrashes} consecutive crashes/check failures.${logHint}`);
  }

  // 5. 2–4 consecutive non-keep runs -> consult or maintain .auto/ideas.md
  if (ctx.consecutiveNonKeep >= 2 && ctx.consecutiveNonKeep < REVERT_STREAK_THRESHOLD) {
    if (ctx.hasIdeas) {
      tips.push(
        `💡 ${ctx.consecutiveNonKeep} consecutive non-keep runs (uncommitted tree vs ${ctx.lastGoodSha}): consider reading \`.auto/ideas.md\` for fresh directions and pruning/updating it with what you just learned.`
      );
    } else {
      tips.push(
        `💡 ${ctx.consecutiveNonKeep} consecutive non-keep runs (uncommitted tree vs ${ctx.lastGoodSha}): consider maintaining \`.auto/ideas.md\` with hypotheses and dead-ends so you don't repeat work.`
      );
    }
  }

  // 6. 5+ consecutive non-keep runs -> capture learnings + safe revert command
  if (ctx.consecutiveNonKeep >= REVERT_STREAK_THRESHOLD) {
    const revertCmd = buildSafeRevertCommand();
    tips.push(
      `🧭 ${ctx.consecutiveNonKeep} consecutive non-keep runs: capture what you learned first (append a short note to \`.auto/ideas.md\` or pass \`prev_learning\` on your next \`experiment_run\`), then consider resetting to last known good (${ctx.lastGoodSha}) with:\n   ${revertCmd}`
    );
  }

  // 7. Periodic anti-overfitting check (every 10th experiment)
  if (ctx.segmentCount > 0 && ctx.segmentCount % 10 === 0 && !ctx.limitReached) {
    tips.push(
      `🎯 Periodic check (#${ctx.segmentCount}): remember — do not overfit to the benchmark. Favor general, principled improvements that help real workloads over benchmark-specific shortcuts.`
    );
  }

  // 8. Throttled optional-params hint (runs 1–2 or every 5th run)
  if (
    ctx.missingParams &&
    ctx.missingParams.length > 0 &&
    (ctx.segmentCount <= 2 || ctx.segmentCount % 5 === 0)
  ) {
    tips.push(
      `💡 Tip: optional experiment_run params ${ctx.missingParams.join(", ")} (plus keep_on_tie, revisits_run, asi) preserve structured learnings across reverts & compactions.`
    );
  }

  return tips;
}
