import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import autoresearchExtension from "../extensions/pi-autoresearch/index.ts";
import { TRACE_ENV, traceWriterFromEnv } from "../extensions/pi-autoresearch/trace.ts";
import { readTrace, render, replay } from "../formal/trace.mjs";

function drive(cwd) {
  const handlers = new Map();
  const commands = new Map();
  let activeTools = [];
  autoresearchExtension({
    on: (name, handler) => handlers.set(name, handler),
    appendEntry() {},
    registerTool() {},
    registerMessageRenderer() {},
    registerCommand: (name, command) => commands.set(name, command),
    registerShortcut() {},
    getActiveTools: () => activeTools,
    setActiveTools: (next) => { activeTools = [...next]; },
    sendUserMessage() {},
    async exec() { return { code: 0, stdout: "", stderr: "" }; },
  });
  const ctx = {
    cwd, mode: "tui", hasUI: true, isIdle: () => true, abort() {},
    sessionManager: { getSessionId: () => "traced", getBranch: () => [] },
    ui: { setWidget() {}, setStatus() {}, notify() {} },
  };
  return { handlers, commands, ctx };
}

test("no journal is written unless asked for", () => {
  assert.equal(traceWriterFromEnv({}), null);
});

test("a traced session replays to the same states and reads as a timeline", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-trace-"));
  const file = join(cwd, "trace.jsonl");
  const previous = process.env[TRACE_ENV];
  process.env[TRACE_ENV] = file;
  try {
    const { handlers, commands, ctx } = drive(cwd);
    await handlers.get("session_start")({}, ctx);
    await commands.get("autoresearch").handler("optimize runtime", ctx);
    await handlers.get("agent_settled")({ aborted: true }, ctx);

    const steps = replay(readTrace(await readFile(file, "utf8")));
    assert.deepEqual(steps.map((entry) => entry.record.event.type), ["session_restored", "start_requested", "agent_settled"]);
    assert.ok(steps.every((entry) => entry.same));
    assert.equal(steps.at(-1).record.state.phase, "paused");

    const timeline = render(steps);
    assert.match(timeline, /start_requested .*goal="optimize runtime"/);
    assert.match(timeline, /on \(resumes 0, since compaction 0\) → paused \(since compaction 0\)/);
    assert.match(timeline, /⇒ record mode="paused"/);
    assert.match(timeline, /1 step that changed nothing/);

    const tampered = replay([{ ...steps.at(-1).record, state: { phase: "off", filesSeen: false } }]);
    assert.equal(tampered[0].same, false);
  } finally {
    if (previous === undefined) delete process.env[TRACE_ENV];
    else process.env[TRACE_ENV] = previous;
    await rm(cwd, { recursive: true, force: true });
  }
});
