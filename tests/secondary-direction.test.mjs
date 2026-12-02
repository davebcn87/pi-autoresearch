import test from "node:test";
import assert from "node:assert/strict";
import { resolveSecondaryDirection } from "../extensions/pi-autoresearch/index.ts";

test("resolveSecondaryDirection respects explicit direction", () => {
  assert.equal(
    resolveSecondaryDirection({ name: "c1_tps", unit: "", direction: "lower" }, "higher"),
    "lower"
  );
  assert.equal(
    resolveSecondaryDirection({ name: "ttft_ms", unit: "ms", direction: "higher" }, "lower"),
    "higher"
  );
});

test("resolveSecondaryDirection infers higher-is-better and lower-is-better from names/units", () => {
  assert.equal(resolveSecondaryDirection({ name: "c4_agg_tps", unit: "" }, "lower"), "higher");
  assert.equal(resolveSecondaryDirection({ name: "prefill_tok_s", unit: "" }, "lower"), "higher");
  assert.equal(resolveSecondaryDirection({ name: "accept_rate", unit: "" }, "lower"), "higher");
  assert.equal(resolveSecondaryDirection({ name: "ttft_ms", unit: "ms" }, "higher"), "lower");
  assert.equal(resolveSecondaryDirection({ name: "itl_ms", unit: "ms" }, "higher"), "lower");
  assert.equal(resolveSecondaryDirection({ name: "peak_vram_mb", unit: "mb" }, "higher"), "lower");
  assert.equal(resolveSecondaryDirection({ name: "compile_µs", unit: "µs" }, "higher"), "lower");
});

test("resolveSecondaryDirection falls back to primary direction for ambiguous names", () => {
  assert.equal(resolveSecondaryDirection({ name: "custom_metric", unit: "" }, "higher"), "higher");
  assert.equal(resolveSecondaryDirection({ name: "custom_metric", unit: "" }, "lower"), "lower");
});

test("resolveSecondaryDirection reads the unit suffix when the extension has inferred the unit from it", () => {
  for (const [name, unit] of [["total_ms", "ms"], ["p99_ms", "ms"], ["build_s", "s"], ["startup_sec", "s"], ["bundle_kb", "kb"], ["heap_mb", "mb"]]) {
    assert.equal(resolveSecondaryDirection({ name, unit }, "higher"), "lower", name);
  }
});
