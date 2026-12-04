import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { projectObjectives } from "../extensions/pi-autoresearch/projection.ts";
import { dashboardView } from "../extensions/pi-autoresearch/index.ts";

const objectives = [
  { name: "snapshot_ms", unit: "ms", direction: "lower" },
  { name: "press_ms", unit: "ms", direction: "lower" },
  { name: "settle_ms", unit: "ms", direction: "lower" },
];

function logOf(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

const multiObjectiveLog = logOf([
  { type: "config", name: "Latency", metricName: "snapshot_ms", metricUnit: "ms", bestDirection: "lower", objectives },
  { run: 1, commit: "a", metric: 100, metrics: { press_ms: 400, settle_ms: 2000, cold_ms: 500, spawns: 0 }, status: "keep" },
  { run: 2, commit: "b", metric: 60, metrics: { press_ms: 380, settle_ms: 1900, cold_ms: 450, spawns: 0 }, status: "keep" },
  { run: 3, commit: "c", metric: 0, metrics: {}, status: "crash" },
  { run: 4, commit: "d", metric: 90, metrics: { press_ms: 200, settle_ms: 1000, cold_ms: 400, spawns: 1 }, status: "keep" },
  { run: 5, commit: "e", metric: 50, metrics: { press_ms: 390, settle_ms: 1990, cold_ms: 300, spawns: 0 }, status: "discard" },
]);

function sessionDir(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-dashboard-view-"));
  if (config) {
    fs.mkdirSync(path.join(dir, ".auto"));
    fs.writeFileSync(path.join(dir, ".auto", "config.json"), JSON.stringify(config));
  }
  return dir;
}

test("dashboard view shows every metric at the knee run, so all numbers were measured together", () => {
  const { objectives: view } = dashboardView(sessionDir(null), multiObjectiveLog);
  assert.equal(view.strategy, "geomean");
  assert.equal(view.baselineRun, 1);
  assert.equal(view.kneeRun, 4);
  assert.ok(view.kneeDeltaPct > 0);
  assert.deepEqual(view.objectives.map((o) => [o.name, o.baseline, o.value, o.weight]), [
    ["snapshot_ms", 100, 90, 1],
    ["press_ms", 400, 200, 1],
    ["settle_ms", 2000, 1000, 1],
  ]);
  assert.equal(view.objectives[1].deltaPct, -50);
  assert.equal(view.objectives[1].better, true);
  const cold = view.monitors.find((m) => m.name === "cold_ms");
  assert.deepEqual([cold.baseline, cold.value, cold.direction, cold.weight], [500, 400, "lower", 0]);
  const spawns = view.monitors.find((m) => m.name === "spawns");
  assert.equal(spawns.deltaPct, null, "a zero baseline has no percentage change");
});

test("dashboard view keeps the weights logged with the objectives, so its knee matches the live session", () => {
  const weighted = [{ name: "a", unit: "", direction: "lower", weight: 4 }, { name: "b", unit: "", direction: "lower", weight: 1 }];
  const log = logOf([
    { type: "config", metricName: "a", bestDirection: "lower", objectives: weighted },
    { run: 1, commit: "x", metric: 100, metrics: { b: 100 }, status: "keep" },
    { run: 2, commit: "y", metric: 50, metrics: { b: 150 }, status: "keep" },
    { run: 3, commit: "z", metric: 90, metrics: { b: 60 }, status: "keep" },
  ]);
  const { objectives: view } = dashboardView(sessionDir(null), log);
  assert.deepEqual(view.objectives.map((o) => o.weight), [4, 1]);
  assert.equal(view.kneeRun, 2);
});

test("dashboard view applies .auto/config.json weights and strategy like the TUI does", () => {
  const dir = sessionDir({ selectionStrategy: "pareto", objectiveWeights: { snapshot_ms: 1, press_ms: 1, settle_ms: 2, cold_ms: 0 } });
  const { objectives: view } = dashboardView(dir, multiObjectiveLog);
  assert.equal(view.strategy, "pareto");
  assert.deepEqual(view.objectives.map((o) => [o.name, o.weight]), [["snapshot_ms", 1], ["press_ms", 1], ["settle_ms", 2]]);
  assert.deepEqual(view.frontierRuns, [2, 4]);
});

test("a metric whose weight drops to zero leaves the objectives and is shown as a monitor", () => {
  const dir = sessionDir({ objectiveWeights: { snapshot_ms: 1, press_ms: 1, settle_ms: 0 } });
  const { objectives: view } = dashboardView(dir, multiObjectiveLog);
  assert.deepEqual(view.objectives.map((o) => o.name), ["snapshot_ms", "press_ms"]);
  assert.ok(view.monitors.some((m) => m.name === "settle_ms"));
});

test("single-metric sessions have no objectives view, even when they log secondary metrics", () => {
  const log = logOf([
    { type: "config", name: "Speed", metricName: "total_ms", metricUnit: "ms", bestDirection: "lower" },
    { run: 1, commit: "a", metric: 10, metrics: { cold_ms: 5 }, status: "keep" },
  ]);
  assert.deepEqual(dashboardView(sessionDir(null), log), { objectives: null });
  assert.equal(projectObjectives({
    results: [], currentSegment: 0, metricName: "m", metricUnit: "", bestDirection: "lower",
    objectives: [objectives[0]], secondaryMetrics: [], selectionStrategy: "geomean", maxRegressionPercent: null,
  }), null);
});

function dashboard() {
  const html = fs.readFileSync(new URL("../assets/template.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace("    initializePage();", "");
  const node = () => ({ textContent: "", style: {}, children: [], appendChild(child) { this.children.push(child); } });
  const nodes = new Map();
  const document = {
    createElement: node,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
  };
  const context = vm.createContext({ document });
  vm.runInContext(script + ";globalThis.api = { parseAutoresearchText, applyParsedData, applyObjectivesView, isMultiObjective, objectiveTrends, shareShownObjectives, shareObjectiveDeltaText, metricSeries, percentChange, chartLeftMargin, formatValue, session };", context);
  return context.api;
}

/** Values from the vm realm compared as plain JSON, since arrays from another realm never deep-equal ours. */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadedDashboard(log, view) {
  const api = dashboard();
  const parsed = api.parseAutoresearchText(log);
  api.applyParsedData(parsed.config, parsed.runs);
  api.applyObjectivesView(view);
  return api;
}

test("browser charts objectives over kept runs only, leaving crashes and discards out of the lines", () => {
  const view = dashboardView(sessionDir(null), multiObjectiveLog);
  const api = loadedDashboard(multiObjectiveLog, view);
  assert.equal(api.isMultiObjective(), true);
  assert.equal(api.session.bestRunIndex, 3, "the knee row is highlighted");
  const [snapshot] = api.objectiveTrends(api.session.objectives.objectives);
  assert.deepEqual(plain(snapshot.points.map((p) => [p.runIndex, Math.round(p.pct)])), [[0, 0], [1, -40], [3, -10]]);
});

test("share image shows the three heaviest objectives and arrows that follow the change", () => {
  const view = { objectives: { strategy: "geomean", kneeRun: 1, kneeDeltaPct: 5, frontierRuns: [], monitors: [], objectives: [
    { name: "a", weight: 1, deltaPct: -10 },
    { name: "b", weight: 3, deltaPct: 12.34 },
    { name: "c", weight: 1, deltaPct: null },
    { name: "d", weight: 2, deltaPct: 0 },
  ] } };
  const api = loadedDashboard(multiObjectiveLog, view);
  assert.deepEqual(plain(api.shareShownObjectives().map((o) => o.name)), ["b", "d", "a"]);
  assert.equal(api.shareObjectiveDeltaText(view.objectives.objectives[1]), "\u219112.3%");
  assert.equal(api.shareObjectiveDeltaText(view.objectives.objectives[0]), "\u219310.0%");
  assert.equal(api.shareObjectiveDeltaText(view.objectives.objectives[2]), "—");
});

test("browser stays in single-metric mode when the view has no objectives", () => {
  const log = logOf([
    { type: "config", metricName: "total_ms", metricUnit: "ms", bestDirection: "lower" },
    { run: 1, metric: 10, metrics: { cold_ms: 5 }, status: "keep" },
    { run: 2, metric: 8, metrics: { cold_ms: 6 }, status: "keep" },
  ]);
  const api = loadedDashboard(log, { objectives: null });
  assert.equal(api.isMultiObjective(), false);
  assert.equal(api.session.bestRunIndex, 1);
});

test("browser keeps the objective history across a settings change that does not start a new baseline", () => {
  const log = multiObjectiveLog + logOf([
    { type: "config", name: "Latency", metricName: "snapshot_ms", metricUnit: "ms", bestDirection: "lower", objectives, selectionStrategy: "pareto", resetBaseline: false },
  ]);
  const view = dashboardView(sessionDir(null), log);
  const api = loadedDashboard(log, view);
  assert.equal(api.session.config.segment, 0);
  const [snapshot] = api.objectiveTrends(api.session.objectives.objectives);
  assert.equal(snapshot.points.length, 3);
});

test("browser treats ignore entries as annotations: no extra row, knee row aligned, ignored run left out of the lines", () => {
  const log = logOf([
    { type: "config", metricName: "snapshot_ms", metricUnit: "ms", bestDirection: "lower", objectives },
    { run: 1, commit: "a", metric: 100, metrics: { press_ms: 400, settle_ms: 2000 }, status: "keep" },
    { run: 2, commit: "b", metric: 10, metrics: { press_ms: 40, settle_ms: 200 }, status: "keep" },
    { type: "ignore", run: 2, reason: "broken harness" },
    { run: 3, commit: "c", metric: 80, metrics: { press_ms: 300, settle_ms: 1500 }, status: "keep" },
  ]);
  const view = dashboardView(sessionDir(null), log);
  assert.equal(view.objectives.kneeRun, 3);
  const api = loadedDashboard(log, view);
  assert.equal(api.session.runs.length, 3);
  assert.equal(api.session.runs[api.session.bestRunIndex].run, 3);
  const [snapshot] = api.objectiveTrends(api.session.objectives.objectives);
  assert.deepEqual(plain(snapshot.points.map((p) => p.runIndex)), [0, 2]);
});

test("browser treats a zero in a non-primary metric as a measurement, not a failure", () => {
  const api = loadedDashboard(multiObjectiveLog, dashboardView(sessionDir(null), multiObjectiveLog));
  const spawns = api.metricSeries({ name: "spawns", unit: "", direction: "lower", baseline: 0 });
  assert.equal(spawns.hasValue(spawns.valueOf(api.session.runs[0])), true);
  assert.equal(api.percentChange(0, 10), -100);
  assert.equal(api.percentChange(5, 0), null);
});

test("chart's left margin grows to fit tick labels of 1000 and above, and stays put below that", () => {
  const api = dashboard();
  const monospaceInk = { measureText: (text) => ({ actualBoundingBoxLeft: text.length * 6 - 1 }) };
  const ms = (tick) => api.formatValue(tick, "ms");
  assert.equal(api.chartLeftMargin(monospaceInk, { min: 100, max: 900 }, ms), 56, "999.99ms fits the default margin");
  const margin = api.chartLeftMargin(monospaceInk, { min: 1100, max: 1900 }, ms);
  assert.ok(margin - 8 >= "1900.00ms".length * 6 - 1, `the widest label fits left of the plot, got margin ${margin}`);
});
