------------------------------ MODULE LoopInPi ------------------------------
(* The loop inside its world: Pi running the agent, a user who can do anything
   at any moment, the files in .auto, and the decision recorded in the session.
   The machine is Loop!Step, the one the code is held to. Everything else here
   is what we believe about Pi 1.7 (agent-session.js, agent-loop.js):

     a prompt starts a run:      launch -> agent_start -> turns -> agent_end
     after agent_end:            a retry or queued message starts another low-level
                                 run; otherwise agent_before_settle, which may continue
     the run ends with:          agent_settled(aborted)
     an abort:                   skips agent_before_settle; a tool in flight is awaited,
                                 and the turn in progress still ends with turn_end
     a manual compaction:        aborts the run first, so it arrives while Pi is idle

   TLC tries every order of these. The invariants at the end are what the user is
   promised; the Never... predicates are states TLC must be able to reach, so a
   pass is not a pass about nothing. *)
EXTENDS Loop, FiniteSets

CONSTANT SameCwd   \* the session's files live in Pi's working directory (no workingDir redirect)

VARIABLES
    loop,        \* the machine's State
    fx,          \* the effects of its last step
    sent,        \* the last event it was sent
    pi,          \* idle | launch | turn | ended | failed | settling
    abort,       \* an abort of the run in flight was requested
    tool,        \* experiment_run is executing
    turnLogged,  \* an experiment really was logged in the turn in progress
    record,      \* the mode last recorded in the session: none | on | off | paused
    playbook,    \* .auto/prompt.md exists
    log,         \* .auto/log.jsonl exists
    halted,      \* the user stopped or paused the loop and has not started it since
    dirty,       \* a compaction was asked for at the end of a turn that logged nothing
    observed,    \* the loop has looked at .auto since it last changed
    own,         \* the abort in flight was asked for while the loop was on, since it was last turned on
    stolen       \* an abort from before the loop was turned on has paused it

vars == <<loop, fx, sent, pi, abort, tool, turnLogged, record, playbook, log, halted, dirty, observed, own, stolen>>

Busy  == pi # "idle"
Files == playbook \/ log

Has(effects, type) == \E i \in DOMAIN effects : effects[i].type = type
Continues(effects) == Has(effects, "continue") \/ Has(effects, "repair_turn")
CompactsIn(effects) == \E i \in DOMAIN effects : effects[i].type = "continue" /\ effects[i].compact

RecordedAfter(effects) ==
    LET at == {i \in DOMAIN effects : effects[i].type = "record"} IN
    IF at = {} THEN record ELSE effects[CHOOSE i \in at : \A j \in at : j <= i].mode

\* shouldAutoActivateAutoresearch, and the mode a restore reads back.
AutoActivate == Files /\ (IF record = "none" THEN SameCwd ELSE record = "on")
RestoredMode == IF AutoActivate THEN "on" ELSE IF record = "paused" /\ Files THEN "paused" ELSE "off"

\* The machine takes a step, and the world takes what it asked for.
Takes(r, e) ==
    /\ r.state \in States
    /\ loop' = r.state
    /\ fx' = r.fx
    /\ sent' = e
    /\ record' = RecordedAfter(r.fx)
    /\ own' = (own /\ ~(~IsOn(loop) /\ IsOn(r.state)))
    /\ stolen' = (stolen \/ (e.type = "agent_settled" /\ e.aborted /\ IsOn(loop) /\ ~IsOn(r.state) /\ ~own))

Aborting(r) == abort \/ (Busy /\ Has(r.fx, "abort"))

FilesEvent(atTurnEnd) ==
    [type |-> "files_observed", present |-> Files, mode |-> RestoredMode, atTurnEnd |-> atTurnEnd]
ReloadReply(streak, atTurnEnd) ==
    [type |-> "session_reloaded", aborting |-> abort, failureStreak |-> streak, atTurnEnd |-> atTurnEnd]

----------------------------------------------------------------------------
Init ==
    /\ loop = InitState /\ fx = <<>> /\ sent = [type |-> "none"]
    /\ pi = "idle" /\ abort = FALSE /\ tool = FALSE /\ turnLogged = FALSE
    /\ record = "none" /\ playbook \in BOOLEAN /\ log = FALSE
    /\ halted = FALSE /\ dirty = FALSE /\ observed = FALSE
    /\ own = FALSE /\ stolen = FALSE

----------------------------------------------------------------------------
(* Pi *)

\* The user, or a queued kickoff, starts a run: before_agent_start looks for the files.
Prompt ==
    /\ pi = "idle"
    /\ \E streak \in Streaks :
        LET e == FilesEvent(FALSE) IN
        /\ Takes(Run(loop, e, ReloadReply(streak, FALSE)), e)
    /\ pi' = "launch" /\ abort' = FALSE /\ observed' = TRUE
    /\ UNCHANGED <<tool, turnLogged, playbook, log, halted, dirty>>

\* A low-level run begins: the first, a retry, a queued message, or a continuation.
\* The loop is not told: it has no use for it.
AgentStart ==
    /\ \/ pi = "launch"
       \/ pi \in {"ended", "failed"} /\ ~abort
    /\ pi' = "turn" /\ turnLogged' = FALSE
    /\ UNCHANGED <<loop, fx, sent, abort, tool, record, playbook, log, halted, dirty, observed, own, stolen>>

\* The agent calls experiment_init. The tool only exists while the loop is on.
Initialized ==
    /\ pi = "turn" /\ ~abort /\ ~tool /\ IsOn(loop)
    /\ \E reinit \in BOOLEAN :
        LET e == [type |-> "experiment_initialized", reinit |-> reinit] IN Takes(Step(loop, e), e)
    /\ log' = TRUE /\ observed' = (observed /\ Files)
    /\ UNCHANGED <<pi, abort, tool, turnLogged, playbook, halted, dirty>>

\* The agent calls experiment_run, which takes a while.
ToolStarts ==
    /\ pi = "turn" /\ ~abort /\ ~tool /\ IsOn(loop)
    /\ tool' = TRUE
    /\ UNCHANGED <<loop, fx, sent, pi, abort, turnLogged, record, playbook, log, halted, dirty, observed, own, stolen>>

\* It logs its experiment, even if the loop was paused or stopped meanwhile.
Logged ==
    /\ tool
    /\ \E limit \in BOOLEAN :
        LET e == [type |-> "experiment_logged", limitReached |-> limit, playbook |-> playbook]
            r == Step(loop, e)
        IN Takes(r, e) /\ abort' = Aborting(r)
    /\ tool' = FALSE /\ turnLogged' = TRUE /\ log' = TRUE /\ observed' = (observed /\ Files)
    /\ UNCHANGED <<pi, playbook, halted, dirty>>

\* Or the abort kills it before it logs anything.
ToolKilled ==
    /\ tool /\ abort
    /\ tool' = FALSE
    /\ UNCHANGED <<loop, fx, sent, pi, abort, turnLogged, record, playbook, log, halted, dirty, observed, own, stolen>>

\* A turn ends. A completed one looks for the files first, then decides.
TurnEnd ==
    /\ pi = "turn" /\ ~tool
    /\ \E outcome \in Outcomes, every \in Cadences, over \in BOOLEAN, streak \in Streaks :
        LET observe == FilesEvent(TRUE)
            seen == IF outcome = "completed" THEN Run(loop, observe, ReloadReply(streak, TRUE)) ELSE Stay(loop)
            e == [type |-> "turn_end", outcome |-> outcome, compactEvery |-> every,
                  contextOverLimit |-> over, failureStreak |-> streak, playbook |-> playbook]
            ended == Step(seen.state, e)
            r == To(ended.state, seen.fx \o ended.fx)
        IN
        /\ outcome = "aborted" => abort
        /\ Takes(r, e)
        /\ abort' = Aborting(r)
        /\ dirty' = (dirty \/ (CompactsIn(r.fx) /\ ~turnLogged))
        /\ observed' = (observed \/ outcome = "completed")
        /\ pi' \in CASE outcome = "error"   -> {"failed"}
                     [] outcome = "aborted" -> {"ended"}
                     [] Continues(r.fx)     -> {"turn"}
                     [] OTHER               -> {"turn", "ended"}
    /\ turnLogged' = FALSE
    /\ UNCHANGED <<tool, playbook, log, halted>>

\* Pi compacts by itself: before a run, between turns, or after one ends, and
\* even with an abort pending (seen in a real session: the turn that hit the
\* iteration limit ended, and Pi compacted before it noticed the abort). Only an
\* overflow after a failed turn is retried.
AutoCompact ==
    /\ pi \in {"launch", "turn", "ended", "failed"} /\ ~tool
    /\ \E reason \in {"threshold", "overflow"}, retry \in BOOLEAN :
        LET e == [type |-> "session_compact", reason |-> reason, willRetry |-> retry, idle |-> FALSE] IN
        /\ retry => (reason = "overflow" /\ pi = "failed")
        /\ Takes(Step(loop, e), e)
    /\ UNCHANGED <<pi, abort, tool, turnLogged, playbook, log, halted, dirty, observed>>

\* /compact aborts the run first, so it only ever arrives between runs.
ManualCompact ==
    /\ pi = "idle"
    /\ \E idle \in BOOLEAN :
        LET e == [type |-> "session_compact", reason |-> "manual", willRetry |-> FALSE, idle |-> idle] IN
        Takes(Step(loop, e), e)
    /\ UNCHANGED <<pi, abort, tool, turnLogged, playbook, log, halted, dirty, observed>>

CompactFails ==
    /\ ~tool
    /\ Takes(Step(loop, [type |-> "session_compact_failed"]), [type |-> "session_compact_failed"])
    /\ UNCHANGED <<pi, abort, tool, turnLogged, playbook, log, halted, dirty, observed>>

\* Nothing is left to do: the last boundary that may continue. An abort skips it.
BeforeSettle ==
    /\ pi \in {"ended", "failed"} /\ ~abort
    /\ \E streak \in Streaks :
        LET e == [type |-> "agent_before_settle",
                  outcome |-> IF pi = "failed" THEN "error" ELSE "completed",
                  failureStreak |-> streak, playbook |-> playbook]
            r == Step(loop, e)
        IN /\ Takes(r, e)
           /\ pi' = IF Continues(r.fx) THEN "launch" ELSE "settling"
    /\ UNCHANGED <<abort, tool, turnLogged, playbook, log, halted, dirty, observed>>

Settled ==
    /\ ~tool
    /\ \/ pi = "settling"
       \/ abort /\ pi \in {"launch", "ended", "failed"}
    /\ LET e == [type |-> "agent_settled", aborted |-> abort] IN Takes(Step(loop, e), e)
    /\ pi' = "idle" /\ abort' = FALSE /\ turnLogged' = FALSE
    /\ halted' = (halted \/ (abort /\ IsOn(loop) /\ own))
    /\ UNCHANGED <<tool, playbook, log, dirty, observed>>

----------------------------------------------------------------------------
(* The user *)

Esc ==
    /\ Busy /\ ~abort
    /\ abort' = TRUE /\ own' = IsOn(loop)
    /\ UNCHANGED <<loop, fx, sent, pi, tool, turnLogged, record, playbook, log, halted, dirty, observed, stolen>>

\* A command runs at once, whatever Pi is doing.
Command(e, halts) ==
    LET r == Step(loop, e) IN
    /\ Takes(r, e)
    /\ abort' = Aborting(r)
    /\ log' = (log /\ ~Has(r.fx, "clear_log"))
    /\ observed' = (observed /\ (Has(r.fx, "clear_log") => playbook))
    /\ halted' = halts
    /\ UNCHANGED <<pi, tool, turnLogged, playbook, dirty>>

Pause    == Command([type |-> "pause_requested", busy |-> Busy], TRUE)
TurnOff  == Command([type |-> "off_requested", busy |-> Busy, playbook |-> playbook], TRUE)
Clear    == Command([type |-> "clear_requested", busy |-> Busy, playbook |-> playbook], TRUE)
Finalize == \E logged \in BOOLEAN :
    /\ logged => log
    /\ Command([type |-> "finalize_requested", busy |-> Busy, logged |-> logged, playbook |-> playbook],
               halted \/ logged \/ playbook)
Start    == \E resume \in BOOLEAN :
    Command([type |-> "start_requested", aborting |-> abort, resume |-> resume, resumable |-> Files,
             playbook |-> playbook, goal |-> "goal"],
            halted /\ resume /\ ~Files)
CreateSkill == Command([type |-> "create_skill_invoked", aborting |-> abort], FALSE)

\* The create skill, the agent or the user writes the playbook; anyone can delete .auto.
WritePlaybook ==
    /\ ~playbook /\ playbook' = TRUE /\ observed' = FALSE
    /\ UNCHANGED <<loop, fx, sent, pi, abort, tool, turnLogged, record, log, halted, dirty, own, stolen>>

DeleteFiles ==
    /\ Files /\ playbook' = FALSE /\ log' = FALSE /\ observed' = FALSE
    /\ UNCHANGED <<loop, fx, sent, pi, abort, tool, turnLogged, record, halted, dirty, own, stolen>>

\* Or only the playbook: by hand, or because a delete of .auto is halfway through.
DeletePlaybook ==
    /\ playbook /\ playbook' = FALSE /\ observed' = FALSE
    /\ UNCHANGED <<loop, fx, sent, pi, abort, tool, turnLogged, record, log, halted, dirty, own, stolen>>

\* /reload or a restart builds the machine again; /tree keeps it. Both read the record.
Restore(from) ==
    /\ pi = "idle"
    /\ LET e == [type |-> "session_restored", mode |-> RestoredMode, files |-> Files] IN Takes(Step(from, e), e)
    /\ observed' = TRUE
    /\ UNCHANGED <<pi, abort, tool, turnLogged, playbook, log, halted, dirty>>

Reload == Restore(InitState)
Tree   == Restore(loop)

----------------------------------------------------------------------------
Next ==
    \/ Prompt \/ AgentStart \/ Initialized \/ ToolStarts \/ Logged \/ ToolKilled \/ TurnEnd
    \/ AutoCompact \/ ManualCompact \/ CompactFails \/ BeforeSettle \/ Settled
    \/ Esc \/ Pause \/ TurnOff \/ Clear \/ Finalize \/ Start \/ CreateSkill
    \/ WritePlaybook \/ DeleteFiles \/ DeletePlaybook \/ Reload \/ Tree

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* What the user is promised *)

TypeOK ==
    /\ loop \in States
    /\ pi \in {"idle", "launch", "turn", "ended", "failed", "settling"}
    /\ record \in {"none", "on", "off", "paused"}

\* The loop never asks for more continuations than its limit without the user starting it again.
BoundedResumes == IsOn(loop) => loop.resumes <= ResumeLimit

\* Once the user stops or pauses the loop, or presses Esc, it stays off until they start it.
StopMeansStop == halted => ~IsOn(loop)

\* What is left of a run is gone once it settles: nothing of it leaks into the next.
NothingLeftOfARun == (pi = "idle" /\ IsOn(loop)) => ~loop.logged /\ ~loop.loggedThisTurn /\ ~loop.compacted

\* A reload brings the session back in the mode the user last saw.
ModeOf(s) == CASE IsOn(s) -> "on" [] s.phase = "paused" -> "paused" [] OTHER -> "off"
ReloadKeepsMode == (pi = "idle" /\ observed /\ Files) => RestoredMode = ModeOf(loop)

\* The loop knows whether the session's files are there, once it has looked.
SeesFiles == observed => loop.filesSeen = Files

\* The conversation is only replaced by a summary after a turn that logged an
\* experiment, when the tree is committed or reverted.
CompactsOnlyAfterLoggedTurn == ~dirty

\* Starting the loop sticks: an abort left over from before it was started never pauses it.
StartSticks == ~stolen

----------------------------------------------------------------------------
(* States TLC must be able to reach *)

NeverContinues    == ~Has(fx, "continue")
NeverCompacts     == ~CompactsIn(fx)
NeverRepairs      == ~Has(fx, "repair_turn")
NeverPausedByEsc  == ~(loop.phase = "paused" /\ sent.type = "agent_settled")
NeverStopsMidRun  == ~(loop.phase = "off" /\ abort)
NeverHitsLimit    == ~(\E i \in DOMAIN fx : fx[i].type = "notify_stopped" /\ fx[i].limit = "resumes")
NeverPausedByLimit == ~(loop.phase = "paused" /\ Has(fx, "notify_stopped"))
NeverLateLog      == ~(sent.type = "experiment_logged" /\ loop.phase \in {"paused", "off"})
=============================================================================
