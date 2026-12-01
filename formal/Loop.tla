-------------------------------- MODULE Loop --------------------------------
(* The autoresearch loop's lifecycle machine: extensions/pi-autoresearch/loop.ts,
   written a second time. Step(s, e) is `step`: the state after event e and the
   effects it asks for. The names are the code's, field for field, so a state,
   an event or an effect reads the same in both.

   Nothing here moves by itself. LoopTable.tla lists every row of Step, and
   tests/loop-model.test.mjs holds the real `step` to each one. LoopInPi.tla puts
   Step inside Pi and a user, and checks what the user is promised. *)
EXTENDS Naturals, Sequences

CONSTANTS
    ResumeLimit,    \* LIMITS.resumes: continuations before the loop stops itself
    FailureLimit    \* LIMITS.failureStreak: consecutive discards or crashes it tolerates

----------------------------------------------------------------------------
(* State *)

Zero == [logged |-> FALSE, sinceCompaction |-> 0, resumes |-> 0, loggedThisTurn |-> FALSE]

InitState == [phase |-> "off", filesSeen |-> FALSE]

IsOn(s) == s.phase \in {"idle", "running"}

Off(s)      == [phase |-> "off", filesSeen |-> s.filesSeen]
Stopping(s) == [phase |-> "stopping", filesSeen |-> s.filesSeen]
Paused(s, counts) == [phase |-> "paused", filesSeen |-> s.filesSeen, counts |-> counts]
EngagedWith(phase, s, counts, compacted, staleAbort) ==
    [phase |-> phase, filesSeen |-> s.filesSeen, counts |-> counts, compacted |-> compacted,
     staleAbort |-> staleAbort]
\* staleAbort is carried from an engaged state.
Engaged(phase, s, counts, compacted) ==
    EngagedWith(phase, s, counts, compacted, IF IsOn(s) THEN s.staleAbort ELSE FALSE)

CountsOf(s) == IF s.phase \in {"off", "stopping"} THEN Zero ELSE s.counts

----------------------------------------------------------------------------
(* Effect *)

Abort         == [type |-> "abort"]
Record(mode)  == [type |-> "record", mode |-> mode]
Notify(m)     == [type |-> "notify", message |-> m]
Continue(turn, compact, compacted) ==
    [type |-> "continue", turn |-> turn, compact |-> compact, compacted |-> compacted]
RepairTurn       == [type |-> "repair_turn"]
ReloadSession(t) == [type |-> "reload_session", atTurnEnd |-> t]
Announce         == [type |-> "announce_iteration"]
Kickoff(p, goal) == [type |-> "kickoff", playbook |-> p, goal |-> goal]
StopDashboard    == [type |-> "stop_dashboard"]
ClearUi          == [type |-> "clear_ui"]
ClearLog(paused) == [type |-> "clear_log", paused |-> paused]
AwaitIdle        == [type |-> "await_idle"]
LoadFinalize     == [type |-> "load_finalize_skill"]

To(s, fx) == [state |-> s, fx |-> fx]
Stay(s)   == To(s, <<>>)

----------------------------------------------------------------------------
(* Limits *)

NoCause == [limit |-> "none", count |-> 0]

StopCause(resumes, failureStreak) ==
    IF resumes >= ResumeLimit THEN [limit |-> "resumes", count |-> ResumeLimit]
    ELSE IF failureStreak > FailureLimit THEN [limit |-> "failures", count |-> failureStreak]
    ELSE NoCause

Stopped(cause) == [type |-> "notify_stopped", limit |-> cause.limit, count |-> cause.count]

----------------------------------------------------------------------------
(* The session *)

OnRestored(s, e) ==
    LET seen == [filesSeen |-> s.filesSeen \/ e.files] IN
    CASE e.mode = "on"     -> Stay(EngagedWith("idle", seen, Zero, FALSE, FALSE))
      [] e.mode = "paused" -> Stay(Paused(seen, Zero))
      [] OTHER             -> Stay(Off(seen))

\* Deleting .auto is an explicit stop, from a paused session too. Files that
\* appear bring the session back as a reload would: e.mode is what it would restore.
OnFilesObserved(s, e) ==
    IF ~e.present
    THEN IF ~s.filesSeen THEN Stay(s)
         ELSE LET gone == [filesSeen |-> FALSE] IN
              IF s.phase = "running" THEN To(Stopping(gone), <<Abort>>) ELSE Stay(Off(gone))
    ELSE LET seen == [s EXCEPT !.filesSeen = TRUE] IN
         IF s.phase # "off" \/ e.mode = "off" THEN Stay(seen)
         ELSE IF e.mode = "paused" THEN Stay(Paused(seen, Zero))
         ELSE To(seen, <<ReloadSession(e.atTurnEnd)>>)

OnReloaded(s, e) ==
    IF s.phase # "off" THEN Stay(s)
    ELSE LET repair == e.atTurnEnd /\ StopCause(0, e.failureStreak) = NoCause IN
         To(EngagedWith(IF e.busy THEN "running" ELSE "idle", s, Zero, FALSE, e.aborting),
            <<Record("on"), Notify("recovered")>> \o (IF repair THEN <<RepairTurn>> ELSE <<>>))

----------------------------------------------------------------------------
(* Pi's run *)

OnAgentStart(s) == IF IsOn(s) THEN Stay([s EXCEPT !.phase = "running"]) ELSE Stay(s)

\* A compaction is only asked for at the end of a turn that logged an experiment:
\* the only boundary where the tree is committed or reverted.
OnTurnEnd(s, e) ==
    IF s.phase \in {"off", "stopping"} THEN Stay(s)
    ELSE LET counts == [s.counts EXCEPT !.loggedThisTurn = FALSE] IN
    IF s.phase = "paused" THEN Stay(Paused(s, counts))
    ELSE LET clean == s.counts.loggedThisTurn /\ s.phase = "running" /\ e.outcome = "completed"
             due   == \/ (e.compactEvery # 0 /\ counts.sinceCompaction >= e.compactEvery)
                      \/ (e.contextOverLimit /\ counts.sinceCompaction > 0)
             fresh == [counts EXCEPT !.logged = FALSE, !.sinceCompaction = 0]
             cause == StopCause(counts.resumes, e.failureStreak)
             turn  == counts.resumes + 1
         IN
         IF ~(clean /\ due) THEN Stay([s EXCEPT !.counts = counts])
         ELSE IF cause # NoCause
              THEN IF e.playbook
                   THEN To(Paused(s, fresh), <<Record("paused"), Stopped(cause)>>)
                   ELSE To(Engaged("running", s, fresh, FALSE), <<Stopped(cause)>>)
              ELSE To(Engaged("running", s, [fresh EXCEPT !.resumes = turn], FALSE),
                      <<Continue(turn, TRUE, TRUE)>>)

\* A run that only chatted never continues itself. An error has already used
\* up Pi's retries, so it pauses instead of starting them over.
OnBeforeSettle(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE LET counts == [s.counts EXCEPT !.logged = FALSE]
             cause  == StopCause(counts.resumes, e.failureStreak)
             turn   == counts.resumes + 1
         IN
         IF e.outcome # "completed" THEN To(Paused(s, counts), <<Record("paused")>>)
         ELSE IF ~s.compacted /\ ~s.counts.logged THEN Stay(Engaged("idle", s, s.counts, FALSE))
         ELSE IF cause # NoCause
              THEN IF e.playbook
                   THEN To(Paused(s, counts), <<Record("paused"), Stopped(cause)>>)
                   ELSE To(Engaged("idle", s, counts, FALSE), <<Stopped(cause)>>)
              ELSE To(Engaged("running", s, [counts EXCEPT !.resumes = turn], FALSE),
                      <<Continue(turn, FALSE, s.compacted)>>)

\* Esc is a pause: nothing restarts until the user says so. An abort from before
\* the loop was turned on is not that Esc.
OnSettled(s, e) ==
    CASE s.phase = "off"      -> Stay(s)
      [] s.phase = "stopping" -> Stay(Off(s))
      [] OTHER ->
         LET counts == [s.counts EXCEPT !.logged = FALSE] IN
         IF s.phase = "paused" THEN Stay(Paused(s, counts))
         ELSE IF e.aborted /\ ~s.staleAbort THEN To(Paused(s, counts), <<Record("paused")>>)
         ELSE Stay(EngagedWith("idle", s, counts, FALSE, FALSE))

OnCompacted(s, e) ==
    IF s.phase \in {"off", "stopping"} THEN Stay(s)
    ELSE LET counts == [s.counts EXCEPT !.sinceCompaction = 0] IN
         IF s.phase = "paused" THEN Stay(Paused(s, counts))
         ELSE IF e.willRetry THEN Stay([s EXCEPT !.counts = counts])
         ELSE IF e.reason = "manual" \/ (s.phase # "running" /\ e.idle)
              THEN To(Paused(s, counts), <<Record("paused")>>)
              ELSE Stay([s EXCEPT !.counts = counts, !.compacted = TRUE])

OnCompactFailed(s) == IF IsOn(s) THEN Stay([s EXCEPT !.compacted = FALSE]) ELSE Stay(s)

----------------------------------------------------------------------------
(* The tools *)

OnInitialized(s, e) ==
    LET kept   == CountsOf(s)
        counts == IF e.reinit THEN [kept EXCEPT !.sinceCompaction = 0] ELSE kept
    IN To(Engaged("running", s, counts, FALSE),
          <<Record("on")>> \o (IF IsOn(s) THEN <<>> ELSE <<Announce>>))

\* A run_experiment still in flight when the loop was paused or stopped changes
\* nothing. An iteration limit must not leave a playbook-backed loop silently off.
OnLogged(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE IF e.limitReached
         THEN IF e.playbook THEN To(Paused(s, Zero), <<Record("paused"), Abort>>)
              ELSE To(Stopping(s), <<Record("off"), Abort>>)
    ELSE To(Engaged("running", s,
                    [s.counts EXCEPT !.logged = TRUE,
                                     !.sinceCompaction = @ + 1,
                                     !.loggedThisTurn = TRUE],
                    s.compacted),
            <<Announce>>)

----------------------------------------------------------------------------
(* The user *)

OnCreateSkill(s, e) ==
    IF IsOn(s) \/ s.phase = "stopping" THEN Stay(s)
    ELSE To(EngagedWith(IF e.busy THEN "running" ELSE "idle", s, [CountsOf(s) EXCEPT !.resumes = 0],
                        FALSE, e.aborting),
            <<Record("on"), Notify("create_skill_started")>>)

OnStart(s, e) ==
    IF e.resume /\ ~e.resumable THEN To(s, <<Notify("nothing_to_resume")>>)
    ELSE IF IsOn(s) THEN To(s, <<Notify("already_active")>>)
    \* An aborted run never drains its queue: the kickoff waits for it to settle.
    ELSE To(EngagedWith("idle", s, [CountsOf(s) EXCEPT !.resumes = 0], FALSE, e.aborting),
            <<Record("on"),
              Notify(IF e.playbook THEN "started_with_playbook" ELSE "started_with_create_skill")>>
            \o (IF e.aborting THEN <<AwaitIdle>> ELSE <<>>)
            \o <<Kickoff(e.playbook, e.goal)>>)

AbortIfRunning(s, busy) == IF busy \/ s.phase = "running" THEN <<Abort>> ELSE <<>>

OnPause(s, busy, then) ==
    To(Paused(s, [Zero EXCEPT !.resumes = CountsOf(s).resumes]),
       <<Record("paused")>> \o AbortIfRunning(s, busy) \o then)

OnStop(s, busy, then) ==
    LET aborting == AbortIfRunning(s, busy) IN
    To(IF aborting # <<>> THEN Stopping(s) ELSE Off(s), <<Record("off")>> \o aborting \o then)

OnOffRequested(s, e) ==
    IF e.playbook THEN OnPause(s, e.busy, <<Notify("paused")>>)
    ELSE OnStop(s, e.busy, <<StopDashboard, ClearUi, Notify(IF e.busy THEN "off_aborting" ELSE "off")>>)

OnClearRequested(s, e) ==
    IF e.playbook THEN OnPause(s, e.busy, <<ClearLog(TRUE)>>) ELSE OnStop(s, e.busy, <<ClearLog(FALSE)>>)

\* An aborted run never drains its queue, so the skill is sent once the abort has settled.
OnFinalize(s, e) ==
    LET settle == OnStop(s, e.busy, <<StopDashboard, ClearUi, Notify("finalized"), AwaitIdle>>)
        stop   == IF IsOn(s) \/ s.phase = "paused" THEN settle ELSE Stay(s)
    IN IF ~e.logged
       THEN IF e.playbook THEN settle ELSE To(s, <<Notify("nothing_to_finalize")>>)
       ELSE To(stop.state, stop.fx \o <<Notify("loading_finalize"), LoadFinalize>>)

----------------------------------------------------------------------------
(* step *)

Step(s, e) ==
    CASE e.type = "session_restored"       -> OnRestored(s, e)
      [] e.type = "files_observed"         -> OnFilesObserved(s, e)
      [] e.type = "session_reloaded"       -> OnReloaded(s, e)
      [] e.type = "agent_start"            -> OnAgentStart(s)
      [] e.type = "turn_end"               -> OnTurnEnd(s, e)
      [] e.type = "agent_before_settle"    -> OnBeforeSettle(s, e)
      [] e.type = "agent_settled"          -> OnSettled(s, e)
      [] e.type = "session_compact"        -> OnCompacted(s, e)
      [] e.type = "session_compact_failed" -> OnCompactFailed(s)
      [] e.type = "experiment_initialized" -> OnInitialized(s, e)
      [] e.type = "experiment_logged"      -> OnLogged(s, e)
      [] e.type = "create_skill_invoked"   -> OnCreateSkill(s, e)
      [] e.type = "start_requested"        -> OnStart(s, e)
      [] e.type = "pause_requested"        -> OnPause(s, e.busy, <<Notify("paused")>>)
      [] e.type = "off_requested"          -> OnOffRequested(s, e)
      [] e.type = "clear_requested"        -> OnClearRequested(s, e)
      [] e.type = "finalize_requested"     -> OnFinalize(s, e)

\* The runtime's loop: an event, then the reply to every effect that has one.
Run(s, e, reply) ==
    LET first == Step(s, e) IN
    IF \E i \in DOMAIN first.fx : first.fx[i].type = "reload_session"
    THEN LET second == Step(first.state, reply) IN To(second.state, first.fx \o second.fx)
    ELSE first

----------------------------------------------------------------------------
(* Every state and every event, at the model's sizes *)

CONSTANTS
    MaxSinceCompaction,  \* how far the model counts experiments since a compaction
    CompactEvery         \* the one compaction cadence the model tries (0 is "never")

CountsSet == [logged : BOOLEAN, sinceCompaction : 0..MaxSinceCompaction,
              resumes : 0..ResumeLimit, loggedThisTurn : BOOLEAN]

States ==
         [phase : {"off", "stopping"}, filesSeen : BOOLEAN]
    \cup [phase : {"paused"}, filesSeen : BOOLEAN, counts : CountsSet]
    \cup [phase : {"idle", "running"}, filesSeen : BOOLEAN, counts : CountsSet, compacted : BOOLEAN,
          staleAbort : BOOLEAN]

Outcomes == {"completed", "aborted", "error"}
Streaks  == {0, FailureLimit + 1}

Events ==
         [type : {"session_restored"}, mode : {"on", "paused", "off"}, files : BOOLEAN]
    \cup [type : {"files_observed"}, present : BOOLEAN, mode : {"on", "paused", "off"}, atTurnEnd : BOOLEAN]
    \cup [type : {"session_reloaded"}, busy : BOOLEAN, aborting : BOOLEAN, failureStreak : Streaks,
          atTurnEnd : BOOLEAN]
    \cup [type : {"agent_start"}]
    \cup [type : {"turn_end"}, outcome : Outcomes, compactEvery : {0, CompactEvery},
          contextOverLimit : BOOLEAN, failureStreak : Streaks, playbook : BOOLEAN]
    \cup [type : {"agent_before_settle"}, outcome : Outcomes, failureStreak : Streaks, playbook : BOOLEAN]
    \cup [type : {"agent_settled"}, aborted : BOOLEAN]
    \cup [type : {"session_compact"}, reason : {"manual", "threshold", "overflow"},
          willRetry : BOOLEAN, idle : BOOLEAN]
    \cup [type : {"session_compact_failed"}]
    \cup [type : {"experiment_initialized"}, reinit : BOOLEAN]
    \cup [type : {"experiment_logged"}, limitReached : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"create_skill_invoked"}, busy : BOOLEAN, aborting : BOOLEAN]
    \cup [type : {"start_requested"}, aborting : BOOLEAN, resume : BOOLEAN, resumable : BOOLEAN, playbook : BOOLEAN,
          goal : {"goal"}]
    \cup [type : {"pause_requested"}, busy : BOOLEAN]
    \cup [type : {"off_requested"}, busy : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"clear_requested"}, busy : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"finalize_requested"}, busy : BOOLEAN, logged : BOOLEAN, playbook : BOOLEAN]
=============================================================================
