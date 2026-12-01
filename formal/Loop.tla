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
(* State: three phases, each carrying only what it can use. The loop keeps no
   idea of its own of whether Pi is busy: the events that need it bring it. *)

InitState == [phase |-> "off", filesSeen |-> FALSE]

IsOn(s) == s.phase = "on"

Off(s) == [phase |-> "off", filesSeen |-> s.filesSeen]
Paused(s, sinceCompaction) ==
    [phase |-> "paused", filesSeen |-> s.filesSeen, sinceCompaction |-> sinceCompaction]

\* A loop that was just turned on: nothing counted yet but what the conversation holds.
TurnedOn(s, aborting) ==
    [phase |-> "on", filesSeen |-> s.filesSeen,
     sinceCompaction |-> IF s.phase = "off" THEN 0 ELSE s.sinceCompaction,
     resumes |-> 0, logged |-> FALSE, loggedThisTurn |-> FALSE, compacted |-> FALSE,
     staleAbort |-> aborting]

\* Between runs: nothing of the last run is left.
SettledDown(s) == [s EXCEPT !.logged = FALSE, !.loggedThisTurn = FALSE, !.compacted = FALSE]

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

OnRestored(e) ==
    LET seen == [phase |-> "off", filesSeen |-> e.files] IN
    CASE e.mode = "on"     -> Stay(TurnedOn(seen, FALSE))
      [] e.mode = "paused" -> Stay(Paused(seen, 0))
      [] OTHER             -> Stay(seen)

\* Deleting .auto is an explicit stop, from a paused session too: a run whose
\* turn just ended with the loop on is the loop's, and is aborted. Files that
\* appear bring the session back as a reload would: e.mode is what it would restore.
OnFilesObserved(s, e) ==
    IF ~e.present
    THEN IF ~s.filesSeen THEN Stay(s)
         ELSE To([phase |-> "off", filesSeen |-> FALSE],
                 IF IsOn(s) /\ e.atTurnEnd THEN <<Abort>> ELSE <<>>)
    ELSE LET seen == [s EXCEPT !.filesSeen = TRUE] IN
         IF s.phase # "off" \/ e.mode = "off" THEN Stay(seen)
         ELSE IF e.mode = "paused" THEN Stay(Paused(seen, 0))
         ELSE To(seen, <<ReloadSession(e.atTurnEnd)>>)

OnReloaded(s, e) ==
    IF s.phase # "off" THEN Stay(s)
    ELSE LET repair == e.atTurnEnd /\ StopCause(0, e.failureStreak) = NoCause IN
         To(TurnedOn(s, e.aborting),
            <<Record("on"), Notify("recovered")>> \o (IF repair THEN <<RepairTurn>> ELSE <<>>))

----------------------------------------------------------------------------
(* Pi's run *)

\* A compaction is only asked for at the end of a turn that logged an experiment:
\* the only boundary where the tree is committed or reverted.
OnTurnEnd(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE LET ended == [s EXCEPT !.loggedThisTurn = FALSE]
             clean == s.loggedThisTurn /\ e.outcome = "completed"
             due   == \/ (e.compactEvery # 0 /\ s.sinceCompaction >= e.compactEvery)
                      \/ (e.contextOverLimit /\ s.sinceCompaction > 0)
             fresh == [ended EXCEPT !.logged = FALSE, !.sinceCompaction = 0, !.compacted = FALSE]
             cause == StopCause(s.resumes, e.failureStreak)
             turn  == s.resumes + 1
         IN
         IF ~(clean /\ due) THEN Stay(ended)
         ELSE IF cause # NoCause
              THEN IF e.playbook
                   THEN To(Paused(s, 0), <<Record("paused"), Stopped(cause)>>)
                   ELSE To(fresh, <<Stopped(cause)>>)
              ELSE To([fresh EXCEPT !.resumes = turn], <<Continue(turn, TRUE, TRUE)>>)

\* A run that only chatted never continues itself. An error has already used
\* up Pi's retries, so it pauses instead of starting them over.
OnBeforeSettle(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE LET cause == StopCause(s.resumes, e.failureStreak)
             turn  == s.resumes + 1
         IN
         IF e.outcome # "completed" THEN To(Paused(s, s.sinceCompaction), <<Record("paused")>>)
         ELSE IF ~s.compacted /\ ~s.logged THEN Stay(SettledDown(s))
         ELSE IF cause # NoCause
              THEN IF e.playbook
                   THEN To(Paused(s, s.sinceCompaction), <<Record("paused"), Stopped(cause)>>)
                   ELSE To(SettledDown(s), <<Stopped(cause)>>)
              ELSE To([s EXCEPT !.resumes = turn, !.logged = FALSE, !.compacted = FALSE],
                      <<Continue(turn, FALSE, s.compacted)>>)

\* Esc is a pause: nothing restarts until the user says so. An abort from before
\* the loop was turned on is not that Esc.
OnSettled(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE IF e.aborted /\ ~s.staleAbort THEN To(Paused(s, s.sinceCompaction), <<Record("paused")>>)
    ELSE Stay([SettledDown(s) EXCEPT !.staleAbort = FALSE])

OnCompacted(s, e) ==
    CASE s.phase = "off"    -> Stay(s)
      [] s.phase = "paused" -> Stay(Paused(s, 0))
      [] OTHER ->
         IF e.willRetry THEN Stay([s EXCEPT !.sinceCompaction = 0])
         ELSE IF e.reason = "manual" \/ e.idle THEN To(Paused(s, 0), <<Record("paused")>>)
         ELSE Stay([s EXCEPT !.sinceCompaction = 0, !.compacted = TRUE])

OnCompactFailed(s) == IF IsOn(s) THEN Stay([s EXCEPT !.compacted = FALSE]) ELSE Stay(s)

----------------------------------------------------------------------------
(* The tools *)

OnInitialized(s, e) ==
    LET on == IF IsOn(s) THEN [s EXCEPT !.compacted = FALSE] ELSE TurnedOn(s, FALSE) IN
    To(IF e.reinit THEN [on EXCEPT !.sinceCompaction = 0] ELSE on,
       IF IsOn(s) THEN <<Record("on")>> ELSE <<Record("on"), Announce>>)

\* A run_experiment still in flight when the loop was paused or stopped changes
\* nothing. An iteration limit must not leave a playbook-backed loop silently off.
OnLogged(s, e) ==
    IF ~IsOn(s) THEN Stay(s)
    ELSE IF e.limitReached
         THEN IF e.playbook THEN To(Paused(s, 0), <<Record("paused"), Abort>>)
              ELSE To(Off(s), <<Record("off"), Abort>>)
    ELSE To([s EXCEPT !.logged = TRUE, !.loggedThisTurn = TRUE, !.sinceCompaction = @ + 1],
            <<Announce>>)

----------------------------------------------------------------------------
(* The user *)

OnCreateSkill(s, e) ==
    IF IsOn(s) THEN Stay(s)
    ELSE To(TurnedOn(s, e.aborting), <<Record("on"), Notify("create_skill_started")>>)

\* An aborted run never drains its queue: the kickoff waits for it to settle.
OnStart(s, e) ==
    IF e.resume /\ ~e.resumable THEN To(s, <<Notify("nothing_to_resume")>>)
    ELSE IF IsOn(s) THEN To(s, <<Notify("already_active")>>)
    ELSE To(TurnedOn(s, e.aborting),
            <<Record("on"),
              Notify(IF e.playbook THEN "started_with_playbook" ELSE "started_with_create_skill")>>
            \o (IF e.aborting THEN <<AwaitIdle>> ELSE <<>>)
            \o <<Kickoff(e.playbook, e.goal)>>)

AbortIf(busy) == IF busy THEN <<Abort>> ELSE <<>>

OnPause(s, busy, then) == To(Paused(s, 0), <<Record("paused")>> \o AbortIf(busy) \o then)

OnStop(s, busy, then) == To(Off(s), <<Record("off")>> \o AbortIf(busy) \o then)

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
    CASE e.type = "session_restored"       -> OnRestored(e)
      [] e.type = "files_observed"         -> OnFilesObserved(s, e)
      [] e.type = "session_reloaded"       -> OnReloaded(s, e)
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

States ==
         [phase : {"off"}, filesSeen : BOOLEAN]
    \cup [phase : {"paused"}, filesSeen : BOOLEAN, sinceCompaction : 0..MaxSinceCompaction]
    \cup [phase : {"on"}, filesSeen : BOOLEAN, sinceCompaction : 0..MaxSinceCompaction,
          resumes : 0..ResumeLimit, logged : BOOLEAN, loggedThisTurn : BOOLEAN,
          compacted : BOOLEAN, staleAbort : BOOLEAN]

Outcomes == {"completed", "aborted", "error"}
Streaks  == {0, FailureLimit + 1}   \* failure streaks the model tries: none, and one past the limit
Cadences == {0, CompactEvery}       \* compaction cadences it tries: never, and CompactEvery

Events ==
         [type : {"session_restored"}, mode : {"on", "paused", "off"}, files : BOOLEAN]
    \cup [type : {"files_observed"}, present : BOOLEAN, mode : {"on", "paused", "off"}, atTurnEnd : BOOLEAN]
    \cup [type : {"session_reloaded"}, aborting : BOOLEAN, failureStreak : Streaks, atTurnEnd : BOOLEAN]
    \cup [type : {"turn_end"}, outcome : Outcomes, compactEvery : Cadences,
          contextOverLimit : BOOLEAN, failureStreak : Streaks, playbook : BOOLEAN]
    \cup [type : {"agent_before_settle"}, outcome : Outcomes, failureStreak : Streaks, playbook : BOOLEAN]
    \cup [type : {"agent_settled"}, aborted : BOOLEAN]
    \cup [type : {"session_compact"}, reason : {"manual", "threshold", "overflow"},
          willRetry : BOOLEAN, idle : BOOLEAN]
    \cup [type : {"session_compact_failed"}]
    \cup [type : {"experiment_initialized"}, reinit : BOOLEAN]
    \cup [type : {"experiment_logged"}, limitReached : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"create_skill_invoked"}, aborting : BOOLEAN]
    \cup [type : {"start_requested"}, aborting : BOOLEAN, resume : BOOLEAN, resumable : BOOLEAN, playbook : BOOLEAN,
          goal : {"goal"}]
    \cup [type : {"pause_requested"}, busy : BOOLEAN]
    \cup [type : {"off_requested"}, busy : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"clear_requested"}, busy : BOOLEAN, playbook : BOOLEAN]
    \cup [type : {"finalize_requested"}, busy : BOOLEAN, logged : BOOLEAN, playbook : BOOLEAN]
=============================================================================
