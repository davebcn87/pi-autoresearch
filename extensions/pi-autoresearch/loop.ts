/**
 * The autoresearch loop's lifecycle, as one pure state machine.
 *
 *   event ──▶ step(state, event) ──▶ new state
 *     ▲              │
 *     │              ▼ effects
 *     └───────── perform(effect)      (index.ts: the only place I/O happens)
 *
 * `step` decides everything about the lifecycle and does nothing: no clock, no
 * file system, no Pi. What it needs to know arrives in the `Event` (read at the
 * edge, in index.ts) or is already in `State`; what it wants done leaves as an
 * `Effect`. The same state and event always give the same answer, so every
 * transition can be tested in one line, replayed from a trace, and held to the
 * TLA+ model in formal/Loop.tla, whose names are the ones used here.
 */

// ---------------------------------------------------------------------------
// State: what the loop remembers
// ---------------------------------------------------------------------------

/** What an engaged loop keeps count of. A pause keeps it; a stop forgets it. */
export interface Counts {
  /** An experiment was logged since the run last continued or settled. A run that only chats never continues itself. */
  readonly logged: boolean;
  /** Experiments logged since the last compaction. */
  readonly sinceCompaction: number;
  /** Continuations the loop asked for since the user last started it. */
  readonly resumes: number;
  /** An experiment was logged in the turn in progress: the only turn that ends with a clean tree. */
  readonly loggedThisTurn: boolean;
}

export type State =
  /** Autoresearch mode is off. */
  | { readonly phase: "off"; readonly filesSeen: boolean }
  /** Off, and waiting for the run it aborted to settle. Late events must not revive it. */
  | { readonly phase: "stopping"; readonly filesSeen: boolean }
  /** Off for now, visibly, until the user resumes. */
  | { readonly phase: "paused"; readonly filesSeen: boolean; readonly counts: Counts }
  /**
   * On. `running` while the loop believes a Pi run is in flight; `compacted` once Pi auto-compacted during it;
   * `staleAbort` when it was turned on while a run was already being aborted, whose settling is not a pause.
   */
  | {
      readonly phase: "idle" | "running";
      readonly filesSeen: boolean;
      readonly counts: Counts;
      readonly compacted: boolean;
      readonly staleAbort: boolean;
    };

type Engaged = Extract<State, { phase: "idle" | "running" }>;

export function init(): State {
  return { phase: "off", filesSeen: false };
}

/** The experiment tools, the prompt section and the iteration stopwatch exist exactly while this holds. */
export function isOn(state: State): state is Engaged {
  return state.phase === "idle" || state.phase === "running";
}

// ---------------------------------------------------------------------------
// Event: what can happen to it
// ---------------------------------------------------------------------------

export type Outcome = "completed" | "aborted" | "error";
export type Mode = "on" | "paused" | "off";

export type Event =
  // The session: what was persisted, and what is on disk.
  | { readonly type: "session_restored"; readonly mode: Mode; readonly files: boolean }
  /** `mode` is what a reload would restore right now, from the recorded decision and the files. */
  | { readonly type: "files_observed"; readonly present: boolean; readonly mode: Mode; readonly atTurnEnd: boolean }
  /** The reply to `reload_session`. */
  | {
      readonly type: "session_reloaded";
      readonly busy: boolean;
      readonly aborting: boolean;
      readonly failureStreak: number;
      readonly atTurnEnd: boolean;
    }
  // Pi's run.
  | { readonly type: "agent_start" }
  | {
      readonly type: "turn_end";
      readonly outcome: Outcome;
      readonly compactEvery: number | null;
      readonly contextOverLimit: boolean;
      readonly failureStreak: number;
      readonly playbook: boolean;
    }
  | { readonly type: "agent_before_settle"; readonly outcome: Outcome; readonly failureStreak: number; readonly playbook: boolean }
  | { readonly type: "agent_settled"; readonly aborted: boolean }
  | {
      readonly type: "session_compact";
      readonly reason: "manual" | "threshold" | "overflow";
      readonly willRetry: boolean;
      readonly idle: boolean;
    }
  | { readonly type: "session_compact_failed" }
  // The tools.
  | { readonly type: "experiment_initialized"; readonly reinit: boolean }
  | { readonly type: "experiment_logged"; readonly limitReached: boolean; readonly playbook: boolean }
  // The user.
  | { readonly type: "create_skill_invoked"; readonly busy: boolean; readonly aborting: boolean }
  | {
      readonly type: "start_requested";
      /** The run in flight is already being aborted. */
      readonly aborting: boolean;
      readonly resume: boolean;
      readonly resumable: boolean;
      readonly playbook: boolean;
      readonly goal: string;
    }
  | { readonly type: "pause_requested"; readonly busy: boolean }
  | { readonly type: "off_requested"; readonly busy: boolean; readonly playbook: boolean }
  | { readonly type: "clear_requested"; readonly busy: boolean; readonly playbook: boolean }
  | { readonly type: "finalize_requested"; readonly busy: boolean; readonly logged: boolean; readonly playbook: boolean };

// ---------------------------------------------------------------------------
// Effect: what it wants done
// ---------------------------------------------------------------------------

export type Notice =
  | "paused"
  | "off"
  | "off_aborting"
  | "finalized"
  | "loading_finalize"
  | "nothing_to_finalize"
  | "nothing_to_resume"
  | "already_active"
  | "started_with_playbook"
  | "started_with_create_skill"
  | "create_skill_started"
  | "recovered";

export type Effect =
  /** Abort Pi's run in flight. */
  | { readonly type: "abort" }
  /** Persist the mode in the session, so a reload restores it. */
  | { readonly type: "record"; readonly mode: Mode }
  | { readonly type: "notify"; readonly message: Notice }
  | { readonly type: "notify_stopped"; readonly limit: "resumes" | "failures"; readonly count: number }
  /** Ask Pi for one more request at this boundary; `compact` replaces the conversation with a summary first. */
  | { readonly type: "continue"; readonly turn: number; readonly compact: boolean; readonly compacted: boolean }
  /** Ask Pi for one turn that tells the agent the tools just became available. */
  | { readonly type: "repair_turn" }
  /** Reload the experiment log from disk; answered by `session_reloaded`. */
  | { readonly type: "reload_session"; readonly atTurnEnd: boolean }
  /** Run the `before` hook for the next iteration and steer the agent with its output. */
  | { readonly type: "announce_iteration" }
  /** Send the message that starts the loop. */
  | { readonly type: "kickoff"; readonly playbook: boolean; readonly goal: string }
  | { readonly type: "stop_dashboard" }
  | { readonly type: "clear_ui" }
  /** Forget the experiments and delete the log. */
  | { readonly type: "clear_log"; readonly paused: boolean }
  /** Wait until Pi's run has settled. */
  | { readonly type: "await_idle" }
  | { readonly type: "load_finalize_skill" };

export type Transition = readonly [State, readonly Effect[]];

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface Limits {
  /** Continuations before the loop stops itself until the user starts it again. */
  readonly resumes: number;
  /** Consecutive discards or crashes the loop tolerates before it stops itself. */
  readonly failureStreak: number;
}

export const LIMITS: Limits = { resumes: 200, failureStreak: 20 };

export type StopCause = { readonly limit: "resumes" | "failures"; readonly count: number };

export function stopCause(limits: Limits, resumes: number, failureStreak: number): StopCause | null {
  if (resumes >= limits.resumes) return { limit: "resumes", count: limits.resumes };
  if (failureStreak > limits.failureStreak) return { limit: "failures", count: failureStreak };
  return null;
}

// ---------------------------------------------------------------------------
// step: the logic, and nothing else
// ---------------------------------------------------------------------------

const NONE: readonly Effect[] = [];
const ABORT: Effect = { type: "abort" };
const ZERO: Counts = { logged: false, sinceCompaction: 0, resumes: 0, loggedThisTurn: false };

type Seen = { readonly filesSeen: boolean };

const off = (s: Seen): State => ({ phase: "off", filesSeen: s.filesSeen });
const stopping = (s: Seen): State => ({ phase: "stopping", filesSeen: s.filesSeen });
const paused = (s: Seen, counts: Counts): State => ({ phase: "paused", filesSeen: s.filesSeen, counts });
/** `staleAbort` is carried from an engaged state unless given. */
const engaged = (
  phase: Engaged["phase"],
  s: Seen | State,
  counts: Counts,
  compacted: boolean,
  staleAbort: boolean = "staleAbort" in s && s.staleAbort,
): State => ({ phase, filesSeen: s.filesSeen, counts, compacted, staleAbort });

const countsOf = (state: State): Counts =>
  state.phase === "off" || state.phase === "stopping" ? ZERO : state.counts;

const record = (mode: Mode): Effect => ({ type: "record", mode });
const notify = (message: Notice): Effect => ({ type: "notify", message });
const stopped = (cause: StopCause): Effect => ({ type: "notify_stopped", ...cause });
const stay = (state: State): Transition => [state, NONE];

/** The machine at production's limits. */
export const step = stepWithin(LIMITS);

export function stepWithin(limits: Limits): (state: State, event: Event) => Transition {
  const causeToStop = (counts: Counts, failureStreak: number) =>
    stopCause(limits, counts.resumes, failureStreak);

  return function step(state, event) {
    switch (event.type) {
      case "session_restored":
        return restored(state, event.mode, event.files);
      case "files_observed":
        return filesObserved(state, event.present, event.mode, event.atTurnEnd);
      case "session_reloaded":
        return reloaded(state, event);
      case "agent_start":
        return isOn(state) ? stay({ ...state, phase: "running" }) : stay(state);
      case "turn_end":
        return turnEnded(state, event);
      case "agent_before_settle":
        return beforeSettle(state, event);
      case "agent_settled":
        return settled(state, event.aborted);
      case "session_compact":
        return compactedBy(state, event);
      case "session_compact_failed":
        return isOn(state) ? stay({ ...state, compacted: false }) : stay(state);
      case "experiment_initialized":
        return initialized(state, event.reinit);
      case "experiment_logged":
        return logged(state, event.limitReached, event.playbook);
      case "create_skill_invoked":
        return createSkillInvoked(state, event.busy, event.aborting);
      case "start_requested":
        return startRequested(state, event);
      case "pause_requested":
        return pauseRequested(state, event.busy, [notify("paused")]);
      case "off_requested":
        return event.playbook
          ? pauseRequested(state, event.busy, [notify("paused")])
          : stopRequested(state, event.busy, [
              { type: "stop_dashboard" },
              { type: "clear_ui" },
              notify(event.busy ? "off_aborting" : "off"),
            ]);
      case "clear_requested":
        return event.playbook
          ? pauseRequested(state, event.busy, [{ type: "clear_log", paused: true }])
          : stopRequested(state, event.busy, [{ type: "clear_log", paused: false }]);
      case "finalize_requested":
        return finalizeRequested(state, event.busy, event.logged, event.playbook);
    }
  };

  // --- the session -------------------------------------------------------

  function restored(state: State, mode: Mode, files: boolean): Transition {
    const seen = { filesSeen: state.filesSeen || files };
    if (mode === "on") return stay(engaged("idle", seen, ZERO, false));
    if (mode === "paused") return stay(paused(seen, ZERO));
    return stay(off(seen));
  }

  function filesObserved(state: State, present: boolean, mode: Mode, atTurnEnd: boolean): Transition {
    if (!present) {
      if (!state.filesSeen) return stay(state);
      // Deleting .auto is an explicit stop, from a paused session too.
      const gone = { filesSeen: false };
      return state.phase === "running" ? [stopping(gone), [ABORT]] : stay(off(gone));
    }
    const seen: State = { ...state, filesSeen: true };
    // Files that appear bring the session back as a reload would, so the two never disagree.
    if (state.phase !== "off" || mode === "off") return stay(seen);
    if (mode === "paused") return stay(paused(seen, ZERO));
    return [seen, [{ type: "reload_session", atTurnEnd }]];
  }

  function reloaded(state: State, event: Extract<Event, { type: "session_reloaded" }>): Transition {
    const { busy, aborting, failureStreak, atTurnEnd } = event;
    if (state.phase !== "off") return stay(state);
    // One repair turn, not a fake logged experiment: the chat-only gate still
    // decides every continuation after it.
    const repair = atTurnEnd && causeToStop(ZERO, failureStreak) === null;
    return [
      engaged(busy ? "running" : "idle", state, ZERO, false, aborting),
      [record("on"), notify("recovered"), ...(repair ? [{ type: "repair_turn" } as const] : [])],
    ];
  }

  // --- Pi's run ----------------------------------------------------------

  function turnEnded(state: State, event: Extract<Event, { type: "turn_end" }>): Transition {
    if (state.phase === "off" || state.phase === "stopping") return stay(state);
    const counts: Counts = { ...state.counts, loggedThisTurn: false };
    if (state.phase === "paused") return stay(paused(state, counts));

    const ended: Engaged = { ...state, counts };
    const cleanBoundary = state.counts.loggedThisTurn && state.phase === "running" && event.outcome === "completed";
    if (!cleanBoundary) return stay(ended);

    const dueByCount = event.compactEvery !== null && counts.sinceCompaction >= event.compactEvery;
    const dueByTokens = event.contextOverLimit && counts.sinceCompaction > 0;
    if (!dueByCount && !dueByTokens) return stay(ended);

    // The iteration after a compaction must log its own experiment to continue.
    const fresh: Counts = { ...counts, logged: false, sinceCompaction: 0 };
    const cause = causeToStop(counts, event.failureStreak);
    if (cause) {
      return event.playbook
        ? [paused(state, fresh), [record("paused"), stopped(cause)]]
        : [engaged("running", state, fresh, false), [stopped(cause)]];
    }
    const turn = counts.resumes + 1;
    return [
      engaged("running", state, { ...fresh, resumes: turn }, false),
      [{ type: "continue", turn, compact: true, compacted: true }],
    ];
  }

  function beforeSettle(state: State, event: Extract<Event, { type: "agent_before_settle" }>): Transition {
    if (!isOn(state)) return stay(state);
    const counts: Counts = { ...state.counts, logged: false };

    // Pi has exhausted its own retries by now. An error is not permission to
    // send a new prompt and start them over.
    if (event.outcome !== "completed") return [paused(state, counts), [record("paused")]];

    if (!state.compacted && !state.counts.logged) return stay(engaged("idle", state, state.counts, false));

    const cause = causeToStop(counts, event.failureStreak);
    if (cause) {
      return event.playbook
        ? [paused(state, counts), [record("paused"), stopped(cause)]]
        : [engaged("idle", state, counts, false), [stopped(cause)]];
    }
    const turn = counts.resumes + 1;
    return [
      engaged("running", state, { ...counts, resumes: turn }, false),
      [{ type: "continue", turn, compact: false, compacted: state.compacted }],
    ];
  }

  function settled(state: State, aborted: boolean): Transition {
    if (state.phase === "off") return stay(state);
    if (state.phase === "stopping") return stay(off(state));
    const counts: Counts = { ...state.counts, logged: false };
    if (state.phase === "paused") return stay(paused(state, counts));
    // Esc is a pause, not a failed iteration: nothing restarts until the user says so.
    // An abort from before the loop was turned on is not that Esc.
    if (aborted && !state.staleAbort) return [paused(state, counts), [record("paused")]];
    return stay(engaged("idle", state, counts, false, false));
  }

  function compactedBy(state: State, event: Extract<Event, { type: "session_compact" }>): Transition {
    if (state.phase === "off" || state.phase === "stopping") return stay(state);
    const counts: Counts = { ...state.counts, sinceCompaction: 0 };
    if (state.phase === "paused") return stay(paused(state, counts));
    if (event.willRetry) return stay({ ...state, counts });
    // A manual or idle compaction is not a boundary Pi continues from, and a
    // run launched from here could race Esc. The user resumes explicitly.
    if (event.reason === "manual" || (state.phase !== "running" && event.idle)) {
      return [paused(state, counts), [record("paused")]];
    }
    return stay({ ...state, counts, compacted: true });
  }

  // --- the tools ---------------------------------------------------------

  function initialized(state: State, reinit: boolean): Transition {
    const kept = countsOf(state);
    const counts = reinit ? { ...kept, sinceCompaction: 0 } : kept;
    return [
      engaged("running", state, counts, false),
      [record("on"), ...(isOn(state) ? [] : [{ type: "announce_iteration" } as const])],
    ];
  }

  function logged(state: State, limitReached: boolean, playbook: boolean): Transition {
    // A run_experiment still in flight when the loop was paused or stopped
    // logs its result, and changes nothing else: the user's decision stands.
    if (!isOn(state)) return stay(state);
    if (limitReached) {
      // A limit must not leave a playbook-backed loop silently off.
      return playbook
        ? [paused(state, ZERO), [record("paused"), ABORT]]
        : [stopping(state), [record("off"), ABORT]];
    }
    const counts: Counts = {
      ...state.counts,
      logged: true,
      sinceCompaction: state.counts.sinceCompaction + 1,
      loggedThisTurn: true,
    };
    return [engaged("running", state, counts, state.compacted), [{ type: "announce_iteration" }]];
  }

  // --- the user ----------------------------------------------------------

  function createSkillInvoked(state: State, busy: boolean, aborting: boolean): Transition {
    if (isOn(state) || state.phase === "stopping") return stay(state);
    return [
      engaged(busy ? "running" : "idle", state, { ...countsOf(state), resumes: 0 }, false, aborting),
      [record("on"), notify("create_skill_started")],
    ];
  }

  function startRequested(state: State, event: Extract<Event, { type: "start_requested" }>): Transition {
    if (event.resume && !event.resumable) return [state, [notify("nothing_to_resume")]];
    if (isOn(state)) return [state, [notify("already_active")]];
    // An aborted run never drains its queue: the kickoff waits for it to settle.
    return [
      engaged("idle", state, { ...countsOf(state), resumes: 0 }, false, event.aborting),
      [
        record("on"),
        notify(event.playbook ? "started_with_playbook" : "started_with_create_skill"),
        ...(event.aborting ? [{ type: "await_idle" } as const] : []),
        { type: "kickoff", playbook: event.playbook, goal: event.goal },
      ],
    ];
  }

  function abortIfRunning(state: State, busy: boolean): readonly Effect[] {
    return busy || state.phase === "running" ? [ABORT] : NONE;
  }

  function pauseRequested(state: State, busy: boolean, then: readonly Effect[]): Transition {
    return [
      paused(state, { ...ZERO, resumes: countsOf(state).resumes }),
      [record("paused"), ...abortIfRunning(state, busy), ...then],
    ];
  }

  function stopRequested(state: State, busy: boolean, then: readonly Effect[]): Transition {
    const aborting = abortIfRunning(state, busy);
    return [aborting.length > 0 ? stopping(state) : off(state), [record("off"), ...aborting, ...then]];
  }

  function finalizeRequested(state: State, busy: boolean, hasLoggedRun: boolean, playbook: boolean): Transition {
    // An aborted run never drains its queue, so the skill is sent only once the abort has settled.
    const stopAndSettle = (): Transition =>
      stopRequested(state, busy, [
        { type: "stop_dashboard" },
        { type: "clear_ui" },
        notify("finalized"),
        { type: "await_idle" },
      ]);
    if (!hasLoggedRun) return playbook ? stopAndSettle() : [state, [notify("nothing_to_finalize")]];
    const [next, effects] = isOn(state) || state.phase === "paused" ? stopAndSettle() : stay(state);
    return [next, [...effects, notify("loading_finalize"), { type: "load_finalize_skill" }]];
  }
}
