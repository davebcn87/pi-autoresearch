import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoresearchExtension from "../extensions/pi-autoresearch/index.ts";
import {
  CONFIG_ENTRY_TYPE,
  RUN_ENTRY_TYPE,
  ensureAutoGitExcluded,
  reconstructFromSessionBranch,
} from "../extensions/pi-autoresearch/session-log.ts";
import { classifyCandidate } from "../extensions/pi-autoresearch/pareto.ts";

const execFileAsync = promisify(execFile);

test("reconstructFromSessionBranch follows Pi session tree forks and rewinds natively", () => {
  const sharedRoot = [
    {
      type: "custom",
      customType: CONFIG_ENTRY_TYPE,
      data: {
        name: "Pi Native Pareto",
        metricName: "c1_tps",
        metricUnit: "tok/s",
        bestDirection: "higher",
        objectives: [
          { name: "c1_tps", unit: "tok/s", direction: "higher" },
          { name: "ttft_ms", unit: "ms", direction: "lower" },
        ],
      },
    },
    {
      type: "custom",
      customType: RUN_ENTRY_TYPE,
      data: { run: 1, commit: "aaa1111", metric: 400, metrics: { ttft_ms: 120 }, status: "keep", description: "base", timestamp: 1 },
    },
  ];

  // Branch A explores decode speed
  const branchA = [
    ...sharedRoot,
    { type: "custom", customType: RUN_ENTRY_TYPE, data: { run: 2, commit: "bbb2222", metric: 450, metrics: { ttft_ms: 125 }, status: "keep", description: "fast decode", timestamp: 2 } },
  ];
  // Branch B (forked via Pi /tree from run 1) explores TTFT
  const branchB = [
    ...sharedRoot,
    { type: "custom", customType: RUN_ENTRY_TYPE, data: { run: 2, commit: "ccc3333", metric: 405, metrics: { ttft_ms: 80 }, status: "keep", description: "fast ttft", timestamp: 3 } },
  ];

  const stA = reconstructFromSessionBranch(branchA);
  const stB = reconstructFromSessionBranch(branchB);
  assert.equal(stA?.results.length, 2);
  assert.equal(stA?.results[1].description, "fast decode");
  assert.equal(stB?.results.length, 2);
  assert.equal(stB?.results[1].description, "fast ttft");
  assert.equal(stA?.objectives.length, 2);
});

test("epsilon-dominance minDeltaPercent prevents noisy jitter from bloating the Pareto frontier", () => {
  const objectives = [
    { name: "c1_tps", direction: "higher", minDeltaPercent: 2.0 },
    { name: "ttft_ms", direction: "lower", minDeltaPercent: 2.0 },
  ];
  const frontier = [
    { run: 1, commit: "aaa1111", description: "base", values: { c1_tps: 400, ttft_ms: 100 } },
  ];

  // +0.5% on c1_tps and +0.5% worse on ttft_ms -> inside 2% noise band -> discarded!
  const noisy = classifyCandidate({ c1_tps: 402, ttft_ms: 100.5 }, frontier, objectives);
  assert.equal(noisy.status, "discard");

  // +3.0% on c1_tps (clears 2% margin) with slightly worse ttft_ms -> accepted as specialist!
  const realTradeoff = classifyCandidate({ c1_tps: 412, ttft_ms: 103 }, frontier, objectives);
  assert.equal(realTradeoff.status, "keep");
});

test("Pi-native logging keeps git log 100% pure code commits and survives frontier branch checkouts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-pinative-"));
  const runGit = async (cmd, args, opts) => {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, { cwd: opts?.cwd ?? cwd });
      return { code: 0, stdout, stderr };
    } catch (e) {
      return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };

  try {
    await runGit("git", ["init", "-b", "main"], { cwd });
    await runGit("git", ["config", "user.email", "test@example.com"], { cwd });
    await runGit("git", ["config", "user.name", "Test"], { cwd });
    await writeFile(join(cwd, "app.txt"), "v0\n");
    await runGit("git", ["add", "-A"], { cwd });
    await runGit("git", ["commit", "-m", "initial"], { cwd });

    const branchEntries = [];
    const tools = new Map();
    const handlers = new Map();
    const pi = {
      registerTool(def) { tools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on(ev, fn) { handlers.set(ev, fn); },
      appendEntry(customType, data) {
        branchEntries.push({ type: "custom", customType, data });
      },
      sendUserMessage() {},
      getActiveTools() { return [...tools.keys()]; },
      setActiveTools() {},
      exec: runGit,
    };
    autoresearchExtension(pi);
    const ctx = {
      cwd,
      hasUI: false,
      mode: "tui",
      sessionManager: {
        getSessionId: () => "pi-native-test",
        getSessionFile: () => null,
        getBranch: () => branchEntries,
        getEntries: () => branchEntries,
      },
      ui: { notify() {}, setStatus() {}, setWidget() {} },
    };

    await tools.get("experiment_init").execute("init", {
      name: "Clean Git Pareto",
      metric_name: "c1_tps",
      strategy: "pareto",
      objectives: [
        { name: "c1_tps", unit: "tok/s", direction: "higher" },
        { name: "ttft_ms", unit: "ms", direction: "lower" },
      ],
    }, undefined, undefined, ctx);

    // .auto/ is excluded in .git/info/exclude automatically
    const excludeText = await readFile(join(cwd, ".git/info/exclude"), "utf8");
    assert.match(excludeText, /\.auto\//);
    assert.equal(ensureAutoGitExcluded(cwd, ".auto"), true);

    // Run 1 (keep) and Run 2 (specialist keep)
    await writeFile(join(cwd, "app.txt"), "v1\n");
    await tools.get("experiment_run").execute("r1", {
      command: "printf 'METRIC c1_tps=400\\nMETRIC ttft_ms=120\\n'",
      description: "baseline",
      hypothesis: "base",
    }, undefined, undefined, ctx);

    await writeFile(join(cwd, "app.txt"), "v2\n");
    await tools.get("experiment_run").execute("r2", {
      command: "printf 'METRIC c1_tps=450\\nMETRIC ttft_ms=130\\n'",
      description: "specialist A",
      hypothesis: "decode opt",
    }, undefined, undefined, ctx);

    // git log has ZERO chore(autoresearch) commits!
    const gitLog = (await runGit("git", ["log", "--oneline"], { cwd })).stdout;
    assert.doesNotMatch(gitLog, /chore\(autoresearch\)/);
    assert.equal((await runGit("git", ["status", "--porcelain"], { cwd })).stdout.trim(), "");

    // Switch back to frontier branch run-1 cleanly (zero conflict, zero log loss!)
    const co = await runGit("git", ["checkout", "autoresearch/frontier/run-1"], { cwd });
    assert.equal(co.code, 0);
    assert.equal(await readFile(join(cwd, "app.txt"), "utf8"), "v1\n");

    // Reconstruct from Pi's session branch: STILL has both runs intact!
    const restored = reconstructFromSessionBranch(branchEntries);
    assert.equal(restored?.results.length, 2);
    assert.equal(restored?.results[1].description, "specialist A");

    // Observe .auto/ present during a normal turn, then delete .auto/ on disk:
    // deleting .auto/ MUST stop the session even though Pi's session branch
    // still contains historical autoresearch-config/run entries!
    await handlers.get("before_agent_start")({ prompt: "go", systemPrompt: "base", systemPromptOptions: { sections: {} } }, ctx);
    await rm(join(cwd, ".auto"), { recursive: true, force: true });
    const sections = {};
    await handlers.get("before_agent_start")({ prompt: "hello", systemPrompt: "base", systemPromptOptions: { sections } }, ctx);
    assert.equal("autoresearch" in sections, false, "deleting .auto/ must stop autoresearch mode");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
