import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoresearchExtension from "../extensions/pi-autoresearch/index.ts";
import {
  CONFIG_ENTRY_TYPE,
  RUN_ENTRY_TYPE,
  mirrorOfBranch,
  reconstructFromSessionBranch,
} from "../extensions/pi-autoresearch/session-log.ts";

const TWO_GOALS = [
  { name: "solo_tps", unit: "tok/s", direction: "higher" },
  { name: "crowd_tps", unit: "tok/s", direction: "higher" },
];

async function withSession(run) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-settings-"));
  const branch = [];
  const tools = new Map();
  const handlers = new Map();
  autoresearchExtension({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on(event, handler) { handlers.set(event, handler); },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
    sendUserMessage() {},
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    exec: async () => ({ code: 0, stdout: "abc1234\n", stderr: "" }),
  });
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionId: () => "settings-test",
      getSessionFile: () => null,
      getBranch: () => branch,
      getEntries: () => branch,
    },
    ui: { notify() {}, setStatus() {}, setWidget() {} },
  };
  const call = (tool, params) => tools.get(tool).execute(tool, params, undefined, undefined, ctx);
  const settingsFile = async () => JSON.parse(await readFile(join(cwd, ".auto", "config.json"), "utf-8"));
  try {
    await run({ cwd, ctx, branch, handlers, call, settingsFile });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const startWithOneRun = async ({ call }) => {
  await call("experiment_set", { name: "Two goals", objectives: TWO_GOALS });
  await call("experiment", { command: "printf 'METRIC solo_tps=400\\nMETRIC crowd_tps=340\\n'", description: "baseline" });
};

test("a settings change is recorded in the session tree without starting a new baseline", async () => {
  await withSession(async (session) => {
    await startWithOneRun(session);
    await session.call("experiment_set", { strategy: "pareto", max_regression_percent: 10, time_goal_seconds: 600 });

    const recorded = session.branch.at(-1);
    assert.equal(recorded.customType, CONFIG_ENTRY_TYPE);
    assert.equal(recorded.data.resetBaseline, false);

    const rebuilt = reconstructFromSessionBranch(session.branch);
    assert.equal(rebuilt.selectionStrategy, "pareto");
    assert.equal(rebuilt.maxRegressionPercent, 10);
    assert.equal(rebuilt.experimentTimeGoalSeconds, 600);
    assert.equal(rebuilt.currentSegment, 0);
    assert.equal(rebuilt.results[0].segment, 0);

    const mirror = (await readFile(join(session.cwd, ".auto", "log.jsonl"), "utf-8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(mirror.at(-1), { type: "config", ...recorded.data });
  });
});

test("moving within the session tree restores the settings recorded at that point", async () => {
  await withSession(async (session) => {
    await startWithOneRun(session);
    const beforeTheChange = session.branch.length;
    await session.call("experiment_set", { strategy: "pareto", max_regression_percent: 10 });
    assert.equal((await session.settingsFile()).selectionStrategy, "pareto");

    session.branch.length = beforeTheChange;
    await session.handlers.get("session_tree")({ type: "session_tree" }, session.ctx);

    const file = await session.settingsFile();
    assert.equal(file.selectionStrategy, "geomean");
    assert.equal(file.maxRegressionPercent, null);
    const { details } = await session.call("experiment_set", { mode: "paused" });
    assert.equal(details.state.selectionStrategy, "geomean");
  });
});

test("a plain session start keeps hand edits to .auto/config.json, and tree moves never lift maxIterations", async () => {
  await withSession(async (session) => {
    await startWithOneRun(session);
    const file = join(session.cwd, ".auto", "config.json");
    await writeFile(file, JSON.stringify({ selectionStrategy: "pareto", maxIterations: 30 }));

    await session.handlers.get("session_start")({ type: "session_start", reason: "startup" }, session.ctx);
    assert.equal((await session.settingsFile()).selectionStrategy, "pareto");

    await session.handlers.get("session_tree")({ type: "session_tree" }, session.ctx);
    const afterMove = await session.settingsFile();
    assert.equal(afterMove.selectionStrategy, "geomean");
    assert.equal(afterMove.maxIterations, 30);
  });
});

test("a settings-only entry does not hide the history kept in .auto/log.jsonl", () => {
  const continuedSession = [
    { type: "custom", customType: CONFIG_ENTRY_TYPE, data: { selectionStrategy: "pareto", resetBaseline: false } },
    { type: "custom", customType: RUN_ENTRY_TYPE, data: { run: 9, metric: 1, status: "keep" } },
  ];
  assert.equal(reconstructFromSessionBranch(continuedSession), null);
});

const custom = (customType, data) => ({ type: "custom", customType, data });
const START = { name: "Two goals", metricName: "solo_tps" };
const run = (number) => ({ run: number, metric: number, status: "keep", timestamp: 1000 + number });
const fileOf = (...records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const linesOf = (text) => text.trim().split("\n").map((line) => JSON.parse(line));

test("after a rewind the mirror holds the branch, keeps hook entries and learnings, and reports what was left", () => {
  const hook = { type: "hook", stage: "after", exit_code: 0 };
  const runOneWithLearning = { ...run(1), asi: { learning: "cache was cold" } };
  const mirror = fileOf({ type: "config", ...START }, runOneWithLearning, hook, run(2), run(3));
  const rewoundToRunOne = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1))];

  const result = mirrorOfBranch(mirror, rewoundToRunOne);

  assert.deepEqual(linesOf(result.text), [{ type: "config", ...START }, runOneWithLearning, hook]);
  assert.deepEqual(result.abandoned.map((line) => JSON.parse(line)), [run(2), run(3)]);
});

test("the mirror gains the entries of the branch it is missing", () => {
  const mirror = fileOf({ type: "config", ...START }, run(1));
  const branch = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1)), custom(RUN_ENTRY_TYPE, run(2))];

  const result = mirrorOfBranch(mirror, branch);

  assert.deepEqual(linesOf(result.text), [{ type: "config", ...START }, run(1), run(2)]);
  assert.deepEqual(result.abandoned, []);
});

test("history from earlier sessions stays in the mirror, and a mirror this branch did not write is left alone", () => {
  const earlier = { type: "config", name: "Earlier session", metricName: "build_s" };
  const branch = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1))];

  const continued = mirrorOfBranch(fileOf(earlier, run(7), { type: "config", ...START }, run(1), run(2)), branch);
  assert.deepEqual(linesOf(continued.text), [earlier, run(7), { type: "config", ...START }, run(1)]);

  assert.equal(mirrorOfBranch(fileOf(earlier, run(7)), branch), null);
  assert.equal(mirrorOfBranch(fileOf({ type: "config", ...START }, run(1)), branch), null);
});

test("moving back in the session tree takes the abandoned runs out of .auto/log.jsonl and sets them aside", async () => {
  await withSession(async (session) => {
    await startWithOneRun(session);
    const afterTheBaseline = session.branch.length;
    await session.call("experiment", { command: "printf 'METRIC solo_tps=410\\nMETRIC crowd_tps=350\\n'", description: "abandoned idea" });
    const logFile = join(session.cwd, ".auto", "log.jsonl");
    assert.equal(linesOf(await readFile(logFile, "utf-8")).filter((entry) => entry.run).length, 2);

    session.branch.length = afterTheBaseline;
    await session.handlers.get("session_tree")({ type: "session_tree" }, session.ctx);

    const runsInLog = linesOf(await readFile(logFile, "utf-8")).filter((entry) => entry.run);
    assert.deepEqual(runsInLog.map((entry) => entry.description), ["baseline"]);
    const setAside = linesOf(await readFile(join(session.cwd, ".auto", "log.abandoned.jsonl"), "utf-8"));
    assert.deepEqual(setAside.map((entry) => entry.description), ["abandoned idea"]);
  });
});
