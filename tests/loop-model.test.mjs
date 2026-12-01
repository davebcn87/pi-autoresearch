// Holds the real `step` to the TLA+ model, row by row.
//
// formal/Loop.tla writes the machine a second time, and TLC checks what the user
// is promised against it (formal/LoopInPi.tla). That only says something about
// the code if the code is the same machine. So TLC prints every row of the
// model's Step (each state, each event, the next state, the effects) and this
// test runs the TypeScript `step` on each one. A difference in either direction
// fails: a step the model does not take, or one it takes differently.
//
// After changing formal/Loop.tla, run `pnpm model` to check it and save the table.

import assert from "node:assert/strict";
import test from "node:test";

import { init, stepWithin } from "../extensions/pi-autoresearch/loop.ts";
import { eventFromModel, readTable, tableRows, tableSourceHash } from "../formal/model.mjs";
import { parseTlaValues } from "../formal/tla-values.mjs";

const table = readTable();
const step = stepWithin({ resumes: table.constants.ResumeLimit, failureStreak: table.constants.FailureLimit });

const EVENT_TYPES = [
  "session_restored", "files_observed", "session_reloaded", "agent_start", "turn_end", "agent_before_settle",
  "agent_settled", "session_compact", "session_compact_failed", "experiment_initialized", "experiment_logged",
  "create_skill_invoked", "start_requested", "pause_requested", "off_requested", "clear_requested",
  "finalize_requested",
];

test("the saved table was printed from the model as it is now", () => {
  assert.equal(
    table.source,
    tableSourceHash(),
    "formal/Loop.tla changed since the table was saved: run `pnpm model` and commit formal/Loop.table.json.gz",
  );
});

test("step takes every row of the model's table, and lands where the model says", () => {
  let rows = 0;
  for (const [state, modelEvent, next, effects] of tableRows(table)) {
    const event = eventFromModel(modelEvent);
    const [codeNext, codeEffects] = step(state, event);
    try {
      assert.deepEqual(codeNext, next);
      assert.deepEqual(codeEffects, effects);
    } catch (difference) {
      assert.fail(
        `the code and the model disagree on ${event.type}\n` +
          `from   ${JSON.stringify(state)}\n` +
          `event  ${JSON.stringify(event)}\n` +
          `model  ${JSON.stringify(next)}  ${JSON.stringify(effects)}\n` +
          `code   ${JSON.stringify(codeNext)}  ${JSON.stringify(codeEffects)}\n${difference.message}`,
      );
    }
    rows++;
  }
  assert.ok(rows > 40_000, `only ${rows} rows: the table is not the whole model`);
});

test("the table covers every kind of event and starts where the code starts", () => {
  assert.deepEqual([...new Set(table.events.map((event) => event.type))].sort(), [...EVENT_TYPES].sort());
  assert.ok(table.states.some((state) => JSON.stringify(state) === JSON.stringify(init())));
  for (const phase of ["off", "stopping", "paused", "idle", "running"]) {
    assert.ok(table.states.some((state) => state.phase === phase), `no ${phase} state in the table`);
  }
});

test("TLC's printed values read back as plain data", () => {
  assert.deepEqual(
    parseTlaValues('<< "row",\n [phase |-> "off", filesSeen |-> FALSE],\n <<[type |-> "notify", message |-> "a \\"b\\" \\\\c"], 12>>,\n <<>> >>'),
    [["row", { phase: "off", filesSeen: false }, [{ type: "notify", message: 'a "b" \\c' }, 12], []]],
  );
});
