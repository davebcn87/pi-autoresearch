import test from "node:test";
import assert from "node:assert/strict";
import { projectLog } from "../extensions/pi-autoresearch/projection.ts";

test("projectLog derives baseline, best, secondary directions/deltas, and learnings from log.jsonl", () => {
  const lines = [
    JSON.stringify({
      type: "config",
      name: "GB300 TPS",
      metricName: "c1_tps",
      metricUnit: "tok/s",
      bestDirection: "higher",
    }),
    JSON.stringify({
      run: 1,
      commit: "aaa1111",
      metric: 400,
      metrics: { c4_agg_tps: 600, ttft_ms: 120 },
      status: "keep",
      description: "baseline",
      timestamp: 1000,
      segment: 0,
      asi: { hypothesis: "measure baseline" },
    }),
    JSON.stringify({
      run: 2,
      commit: "aaa1111",
      metric: 390,
      metrics: { c4_agg_tps: 580, ttft_ms: 130 },
      status: "discard",
      description: "slower variant",
      timestamp: 2000,
      segment: 0,
      asi: { hypothesis: "try smaller tile", learning: "smaller tile starved tensor cores" },
    }),
    JSON.stringify({
      run: 3,
      commit: "bbb2222",
      metric: 440,
      metrics: { c4_agg_tps: 720, ttft_ms: 90 },
      status: "keep",
      description: "fused kernel",
      timestamp: 3000,
      segment: 0,
      asi: { hypothesis: "fuse norm+rope", learning: "saved 12% launch overhead" },
    }),
  ].join("\n");

  const view = projectLog(lines);
  assert.equal(view.name, "GB300 TPS");
  assert.deepEqual(view.primary, { name: "c1_tps", unit: "tok/s", direction: "higher" });
  assert.deepEqual(view.counts, { total: 3, keep: 2, discard: 1, crash: 0, checks_failed: 0 });
  assert.equal(view.baseline?.metric, 400);
  assert.equal(view.best?.metric, 440);
  assert.equal(Math.round(view.best?.deltaPct ?? 0), 10);

  const c4 = view.secondary.find((s) => s.name === "c4_agg_tps");
  assert.equal(c4?.direction, "higher");
  assert.equal(c4?.better, true);
  assert.equal(Math.round(c4?.deltaPct ?? 0), 20);

  const ttft = view.secondary.find((s) => s.name === "ttft_ms");
  assert.equal(ttft?.direction, "lower");
  assert.equal(ttft?.better, true);
  assert.equal(Math.round(ttft?.deltaPct ?? 0), -25);

  assert.equal(view.learnings.length, 3);
  assert.equal(view.learnings[1].learning, "smaller tile starved tensor cores");
});
