import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoresearchExtension from "../extensions/pi-autoresearch/index.ts";
import {
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeGeoMeanMinDeltaPercent,
  computeGeoMeanScore,
  computeParetoFrontier,
  dominates,
  findCrossoverPair,
} from "../extensions/pi-autoresearch/pareto.ts";

const execFileAsync = promisify(execFile);

const OBJECTIVES = [
  { name: "c1_tps", unit: "tok/s", direction: "higher" },
  { name: "c4_tps", unit: "tok/s", direction: "higher" },
  { name: "ttft_ms", unit: "ms", direction: "lower" },
];

test("dominates handles mixed higher/lower objectives strictly", () => {
  assert.equal(
    dominates({ c1_tps: 450, c4_tps: 800, ttft_ms: 90 }, { c1_tps: 440, c4_tps: 800, ttft_ms: 90 }, OBJECTIVES),
    true,
  );
  // Better on c1_tps, worse on ttft_ms -> neither dominates
  assert.equal(
    dominates({ c1_tps: 460, c4_tps: 800, ttft_ms: 110 }, { c1_tps: 440, c4_tps: 800, ttft_ms: 90 }, OBJECTIVES),
    false,
  );
  // Exact tie does not strictly dominate
  assert.equal(
    dominates({ c1_tps: 440, c4_tps: 800, ttft_ms: 90 }, { c1_tps: 440, c4_tps: 800, ttft_ms: 90 }, OBJECTIVES),
    false,
  );
});

test("computeParetoFrontier retains complementary specialists, prunes dominated points, and finds crossover pair", () => {
  const runs = [
    { run: 1, commit: "aaa1111", description: "baseline", values: { c1_tps: 400, c4_tps: 600, ttft_ms: 120 } },
    // Strictly improves everything -> replaces run 1
    { run: 2, commit: "bbb2222", description: "fused norm", values: { c1_tps: 430, c4_tps: 650, ttft_ms: 110 } },
    // Specialist A: big c4_tps gain, slightly higher ttft_ms -> stays on frontier beside run 2
    { run: 3, commit: "ccc3333", description: "batch 4 dspark", values: { c1_tps: 425, c4_tps: 820, ttft_ms: 115 } },
    // Dominated by run 3 on all objectives -> discarded
    { run: 4, commit: "ddd4444", description: "worse batch", values: { c1_tps: 410, c4_tps: 780, ttft_ms: 125 } },
    // Specialist B: fastest ttft_ms and c1_tps, lower c4_tps -> dominates run 2, coexists with run 3!
    { run: 5, commit: "eee5555", description: "tc prefill", values: { c1_tps: 445, c4_tps: 660, ttft_ms: 85 } },
  ];

  const pf = computeParetoFrontier(runs, OBJECTIVES);
  assert.deepEqual(pf.frontier.map((p) => p.run), [3, 5]);
  assert.equal(pf.champions.c1_tps.run, 5);
  assert.equal(pf.champions.ttft_ms.run, 5);
  assert.equal(pf.champions.c4_tps.run, 3);

  const pair = findCrossoverPair(pf);
  assert.ok(pair);
  assert.deepEqual([pair.left.run, pair.right.run].sort(), [3, 5]);

  // A unified crossover candidate that beats both #3 and #5 dominates the whole frontier!
  const unified = classifyCandidate({ c1_tps: 450, c4_tps: 840, ttft_ms: 80 }, pf.frontier, OBJECTIVES);
  assert.deepEqual(unified, { status: "keep", dominatedRuns: [3, 5] });
});

test("end-to-end Pareto mode manages autoresearch/frontier/run-* git branches, crossover tips, and pruning", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-pareto-e2e-"));
  const runGit = async (cmd, args, opts) => {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, { cwd: opts?.cwd ?? cwd });
      return { code: 0, stdout, stderr };
    } catch (e) {
      return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };
  const listFrontierBranches = async () => {
    const res = await runGit("git", ["branch", "--list", "autoresearch/frontier/*", "--format=%(refname:short)"], { cwd });
    return res.stdout.trim().split("\n").filter(Boolean).sort();
  };

  try {
    await runGit("git", ["init", "-b", "main"], { cwd });
    await runGit("git", ["config", "user.email", "test@example.com"], { cwd });
    await runGit("git", ["config", "user.name", "Test"], { cwd });
    await writeFile(join(cwd, "app.txt"), "v0\n");
    await runGit("git", ["add", "-A"], { cwd });
    await runGit("git", ["commit", "-m", "initial"], { cwd });

    const tools = new Map();
    const widgets = new Map();
    const pi = {
      registerTool(def) { tools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on() {},
      appendEntry() {},
      sendUserMessage() {},
      getActiveTools() { return [...tools.keys()]; },
      setActiveTools() {},
      exec: runGit,
    };
    autoresearchExtension(pi);
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: { getSessionId: () => "pareto-test", getSessionFile: () => null, getBranch: () => [], getEntries: () => [] },
      ui: {
        notify() {},
        setStatus() {},
        setWidget(name, w) { widgets.set(name, w); },
      },
    };

    // Init 2-objective full Pareto frontier session
    const initRes = await tools.get("experiment_set").execute("init", {
      name: "GB300 Pareto",
      metric_name: "c1_tps",
      strategy: "pareto",
      objectives: [
        { name: "c1_tps", unit: "tok/s", direction: "higher" },
        { name: "ttft_ms", unit: "ms", direction: "lower" },
      ],
    }, undefined, undefined, ctx);
    assert.match(initRes.content[0].text, /full Pareto frontier/);

    // Run 1: baseline -> frontier has run-1
    await writeFile(join(cwd, "app.txt"), "baseline\n");
    const r1 = await tools.get("experiment").execute("r1", {
      command: "printf 'METRIC c1_tps=400\\nMETRIC ttft_ms=120\\n'",
      description: "baseline",
      hypothesis: "baseline",
    }, undefined, undefined, ctx);
    assert.equal(r1.details.experiment.status, "keep");
    assert.deepEqual(await listFrontierBranches(), ["autoresearch/frontier/run-1"]);

    // Run 2: specialist A (faster c1_tps, slightly slower ttft_ms) -> coexists with run-1 + crossover tip!
    await writeFile(join(cwd, "app.txt"), "spec-a\n");
    const r2 = await tools.get("experiment").execute("r2", {
      command: "printf 'METRIC c1_tps=450\\nMETRIC ttft_ms=130\\n'",
      description: "fast decode",
      hypothesis: "cuda graph",
    }, undefined, undefined, ctx);
    assert.equal(r2.details.experiment.status, "keep");
    assert.deepEqual(await listFrontierBranches(), [
      "autoresearch/frontier/run-1",
      "autoresearch/frontier/run-2",
    ]);
    assert.match(r2.content[0].text, /Pareto frontier specialists:.*run-2.*run-1|Pareto frontier specialists:.*run-1.*run-2/);
    assert.match(r2.content[0].text, /git diff autoresearch\/frontier\/run-/);

    // Verify compact TUI widget renders Frontier line + ★ markers in History
    const widgetFactory = widgets.get("autoresearch");
    const theme = { fg: (_c, s) => s, bold: (s) => s };
    const widgetText = widgetFactory({ terminal: { columns: 120, rows: 30 } }, theme).render(120).join("\n");
    assert.doesNotMatch(widgetText, /Baseline:/, "multi-objective widget omits redundant Baseline line");
    assert.match(widgetText, /Frontier \(2\):/);
    assert.match(widgetText, /★#2/);

    // Run 3: dominated by run-1 on both -> discarded, branches untouched
    await writeFile(join(cwd, "app.txt"), "dominated\n");
    const r3 = await tools.get("experiment").execute("r3", {
      command: "printf 'METRIC c1_tps=380\\nMETRIC ttft_ms=140\\n'",
      description: "slower all around",
      hypothesis: "bad tweak",
    }, undefined, undefined, ctx);
    assert.equal(r3.details.experiment.status, "discard");
    assert.deepEqual(await listFrontierBranches(), [
      "autoresearch/frontier/run-1",
      "autoresearch/frontier/run-2",
    ]);

    // Run 4: unified crossover beats both run-1 and run-2 -> prunes BOTH dominated branches!
    await writeFile(join(cwd, "app.txt"), "unified\n");
    const r4 = await tools.get("experiment").execute("r4", {
      command: "printf 'METRIC c1_tps=460\\nMETRIC ttft_ms=90\\n'",
      description: "unified fast decode + fast prefill",
      hypothesis: "combine #1 and #2",
    }, undefined, undefined, ctx);
    assert.equal(r4.details.experiment.status, "keep");
    assert.deepEqual(await listFrontierBranches(), ["autoresearch/frontier/run-4"]);
    assert.match(r4.content[0].text, /pruned dominated: #1, #2/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("default weighted geomean Pareto knee rejects zero/cliff regressions, respects live weights, and renders clean TUI", async () => {
  const objectives = [
    { name: "c1_decode_tps", unit: "tok/s", direction: "higher", weight: 1 },
    { name: "c4_agg_decode_tps", unit: "tok/s", direction: "higher", weight: 1 },
    { name: "prefill_tps", unit: "tok/s", direction: "higher", weight: 1 },
  ];

  // Broken prefill_tps=0 is rejected
  const broken = classifyGeoMeanCandidate(
    { c1_decode_tps: 434.1, c4_agg_decode_tps: 381.4, prefill_tps: 0 },
    [],
    objectives,
  );
  assert.equal(broken.status, "discard");

  const base = { run: 1, commit: "a", description: "base", values: { c1_decode_tps: 396.1, c4_agg_decode_tps: 528.2, prefill_tps: 22583.7 } };
  // Real-world Run #33 regression (+2.7% c1, -57.5% c4, -6.1% prefill) is cleanly rejected by geo-mean!
  const cliff = classifyGeoMeanCandidate(
    { c1_decode_tps: 407.0, c4_agg_decode_tps: 224.4, prefill_tps: 21199.3 },
    [base],
    objectives,
  );
  assert.equal(cliff.status, "discard");
  assert.ok((cliff.score?.deltaPct ?? 0) < -20);

  // Higher weight on c1_decode_tps (3x) lets a big c1 gain outweigh a small c4 dip
  const weightedObjectives = [
    { name: "c1_decode_tps", unit: "tok/s", direction: "higher", weight: 3 },
    { name: "c4_agg_decode_tps", unit: "tok/s", direction: "higher", weight: 1 },
    { name: "prefill_tps", unit: "tok/s", direction: "higher", weight: 1 },
  ];
  const scoreEqual = computeGeoMeanScore({ c1_decode_tps: 436, c4_agg_decode_tps: 490, prefill_tps: 22583.7 }, base.values, objectives);
  const scoreWeighted = computeGeoMeanScore({ c1_decode_tps: 436, c4_agg_decode_tps: 490, prefill_tps: 22583.7 }, base.values, weightedObjectives);
  assert.ok(scoreWeighted.deltaPct > scoreEqual.deltaPct, "3x weight on c1 should boost knee score");
});

test("experiment_set supports ignore_runs, unignore_runs, and self-pause/self-resume", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-expset-"));
  try {
    const branchEntries = [];
    const tools = new Map();
    const statuses = [];
    const pi = {
      registerTool(def) { tools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on() {},
      appendEntry(customType, data) { branchEntries.push({ type: "custom", customType, data }); },
      sendUserMessage() {},
      getActiveTools() { return [...tools.keys()]; },
      setActiveTools() {},
      exec: async () => ({ code: 0, stdout: "abc1234\n", stderr: "" }),
    };
    autoresearchExtension(pi);
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getSessionId: () => "expset-test",
        getSessionFile: () => null,
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
      },
      ui: {
        notify() {},
        setStatus(name, value) { statuses.push({ name, value }); },
        setWidget() {},
      },
    };

    await tools.get("experiment_set").execute("init", {
      name: "Hygiene Test",
      objectives: [{ name: "tps", unit: "tok/s", direction: "higher" }],
    }, undefined, undefined, ctx);

    // Run 1: lucky jitter 500; Run 2: real 400
    await tools.get("experiment").execute("r1", {
      command: "printf 'METRIC tps=500\\n'",
      description: "jittery baseline",
    }, undefined, undefined, ctx);
    await tools.get("experiment").execute("r2", {
      command: "printf 'METRIC tps=400\\n'",
      description: "real run",
    }, undefined, undefined, ctx);

    // Ignore #1 with reason -> #1 excluded from baseline/best; self-pause -> mode=paused; self-resume -> mode=on
    const ig = await tools.get("experiment_set").execute("ig", {
      ignore_runs: [{ run: 1, reason: "thermal spike jitter" }],
      mode: "paused",
    }, undefined, undefined, ctx);
    assert.match(ig.content[0].text, /ignored #1 \(thermal spike jitter\)/);
    assert.match(ig.content[0].text, /mode=paused/);
    assert.equal(statuses.at(-1)?.value, "autoresearch paused");

    const res = await tools.get("experiment_set").execute("res", {
      unignore_runs: [1],
      mode: "on",
    }, undefined, undefined, ctx);
    assert.match(res.content[0].text, /unignored #1/);
    assert.match(res.content[0].text, /mode=on/);
    assert.equal(statuses.at(-1)?.value, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("computeGeoMeanMinDeltaPercent propagates per-objective noise margins in quadrature instead of taking Math.max", () => {
  // Single objective -> exact identity
  assert.ok(
    Math.abs(computeGeoMeanMinDeltaPercent([{ name: "a", direction: "higher", minDeltaPercent: 4 }]) - 4) < 1e-9,
  );

  // Real regression case: [4%, 3%, 6%] equal weights used to require 6% geomean (Math.max),
  // discarding verified +6.8% / +5.6% / +3.1% (+5.14% geomean) wins!
  const objs = [
    { name: "single_decode_tps", direction: "higher", weight: 1, minDeltaPercent: 4 },
    { name: "six_decode_tps", direction: "higher", weight: 1, minDeltaPercent: 3 },
    { name: "cold_prefill_tps", direction: "higher", weight: 1, minDeltaPercent: 6 },
  ];
  const eff = computeGeoMeanMinDeltaPercent(objs);
  assert.ok(eff > 2.5 && eff < 2.65, `expected ~2.57%, got ${eff}`);

  const base = {
    run: 1,
    commit: "aaa",
    description: "base",
    values: { single_decode_tps: 315.73, six_decode_tps: 639.79, cold_prefill_tps: 22206.67 },
  };

  // Pure noise spike on the noisiest metric alone (+6% cold_prefill_tps, others flat) is still rejected
  const noisyCold = classifyGeoMeanCandidate(
    { single_decode_tps: 315.73, six_decode_tps: 639.79, cold_prefill_tps: 22206.67 * 1.06 },
    [base],
    objs,
  );
  assert.equal(noisyCold.status, "discard");
  assert.match(noisyCold.reason, /below effective min_delta_percent \(2\.57%\)/);

  // Verified decode win (+6.8% single, +5.6% six, +3.1% cold -> +5.14% geomean) is kept!
  const realWin = classifyGeoMeanCandidate(
    { single_decode_tps: 337.35, six_decode_tps: 675.31, cold_prefill_tps: 22886.93 },
    [base],
    objs,
  );
  assert.equal(realWin.status, "keep");

  // Low-weight noisy objective does not hijack the threshold
  const weighted = [
    { name: "main", direction: "higher", weight: 4, minDeltaPercent: 1 },
    { name: "noisy", direction: "higher", weight: 1, minDeltaPercent: 10 },
  ];
  const weightedEff = computeGeoMeanMinDeltaPercent(weighted);
  assert.ok(weightedEff > 2.0 && weightedEff < 2.2, `expected ~2.09%, got ${weightedEff}`);
});

test("experiment surfaces discard reasons to both the LLM and renderResult across geomean, pareto, and single-metric modes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-discard-reason-"));
  const theme = { fg: (_c, s) => s, bold: (s) => s };
  try {
    const branchEntries = [];
    const tools = new Map();
    const pi = {
      registerTool(def) { tools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on() {},
      appendEntry(customType, data) { branchEntries.push({ type: "custom", customType, data }); },
      sendUserMessage() {},
      getActiveTools() { return [...tools.keys()]; },
      setActiveTools() {},
      exec: async () => ({ code: 0, stdout: "abc1234\n", stderr: "" }),
    };
    autoresearchExtension(pi);
    const ctx = {
      cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getSessionId: () => "discard-reason-test",
        getSessionFile: () => null,
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
      },
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
      },
    };
    const expTool = tools.get("experiment");

    // 1. Geomean mode: experiment_set prints effective min_delta_percent; discard explains why to LLM + user
    const initGeo = await tools.get("experiment_set").execute("init-geo", {
      name: "Geo Reason",
      strategy: "geomean",
      objectives: [
        { name: "tps", unit: "tok/s", direction: "higher", min_delta_percent: 4 },
        { name: "prefill", unit: "tok/s", direction: "higher", min_delta_percent: 6 },
      ],
    }, undefined, undefined, ctx);
    assert.match(initGeo.content[0].text, /effective geo-mean min_delta_percent: 3\.57%/);

    await expTool.execute("g1", {
      command: "printf 'METRIC tps=100\\nMETRIC prefill=1000\\n'",
      description: "geo base",
    }, undefined, undefined, ctx);
    const g2 = await expTool.execute("g2", {
      command: "printf 'METRIC tps=102\\nMETRIC prefill=1010\\n'",
      description: "tiny geo gain",
    }, undefined, undefined, ctx);
    assert.equal(g2.details.experiment.status, "discard");
    assert.match(g2.content[0].text, /Discard reason: geo-mean gain \+1\.50% below effective min_delta_percent \(3\.57%\)/);
    assert.match(g2.details.discardReason, /below effective min_delta_percent/);
    assert.equal(g2.details.experiment.asi.discard_reason, g2.details.discardReason);
    const geoUi = expTool.renderResult(g2, { expanded: false, isPartial: false }, theme, {}).render(120).join("\n");
    assert.match(geoUi, /Reason: geo-mean gain \+1\.50% below effective min_delta_percent \(3\.57%\)/);

    // 2. Pareto mode: noise-margin discard explains why to LLM + user
    await tools.get("experiment_set").execute("init-pareto", {
      name: "Pareto Reason",
      strategy: "pareto",
      reset_baseline: true,
      objectives: [
        { name: "tps", unit: "tok/s", direction: "higher", min_delta_percent: 3 },
        { name: "ttft", unit: "ms", direction: "lower", min_delta_percent: 3 },
      ],
    }, undefined, undefined, ctx);
    await expTool.execute("p1", {
      command: "printf 'METRIC tps=100\\nMETRIC ttft=50\\n'",
      description: "pareto base",
    }, undefined, undefined, ctx);
    const p2 = await expTool.execute("p2", {
      command: "printf 'METRIC tps=101\\nMETRIC ttft=51\\n'",
      description: "noisy tradeoff",
    }, undefined, undefined, ctx);
    assert.equal(p2.details.experiment.status, "discard");
    assert.match(p2.content[0].text, /Discard reason: within min_delta_percent noise margin of frontier run #/);
    const paretoUi = expTool.renderResult(p2, { expanded: false, isPartial: false }, theme, {}).render(120).join("\n");
    assert.match(paretoUi, /Reason: within min_delta_percent noise margin of frontier run #/);

    // 3. Single-metric mode: did-not-beat-best and tie discards explain why to LLM + user
    await tools.get("experiment_set").execute("init-single", {
      name: "Single Reason",
      metric_name: "tps",
      metric_unit: "tok/s",
      direction: "higher",
      reset_baseline: true,
    }, undefined, undefined, ctx);
    await expTool.execute("s1", {
      command: "printf 'METRIC tps=100\\n'",
      description: "single base",
    }, undefined, undefined, ctx);
    const s2 = await expTool.execute("s2", {
      command: "printf 'METRIC tps=100\\n'",
      description: "single tie",
    }, undefined, undefined, ctx);
    assert.equal(s2.details.experiment.status, "discard");
    assert.match(s2.content[0].text, /Discard reason: tied best tps \(100tok\/s; pass keep_on_tie: true to keep\)/);
    const singleUi = expTool.renderResult(s2, { expanded: false, isPartial: false }, theme, {}).render(120).join("\n");
    assert.match(singleUi, /Reason: tied best tps/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
