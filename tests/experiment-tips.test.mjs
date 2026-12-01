import test from "node:test";
import assert from "node:assert/strict";
import { selectExperimentTips } from "../extensions/pi-autoresearch/tips.ts";

test("selectExperimentTips stays silent for fast healthy runs", () => {
  const tips = selectExperimentTips({
    status: "keep",
    segmentCount: 3,
    durationSeconds: 45,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.deepEqual(tips, []);
});

test("selectExperimentTips throttles slow-run tip (1st and every 3rd) and respects timeGoalSeconds", () => {
  const first = selectExperimentTips({
    status: "keep",
    segmentCount: 1,
    durationSeconds: 360,
    slowRunCount: 1,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: false,
    longestPole: "build (4m 10s)",
  });
  assert.equal(first.length, 1);
  assert.match(first[0], /Slow run \(6\.0m > 5m target\)/);
  assert.match(first[0], /experimentTimeGoalSeconds/);
  assert.match(first[0], /Longest pole: build \(4m 10s\)/);
  assert.match(first[0], /TIMING start <stage>/);

  const second = selectExperimentTips({
    status: "keep",
    segmentCount: 2,
    durationSeconds: 360,
    slowRunCount: 2,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.deepEqual(second, []);

  const third = selectExperimentTips({
    status: "keep",
    segmentCount: 3,
    durationSeconds: 720,
    timeGoalSeconds: 600,
    slowRunCount: 3,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.equal(third.length, 1);
  assert.match(third[0], /Slow run \(12\.0m > 10m target\)/);
});

test("selectExperimentTips emits situational discard-revisit tip only on keep with prior discards", () => {
  const onKeep = selectExperimentTips({
    status: "keep",
    segmentCount: 4,
    durationSeconds: 20,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    hasPriorDiscards: true,
    limitReached: false,
  });
  assert.equal(onKeep.length, 1);
  assert.match(onKeep[0], /invalidates a prior discard's assumption/);

  const onDiscard = selectExperimentTips({
    status: "discard",
    segmentCount: 4,
    durationSeconds: 20,
    consecutiveNonKeep: 1,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    hasPriorDiscards: true,
    limitReached: false,
  });
  assert.deepEqual(onDiscard, []);
});

test("selectExperimentTips flags secondary regressions >=5% on keep and repeated crashes", () => {
  const reg = selectExperimentTips({
    status: "keep",
    segmentCount: 4,
    durationSeconds: 20,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    secondaryRegressions: [{ name: "ttft_ms", deltaPct: 18.4 }],
  });
  assert.equal(reg.length, 1);
  assert.match(reg[0], /ttft_ms \(\+18\.4%\)/);

  const crashes = selectExperimentTips({
    status: "crash",
    segmentCount: 4,
    durationSeconds: 20,
    consecutiveNonKeep: 2,
    consecutiveCrashes: 2,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    hasIdeas: true,
    fullOutputPath: "/tmp/last-run.log",
  });
  assert.equal(crashes.length, 2);
  assert.match(crashes[0], /Read `\/tmp\/last-run\.log`/);
  assert.match(crashes[1], /reading `\.auto\/ideas\.md`/);
});

test("selectExperimentTips emits safe revert + learnings tip only at 5+ non-keep streak", () => {
  const tips = selectExperimentTips({
    status: "discard",
    segmentCount: 6,
    durationSeconds: 30,
    consecutiveNonKeep: 5,
    lastGoodSha: "deadbee",
    hasCustomTimingSpans: true,
  });
  assert.equal(tips.length, 1);
  assert.match(tips[0], /5 consecutive non-keep runs/);
  assert.match(tips[0], /\.auto\/ideas\.md/);
  assert.match(tips[0], /prev_learning/);
  assert.match(tips[0], /deadbee/);
  assert.match(tips[0], /git reset -q HEAD/);
  assert.match(tips[0], /git checkout -- \./);
});

test("selectExperimentTips emits periodic anti-overfitting reminder every 10th run", () => {
  const run9 = selectExperimentTips({
    status: "keep",
    segmentCount: 9,
    durationSeconds: 30,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.deepEqual(run9, []);

  const run10 = selectExperimentTips({
    status: "keep",
    segmentCount: 10,
    durationSeconds: 30,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.equal(run10.length, 1);
  assert.match(run10[0], /do not overfit to the benchmark/);
});
