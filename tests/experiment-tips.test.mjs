import test from "node:test";
import assert from "node:assert/strict";
import { buildExperimentTips } from "../extensions/pi-autoresearch/index.ts";

test("buildExperimentTips stays silent for fast healthy runs", () => {
  const tips = buildExperimentTips({
    durationSeconds: 45,
    consecutiveNonKeep: 1,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: false,
  });
  assert.deepEqual(tips, []);
});

test("buildExperimentTips suggests reading/maintaining .auto/ideas.md after 2 consecutive non-keep runs", () => {
  const withIdeas = buildExperimentTips({
    durationSeconds: 45,
    consecutiveNonKeep: 2,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    hasIdeas: true,
  });
  assert.equal(withIdeas.length, 1);
  assert.match(withIdeas[0], /reading `\.auto\/ideas\.md`/);

  const withoutIdeas = buildExperimentTips({
    durationSeconds: 45,
    consecutiveNonKeep: 3,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
    hasIdeas: false,
  });
  assert.equal(withoutIdeas.length, 1);
  assert.match(withoutIdeas[0], /maintaining `\.auto\/ideas\.md`/);
});

test("buildExperimentTips coaches slow runs (>5m) with longest pole and TIMING marker suggestion", () => {
  const tips = buildExperimentTips({
    durationSeconds: 360,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: false,
    longestPole: "build (4m 10s)",
  });
  assert.equal(tips.length, 1);
  assert.match(tips[0], /Slow run \(6\.0m > 5m target\)/);
  assert.match(tips[0], /Longest pole: build \(4m 10s\)/);
  assert.match(tips[0], /experimentTimeGoalSeconds/);
  assert.match(tips[0], /TIMING start <stage>/);
});

test("buildExperimentTips respects custom timeGoalSeconds from config", () => {
  const ok = buildExperimentTips({
    durationSeconds: 500,
    timeGoalSeconds: 600,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.deepEqual(ok, []);

  const slow = buildExperimentTips({
    durationSeconds: 720,
    timeGoalSeconds: 600,
    consecutiveNonKeep: 0,
    lastGoodSha: "abc1234",
    hasCustomTimingSpans: true,
  });
  assert.equal(slow.length, 1);
  assert.match(slow[0], /Slow run \(12\.0m > 10m target\)/);
});

test("buildExperimentTips coaches 5+ consecutive non-keep runs with learning capture + safe revert command", () => {
  const tips = buildExperimentTips({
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
  assert.match(tips[0], /git checkout -- \./);
});
