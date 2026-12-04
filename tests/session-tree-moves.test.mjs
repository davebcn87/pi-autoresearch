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
  mirrorRecordsOnlyOnDisk,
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
  const questions = [];
  const answers = [];
  const notices = [];
  const session = { allEntries: null };
  autoresearchExtension({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on(event, handler) { handlers.set(event, handler); },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data, id: `entry-${branch.length}` }); },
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
      getBranch: (fromId) => {
        if (!fromId) return branch;
        const all = session.allEntries ?? branch;
        return all.slice(0, all.findIndex((entry) => entry.id === fromId) + 1);
      },
      getEntries: () => session.allEntries ?? branch,
    },
    ui: {
      notify(message) { notices.push(message); },
      setStatus() {},
      setWidget() {},
      confirm: async (title, message) => { questions.push({ title, message }); return answers.shift() ?? true; },
    },
  };
  const call = (tool, params) => tools.get(tool).execute(tool, params, undefined, undefined, ctx);
  const settingsFile = async () => JSON.parse(await readFile(join(cwd, ".auto", "config.json"), "utf-8"));
  Object.assign(session, { cwd, ctx, branch, handlers, call, settingsFile, questions, answers, notices });
  try {
    await run(session);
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

test("after a rewind the mirror holds the branch and keeps hook entries and learnings", () => {
  const hook = { type: "hook", stage: "after", exit_code: 0 };
  const runOneWithLearning = { ...run(1), asi: { learning: "cache was cold" } };
  const mirror = fileOf({ type: "config", ...START }, runOneWithLearning, hook, run(2), run(3));
  const rewoundToRunOne = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1))];

  const result = mirrorOfBranch(mirror, rewoundToRunOne);

  assert.deepEqual(linesOf(result), [{ type: "config", ...START }, runOneWithLearning, hook]);
});

test("moving back to a branch adds its runs to the mirror again", () => {
  const mirror = fileOf({ type: "config", ...START }, run(1));
  const branch = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1)), custom(RUN_ENTRY_TYPE, run(2))];

  const result = mirrorOfBranch(mirror, branch);

  assert.deepEqual(linesOf(result), [{ type: "config", ...START }, run(1), run(2)]);
});

test("history from earlier sessions stays in the mirror, and a mirror this branch did not write is left alone", () => {
  const earlier = { type: "config", name: "Earlier session", metricName: "build_s" };
  const branch = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1))];

  const continued = mirrorOfBranch(fileOf(earlier, run(7), { type: "config", ...START }, run(1), run(2)), branch);
  assert.deepEqual(linesOf(continued), [earlier, run(7), { type: "config", ...START }, run(1)]);

  assert.equal(mirrorOfBranch(fileOf(earlier, run(7)), branch), null);
  assert.equal(mirrorOfBranch(fileOf({ type: "config", ...START }, run(1)), branch), null);
});

test("moving in the session tree takes the runs left behind out of .auto/log.jsonl, and moving back returns them", async () => {
  await withSession(async (session) => {
    await startWithOneRun(session);
    const afterTheBaseline = session.branch.length;
    await session.call("experiment", { command: "printf 'METRIC solo_tps=410\\nMETRIC crowd_tps=350\\n'", description: "abandoned idea" });
    const logFile = join(session.cwd, ".auto", "log.jsonl");
    assert.equal(linesOf(await readFile(logFile, "utf-8")).filter((entry) => entry.run).length, 2);

    const wholeBranch = [...session.branch];
    const moveTo = async (entries) => {
      session.branch.splice(0, session.branch.length, ...entries);
      await session.handlers.get("session_tree")({ type: "session_tree" }, session.ctx);
      return linesOf(await readFile(logFile, "utf-8")).filter((entry) => entry.run).map((entry) => entry.description);
    };

    assert.deepEqual(await moveTo(wholeBranch.slice(0, afterTheBaseline)), ["baseline"]);
    assert.deepEqual(await moveTo(wholeBranch), ["baseline", "abandoned idea"]);
  });
});

const startWithTwoKeptRuns = async (session) => {
  await startWithOneRun(session);
  const baselineEntry = session.branch.at(-1).id;
  await session.call("experiment", { command: "printf 'METRIC solo_tps=410\\nMETRIC crowd_tps=350\\n'", description: "kept improvement" });
  return baselineEntry;
};
const beforeTree = (session, targetId) =>
  session.handlers.get("session_before_tree")({ type: "session_before_tree", preparation: { targetId } }, session.ctx);
const moveTo = async (session, entries, oldLeafId) => {
  session.branch.splice(0, session.branch.length, ...entries);
  await session.handlers.get("session_tree")({ type: "session_tree", oldLeafId }, session.ctx);
};

test("a tree move never asks; after it, a notice says where the runs stay and that the code did not move", async () => {
  await withSession(async (session) => {
    const baselineEntry = await startWithTwoKeptRuns(session);
    session.allEntries = [...session.branch];
    const leaf = session.allEntries.at(-1).id;

    assert.equal(await beforeTree(session, baselineEntry), undefined);
    await moveTo(session, session.ctx.sessionManager.getBranch(baselineEntry), leaf);

    assert.deepEqual(session.questions, []);
    assert.equal(
      session.notices.at(-1),
      "Left autoresearch run #2 behind. It stays in Pi's session tree: move back and it returns.\n" +
        "Your code does not move: 1 of 1 was kept, and the commits stay in git. To put the code back too: git reset --hard abc1234",
    );
  });
});

test("a tree move that leaves no run behind says nothing", async () => {
  await withSession(async (session) => {
    const baselineEntry = await startWithTwoKeptRuns(session);
    session.allEntries = [...session.branch];
    const said = session.notices.length;

    await moveTo(session, session.ctx.sessionManager.getBranch(baselineEntry), baselineEntry);
    await moveTo(session, session.allEntries, baselineEntry);

    assert.equal(session.notices.length, said);
  });
});

test("a fork says, before it happens, which runs stay in the session it came from", async () => {
  await withSession(async (session) => {
    const baselineEntry = await startWithTwoKeptRuns(session);
    const fork = (position) =>
      session.handlers.get("session_before_fork")({ type: "session_before_fork", entryId: baselineEntry, position }, session.ctx);

    assert.equal(await fork("at"), undefined);
    assert.match(session.notices.at(-1), /^Forking leaves autoresearch run #2 behind\. It stays in the session you forked from\./);
    assert.equal(await fork("before"), undefined);
    assert.match(session.notices.at(-1), /^Forking leaves autoresearch runs #1–#2 behind\. They stay in the session you forked from\./);
    assert.deepEqual(session.questions, []);
  });
});

test("only a move that removes another Pi session's log entries for good asks first, and it can be declined", async () => {
  const branch = [custom(CONFIG_ENTRY_TYPE, START), custom(RUN_ENTRY_TYPE, run(1)), custom(RUN_ENTRY_TYPE, run(2))];
  const mirror = fileOf({ type: "config", ...START }, run(1), run(2), run(3), run(4));
  assert.equal(mirrorRecordsOnlyOnDisk(mirror, branch.slice(0, 2), branch), 2);
  assert.equal(mirrorRecordsOnlyOnDisk(mirror, branch, branch), 2);
  assert.equal(mirrorRecordsOnlyOnDisk(fileOf({ type: "config", ...START }, run(1), run(2)), branch.slice(0, 2), branch), 0);

  await withSession(async (session) => {
    const baselineEntry = await startWithTwoKeptRuns(session);
    const logFile = join(session.cwd, ".auto", "log.jsonl");
    await writeFile(logFile, (await readFile(logFile, "utf-8")) + JSON.stringify({ run: 3, metric: 1, status: "keep", timestamp: 1 }) + "\n");

    session.answers.push(false);
    assert.deepEqual(await beforeTree(session, baselineEntry), { cancel: true });
    assert.equal(session.questions[0].title, "Remove 1 log entry for good?");
    assert.equal(
      session.questions[0].message,
      "1 entry in `.auto/log.jsonl` was written by another Pi session and is not in this tree. " +
        "This move removes it from the file, and it cannot be brought back.",
    );

    session.answers.push(true);
    assert.equal(await beforeTree(session, baselineEntry), undefined);
    session.ctx.hasUI = false;
    assert.equal(await beforeTree(session, baselineEntry), undefined);
    assert.equal(session.questions.length, 2);
  });
});
