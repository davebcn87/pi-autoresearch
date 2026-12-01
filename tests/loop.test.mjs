import assert from "node:assert/strict";
import test from "node:test";

import { init, isOn, step, stepWithin, stopCause, LIMITS } from "../extensions/pi-autoresearch/loop.ts";

const turnEnd = (over = {}) => ({
  type: "turn_end", outcome: "completed", compactEvery: null, contextOverLimit: false, failureStreak: 0, playbook: false, ...over,
});
const beforeSettle = (over = {}) => ({ type: "agent_before_settle", outcome: "completed", failureStreak: 0, playbook: false, ...over });
const logged = (over = {}) => ({ type: "experiment_logged", limitReached: false, playbook: false, ...over });
const compact = (over = {}) => ({ type: "session_compact", reason: "threshold", willRetry: false, idle: false, ...over });
const start = (over = {}) => ({ type: "start_requested", aborting: false, resume: false, resumable: true, playbook: true, goal: "", ...over });
const settled = (aborted) => ({ type: "agent_settled", aborted });
const AGENT_START = { type: "agent_start" };

function run(events, state = init(), next = step) {
  const effects = [];
  for (const event of events) {
    const [after, emitted] = next(state, event);
    state = after;
    effects.push(...emitted);
  }
  return { state, effects };
}

const types = (effects) => effects.map((effect) => effect.type);
const running = (...events) => run([start(), AGENT_START, ...events]).state;

test("a loop that is off ignores Pi's run and asks for nothing", () => {
  const { state, effects } = run([
    AGENT_START, logged(), compact({ reason: "manual", idle: true }), turnEnd({ compactEvery: 1 }),
    beforeSettle(), settled(false), { type: "session_compact_failed" },
  ]);
  assert.deepEqual(state, init());
  assert.deepEqual(effects, []);
});

test("starting records the decision, notifies, and sends the kickoff", () => {
  const { state, effects } = run([start({ goal: "optimize", playbook: false })]);
  assert.equal(state.phase, "idle");
  assert.deepEqual(effects, [
    { type: "record", mode: "on" },
    { type: "notify", message: "started_with_create_skill" },
    { type: "kickoff", playbook: false, goal: "optimize" },
  ]);
  assert.deepEqual(step(state, start())[1], [{ type: "notify", message: "already_active" }]);
  assert.deepEqual(step(init(), start({ resume: true, resumable: false })), [init(), [{ type: "notify", message: "nothing_to_resume" }]]);
});

test("stopping mid-run aborts it, and nothing the aborted run does turns the loop back on", () => {
  const [stoppingState, effects] = step(running(logged()), { type: "off_requested", busy: true, playbook: false });
  assert.equal(stoppingState.phase, "off");
  assert.deepEqual(types(effects), ["record", "abort", "stop_dashboard", "clear_ui", "notify"]);
  assert.deepEqual(effects[0], { type: "record", mode: "off" });

  const late = run([logged(), compact(), turnEnd({ compactEvery: 1 }), beforeSettle()], stoppingState);
  assert.deepEqual(late, { state: { phase: "off", filesSeen: false }, effects: [] });
  assert.deepEqual(step(late.state, settled(true)), [{ phase: "off", filesSeen: false }, []]);
});

test("off with a playbook pauses instead, and an idle loop stops without an abort", () => {
  const [pausedState, effects] = step(running(), { type: "off_requested", busy: true, playbook: true });
  assert.equal(pausedState.phase, "paused");
  assert.deepEqual(effects, [{ type: "record", mode: "paused" }, { type: "abort" }, { type: "notify", message: "paused" }]);

  const [offState, offEffects] = step(run([start()]).state, { type: "off_requested", busy: false, playbook: false });
  assert.equal(offState.phase, "off");
  assert.deepEqual(types(offEffects), ["record", "stop_dashboard", "clear_ui", "notify"]);
});

test("a compaction at turn end makes the next iteration log its own experiment", () => {
  const [state, effects] = step(running(logged()), turnEnd({ compactEvery: 1 }));
  assert.deepEqual(effects, [{ type: "continue", turn: 1, compact: true, compacted: true }]);
  assert.equal(state.logged, false);
  assert.equal(state.sinceCompaction, 0);

  const [idle, none] = step(state, beforeSettle());
  assert.equal(idle.phase, "idle");
  assert.deepEqual(none, []);
});

test("compaction waits for the turn that logged an experiment, never a mid-iteration or settle boundary", () => {
  const over = { contextOverLimit: true };
  const afterExperimentTurn = running(logged(), turnEnd());
  const [editing, quiet] = step(afterExperimentTurn, turnEnd(over));
  assert.deepEqual(quiet, []);

  const [continued, settle] = step(editing, beforeSettle());
  assert.deepEqual(settle, [{ type: "continue", turn: 1, compact: false, compacted: false }]);

  const [, experimentTurn] = step(run([logged()], continued).state, turnEnd(over));
  assert.deepEqual(experimentTurn, [{ type: "continue", turn: 2, compact: true, compacted: true }]);
});

test("a stop cause at turn end notifies once; with a playbook it pauses and records it", () => {
  const streak = { compactEvery: 1, failureStreak: LIMITS.failureStreak + 1 };
  const [state, effects] = step(running(logged()), turnEnd(streak));
  assert.deepEqual(effects, [{ type: "notify_stopped", limit: "failures", count: 21 }]);
  const [idle, again] = step(state, beforeSettle({ failureStreak: 21 }));
  assert.equal(idle.phase, "idle");
  assert.deepEqual(again, []);

  const [pausedState, pausedEffects] = step(running(logged()), turnEnd({ ...streak, playbook: true }));
  assert.equal(pausedState.phase, "paused");
  assert.deepEqual(types(pausedEffects), ["record", "notify_stopped"]);
});

test("the loop stops itself at its continuation limit", () => {
  const twice = stepWithin({ resumes: 2, failureStreak: 20 });
  let state = run([start(), AGENT_START], init(), twice).state;
  for (const turn of [1, 2]) {
    const result = run([logged(), beforeSettle()], state, twice);
    assert.deepEqual(result.effects.at(-1), { type: "continue", turn, compact: false, compacted: false });
    state = result.state;
  }
  const last = run([logged(), beforeSettle()], state, twice);
  assert.deepEqual(last.effects.at(-1), { type: "notify_stopped", limit: "resumes", count: 2 });
  assert.equal(last.state.phase, "idle");
  assert.equal(stopCause(LIMITS, 199, 20), null);
  assert.deepEqual(stopCause(LIMITS, 200, 0), { limit: "resumes", count: 200 });
});

test("an auto-compaction during a run continues at settle; a failed one does not", () => {
  const [state] = step(running(), compact());
  assert.equal(state.compacted, true);
  assert.deepEqual(step(state, beforeSettle())[1], [{ type: "continue", turn: 1, compact: false, compacted: true }]);

  const failed = run([compact(), { type: "session_compact_failed" }, beforeSettle()], running());
  assert.equal(failed.state.phase, "idle");
  assert.deepEqual(failed.effects, []);

  const retried = run([compact({ reason: "overflow", willRetry: true }), beforeSettle()], running());
  assert.deepEqual(retried.effects, []);
});

test("a manual compaction pauses and never asks for a model request", () => {
  const [state, effects] = step(running(), compact({ reason: "manual", idle: true }));
  assert.equal(state.phase, "paused");
  assert.deepEqual(effects, [{ type: "record", mode: "paused" }]);
});

test("Esc latches a pause before work, after a logged experiment, and during a proposed continuation", () => {
  for (const suffix of [[], [logged()], [logged(), beforeSettle()], [logged(), turnEnd({ compactEvery: 1 })]]) {
    const [pausedState, effects] = step(running(...suffix), settled(true));
    assert.equal(pausedState.phase, "paused");
    assert.deepEqual(effects, [{ type: "record", mode: "paused" }]);
    const late = run([compact({ idle: true }), logged(), AGENT_START, beforeSettle(), settled(false)], pausedState);
    assert.equal(late.state.phase, "paused");
    assert.deepEqual(late.effects, []);
  }
});

test("starting while a run is still being aborted sticks, and the kickoff waits for it to settle", () => {
  // Found by TLC (StartSticks): off, then on again before the aborted run settled, left the loop paused.
  const stoppingState = step(running(), { type: "off_requested", busy: true, playbook: false })[0];
  const [restarted, effects] = step(stoppingState, start({ aborting: true }));
  assert.deepEqual(types(effects), ["record", "notify", "await_idle", "kickoff"]);
  const [afterSettle, none] = step(restarted, settled(true));
  assert.equal(afterSettle.phase, "idle");
  assert.deepEqual(none, []);
  // The next Esc is the user's, and pauses.
  assert.equal(run([AGENT_START, settled(true)], afterSettle).state.phase, "paused");
});

test("Pi's own retries keep the run's work; only exhausted recovery pauses", () => {
  const state = running(logged(), AGENT_START);
  assert.equal(step(state, beforeSettle())[1][0].type, "continue");
  const [exhausted, effects] = step(state, beforeSettle({ outcome: "error" }));
  assert.equal(exhausted.phase, "paused");
  assert.deepEqual(effects, [{ type: "record", mode: "paused" }]);
  assert.equal(step(exhausted, settled(false))[0].phase, "paused");
});

test("the iteration limit stops the loop, or pauses it when a playbook exists", () => {
  const [stoppingState, effects] = step(running(), logged({ limitReached: true }));
  assert.equal(stoppingState.phase, "off");
  assert.deepEqual(effects, [{ type: "record", mode: "off" }, { type: "abort" }]);

  const [pausedState, pausedEffects] = step(running(), logged({ limitReached: true, playbook: true }));
  assert.equal(pausedState.phase, "paused");
  assert.deepEqual(pausedEffects, [{ type: "record", mode: "paused" }, { type: "abort" }]);
});

test("an experiment logged after the loop was paused or stopped leaves the user's decision alone", () => {
  // Found by TLC (ReloadKeepsMode): pause while run_experiment is finishing the last allowed run.
  const pausedState = step(running(), { type: "pause_requested", busy: true })[0];
  const stoppingState = step(running(), { type: "off_requested", busy: true, playbook: false })[0];
  for (const state of [pausedState, stoppingState, init()]) {
    for (const playbook of [true, false]) {
      assert.deepEqual(step(state, logged({ limitReached: true, playbook })), [state, []]);
    }
  }
});

test("a logged experiment announces the next iteration only while the loop is on", () => {
  assert.deepEqual(step(running(), logged())[1], [{ type: "announce_iteration" }]);
  assert.deepEqual(step(init(), logged())[1], []);
  const [state, effects] = step(init(), { type: "experiment_initialized", reinit: false });
  assert.equal(state.phase, "running");
  assert.deepEqual(effects, [{ type: "record", mode: "on" }, { type: "announce_iteration" }]);
  assert.deepEqual(step(state, { type: "experiment_initialized", reinit: true })[1], [{ type: "record", mode: "on" }]);
});

test("session files: appearing recovers the mode, disappearing stops it", () => {
  const seen = { type: "files_observed", present: true, mode: "on", atTurnEnd: true };
  const [waiting, reload] = step(init(), seen);
  assert.deepEqual(reload, [{ type: "reload_session", atTurnEnd: true }]);
  const [state, effects] = step(waiting, { type: "session_reloaded", busy: true, aborting: false, failureStreak: 0, atTurnEnd: true });
  assert.equal(state.phase, "running");
  assert.deepEqual(types(effects), ["record", "notify", "repair_turn"]);
  assert.deepEqual(step(state, seen)[1], [], "recover only once");
  assert.deepEqual(step(init(), { ...seen, mode: "off" })[1], [], "a manual off wins");
  assert.equal(step(init(), { ...seen, mode: "paused" })[0].phase, "paused", "as a reload would restore it");

  const gone = { type: "files_observed", present: false, mode: "off", atTurnEnd: true };
  assert.deepEqual(step(state, gone), [{ phase: "off", filesSeen: false }, [{ type: "abort" }]]);
  assert.equal(step(step(state, { type: "pause_requested", busy: false })[0], gone)[0].phase, "off");
});

test("a restore forgets files that are gone, so a later start is not taken for their deletion", () => {
  // Found by TLC (SeesFiles): delete .auto, navigate the session tree, start again.
  const withFiles = step(init(), { type: "session_restored", mode: "on", files: true })[0];
  const afterTree = step(withFiles, { type: "session_restored", mode: "off", files: false })[0];
  const started = step(afterTree, start({ playbook: false }))[0];
  const [state, effects] = step(started, { type: "files_observed", present: false, mode: "off", atTurnEnd: false });
  assert.equal(state.phase, "idle");
  assert.deepEqual(effects, []);
});

test("finalize stops, waits for the abort to settle, then loads the skill", () => {
  const finalize = { type: "finalize_requested", busy: true, logged: true, playbook: false };
  const [state, effects] = step(running(logged()), finalize);
  assert.equal(state.phase, "off");
  assert.deepEqual(types(effects), ["record", "abort", "stop_dashboard", "clear_ui", "notify", "await_idle", "notify", "load_finalize_skill"]);
  assert.deepEqual(types(step(init(), finalize)[1]), ["notify", "load_finalize_skill"]);
  assert.deepEqual(step(init(), { ...finalize, logged: false })[1], [{ type: "notify", message: "nothing_to_finalize" }]);
});

test("each phase carries only what it can use", () => {
  const fields = (state) => Object.keys(state).sort().join(" ");
  const on = running(logged());
  assert.equal(fields(on), "compacted filesSeen logged loggedThisTurn phase resumes sinceCompaction staleAbort");
  assert.equal(fields(step(on, settled(false))[0]), "compacted filesSeen phase resumes sinceCompaction staleAbort");
  assert.equal(fields(step(on, settled(true))[0]), "filesSeen phase sinceCompaction");
  assert.equal(fields(step(on, { type: "off_requested", busy: true, playbook: false })[0]), "filesSeen phase");
  // The create skill typed while the stopped run is still being aborted turns the loop on, and that abort does not pause it.
  const stopped = step(on, { type: "off_requested", busy: true, playbook: false })[0];
  const again = step(stopped, { type: "create_skill_invoked", busy: true, aborting: true })[0];
  assert.equal(step(again, settled(true))[0].phase, "idle");
  // What the conversation holds outlives a pause; what the run held does not.
  const resumed = run([settled(true), start(), AGENT_START], on).state;
  assert.deepEqual([resumed.sinceCompaction, resumed.logged, resumed.loggedThisTurn, resumed.resumes], [1, false, false, 0]);
});

test("a restore rebuilds the mode from what was recorded", () => {
  assert.equal(step(init(), { type: "session_restored", mode: "on", files: true })[0].phase, "idle");
  assert.equal(step(running(logged()), { type: "session_restored", mode: "paused", files: true })[0].phase, "paused");
  assert.deepEqual(step(running(logged()), { type: "session_restored", mode: "off", files: false })[0], init());
});

test("random event sequences keep the machine's invariants", () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (items) => items[Math.floor(rand() * items.length)];
  const bool = () => rand() > 0.5;
  const outcome = () => pick(["completed", "aborted", "error"]);
  const streak = () => pick([0, 0, 0, 21]);
  const events = [
    () => ({ type: "session_restored", mode: pick(["on", "paused", "off"]), files: bool() }),
    () => ({ type: "files_observed", present: bool(), mode: pick(["on", "paused", "off"]), atTurnEnd: bool() }),
    () => ({ type: "session_reloaded", busy: bool(), aborting: bool(), failureStreak: streak(), atTurnEnd: bool() }),
    () => AGENT_START,
    () => turnEnd({ outcome: outcome(), compactEvery: pick([null, 1, 2]), contextOverLimit: bool(), failureStreak: streak(), playbook: bool() }),
    () => beforeSettle({ outcome: outcome(), failureStreak: streak(), playbook: bool() }),
    () => settled(bool()),
    () => compact({ reason: pick(["manual", "threshold", "overflow"]), willRetry: bool(), idle: bool() }),
    () => ({ type: "session_compact_failed" }),
    () => ({ type: "experiment_initialized", reinit: bool() }),
    () => logged({ limitReached: rand() > 0.85, playbook: bool() }),
    () => ({ type: "create_skill_invoked", busy: bool(), aborting: bool() }),
    () => start({ aborting: bool(), resume: bool(), resumable: bool(), playbook: bool() }),
    () => ({ type: "pause_requested", busy: bool() }),
    () => ({ type: "off_requested", busy: bool(), playbook: bool() }),
    () => ({ type: "clear_requested", busy: bool(), playbook: bool() }),
    () => ({ type: "finalize_requested", busy: bool(), logged: bool(), playbook: bool() }),
  ];
  const lifecycle = new Set(["agent_start", "turn_end", "agent_before_settle", "agent_settled", "session_compact", "session_compact_failed"]);

  for (let trial = 0; trial < 500; trial++) {
    let state = init();
    for (let i = 0; i < 60; i++) {
      const event = pick(events)();
      const [next, effects] = step(state, event);
      const continued = effects.some((effect) => effect.type === "continue");

      assert.deepEqual(step(state, event), [next, effects], "step is a function of its arguments");
      if (!isOn(state)) assert.equal(continued, false, "a loop that is not on never continues");
      if (lifecycle.has(event.type) && !isOn(state)) assert.equal(isOn(next), false, "Pi's run never revives a loop");
      if ("outcome" in event && event.outcome !== "completed") assert.equal(continued, false);
      if ("failureStreak" in event && event.failureStreak > LIMITS.failureStreak) assert.equal(continued, false);
      if (event.type === "agent_settled") assert.notEqual(next.phase, "running");
      if (event.type === "agent_settled" && isOn(next)) assert.equal(next.staleAbort, false);
      if (next.phase === "paused" && isOn(state) && event.type !== "session_restored") assert.ok(effects.some((e) => e.type === "record" && e.mode === "paused"), "every pause is recorded");
      state = next;
    }
  }
});
