---- MODULE ExperimentLifecycle ----
\* Formal TLA+ specification of `run_experiment`, non-destructive git handling,
\* durable `.auto/` logging, overwriting temp log teeing, baseline/best projection,
\* and contextual coaching tips (`extensions/pi-autoresearch/index.ts` + `projection.ts`).

EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxRuns,        \* Finite bound on logged runs (e.g. 6)
  MaxMetric,      \* Discrete metric domain 1..MaxMetric (e.g. 3)
  TimeGoal,       \* Experiment time goal threshold (e.g. 1; slow = 2)
  RevertStreak    \* Consecutive non-keep threshold for reset tip (e.g. 5)

ASSUME MaxRuns >= 5 /\ MaxMetric >= 2 /\ TimeGoal >= 1 /\ RevertStreak >= 2

VARIABLES
  codeDirty,           \* BOOLEAN: uncommitted code edits in working tree
  lastGoodSha,         \* Nat: commit ID of last known good kept code state (0 = initial)
  autoCommittedLen,    \* Nat: number of runs durably committed in .auto/log.jsonl
  logLen,              \* Nat: number of runs appended to .auto/log.jsonl
  baseline,            \* 0 = unset, else 1..MaxMetric (first keep in segment)
  best,                \* 0 = unset, else 1..MaxMetric (highest kept metric, higher-is-better)
  consecutiveNonKeep,  \* Nat: streak of discard/crash/checks_failed since last keep
  tempRunLogs,         \* 0..1: overwriting per-worktree last-run.log count
  tempChecksLogs,      \* 0..1: overwriting per-worktree last-checks.log count
  lastOutcome,         \* "none"|"keep"|"discard"|"crash"|"checks_failed"|"format_error"|"reverted"|"edited"
  lastSlowTip,         \* BOOLEAN: slow-run tip emitted on last run
  lastIdeasTip,        \* BOOLEAN: 2..RevertStreak-1 .auto/ideas.md tip emitted
  lastRevertTip,       \* BOOLEAN: >=RevertStreak reset+learnings tip emitted
  destructiveRevert,   \* BOOLEAN: violation latch if run_experiment wiped codeDirty
  unloggedBaseline     \* BOOLEAN: violation latch if non-keep established baseline

vars == <<
  codeDirty, lastGoodSha, autoCommittedLen, logLen, baseline, best,
  consecutiveNonKeep, tempRunLogs, tempChecksLogs, lastOutcome,
  lastSlowTip, lastIdeasTip, lastRevertTip, destructiveRevert, unloggedBaseline
>>

TypeOK ==
  /\ codeDirty \in BOOLEAN
  /\ lastGoodSha \in 0..MaxRuns
  /\ autoCommittedLen \in 0..MaxRuns
  /\ logLen \in 0..MaxRuns
  /\ baseline \in 0..MaxMetric
  /\ best \in 0..MaxMetric
  /\ consecutiveNonKeep \in 0..MaxRuns
  /\ tempRunLogs \in 0..1
  /\ tempChecksLogs \in 0..1
  /\ lastOutcome \in {"none","keep","discard","crash","checks_failed","format_error","reverted","edited"}
  /\ lastSlowTip \in BOOLEAN
  /\ lastIdeasTip \in BOOLEAN
  /\ lastRevertTip \in BOOLEAN
  /\ destructiveRevert \in BOOLEAN
  /\ unloggedBaseline \in BOOLEAN

Init ==
  /\ codeDirty = FALSE
  /\ lastGoodSha = 0
  /\ autoCommittedLen = 0
  /\ logLen = 0
  /\ baseline = 0
  /\ best = 0
  /\ consecutiveNonKeep = 0
  /\ tempRunLogs = 0
  /\ tempChecksLogs = 0
  /\ lastOutcome = "none"
  /\ lastSlowTip = FALSE
  /\ lastIdeasTip = FALSE
  /\ lastRevertTip = FALSE
  /\ destructiveRevert = FALSE
  /\ unloggedBaseline = FALSE

\* Agent edits source code in working tree
EditCode ==
  /\ ~codeDirty
  /\ codeDirty' = TRUE
  /\ lastOutcome' = "edited"
  /\ UNCHANGED <<lastGoodSha, autoCommittedLen, logLen, baseline, best,
                 consecutiveNonKeep, tempRunLogs, tempChecksLogs,
                 lastSlowTip, lastIdeasTip, lastRevertTip, destructiveRevert, unloggedBaseline>>

\* Agent explicitly runs the safe revert command (preserves .auto/ completely)
ManualSafeRevert ==
  /\ codeDirty
  /\ codeDirty' = FALSE
  /\ lastOutcome' = "reverted"
  /\ UNCHANGED <<lastGoodSha, autoCommittedLen, logLen, baseline, best,
                 consecutiveNonKeep, tempRunLogs, tempChecksLogs,
                 lastSlowTip, lastIdeasTip, lastRevertTip, destructiveRevert, unloggedBaseline>>

\* Passing benchmark without METRIC line -> format error, NO log entry, NO git mutation
RunFormatError ==
  /\ logLen < MaxRuns
  /\ tempRunLogs' = 1
  /\ lastOutcome' = "format_error"
  /\ lastSlowTip' = FALSE
  /\ lastIdeasTip' = FALSE
  /\ lastRevertTip' = FALSE
  /\ UNCHANGED <<codeDirty, lastGoodSha, autoCommittedLen, logLen, baseline, best,
                 consecutiveNonKeep, tempChecksLogs, destructiveRevert, unloggedBaseline>>

\* Benchmark crashes (exit != 0 or timeout): logged, .auto/ committed, code left intact!
RunCrash(dur) ==
  /\ logLen < MaxRuns
  /\ dur \in {TimeGoal, TimeGoal + 1}
  /\ LET streak == consecutiveNonKeep + 1 IN
     /\ logLen' = logLen + 1
     /\ autoCommittedLen' = logLen + 1
     /\ consecutiveNonKeep' = streak
     /\ tempRunLogs' = 1
     /\ lastOutcome' = "crash"
     /\ lastSlowTip' = (dur > TimeGoal)
     /\ lastIdeasTip' = (streak >= 2 /\ streak < RevertStreak)
     /\ lastRevertTip' = (streak >= RevertStreak)
     /\ UNCHANGED <<codeDirty, lastGoodSha, baseline, best, tempChecksLogs,
                    destructiveRevert, unloggedBaseline>>

\* Benchmark passes but .auto/checks.sh fails: logged, .auto/ committed, code left intact!
RunChecksFailed(dur) ==
  /\ logLen < MaxRuns
  /\ dur \in {TimeGoal, TimeGoal + 1}
  /\ LET streak == consecutiveNonKeep + 1 IN
     /\ logLen' = logLen + 1
     /\ autoCommittedLen' = logLen + 1
     /\ consecutiveNonKeep' = streak
     /\ tempRunLogs' = 1
     /\ tempChecksLogs' = 1
     /\ lastOutcome' = "checks_failed"
     /\ lastSlowTip' = (dur > TimeGoal)
     /\ lastIdeasTip' = (streak >= 2 /\ streak < RevertStreak)
     /\ lastRevertTip' = (streak >= RevertStreak)
     /\ UNCHANGED <<codeDirty, lastGoodSha, baseline, best,
                    destructiveRevert, unloggedBaseline>>

\* Benchmark & checks pass: metric <= best (when baseline exists) -> discard (code left intact!)
RunDiscard(m, dur) ==
  /\ logLen < MaxRuns
  /\ best > 0
  /\ m \in 1..best
  /\ dur \in {TimeGoal, TimeGoal + 1}
  /\ LET streak == consecutiveNonKeep + 1 IN
     /\ logLen' = logLen + 1
     /\ autoCommittedLen' = logLen + 1
     /\ consecutiveNonKeep' = streak
     /\ tempRunLogs' = 1
     /\ tempChecksLogs' = 1
     /\ lastOutcome' = "discard"
     /\ lastSlowTip' = (dur > TimeGoal)
     /\ lastIdeasTip' = (streak >= 2 /\ streak < RevertStreak)
     /\ lastRevertTip' = (streak >= RevertStreak)
     /\ UNCHANGED <<codeDirty, lastGoodSha, baseline, best,
                    destructiveRevert, unloggedBaseline>>

\* Benchmark & checks pass and (first keep OR metric > best) -> keep: auto-commit code + .auto/!
RunKeep(m, dur) ==
  /\ logLen < MaxRuns
  /\ m \in 1..MaxMetric
  /\ (best = 0 \/ m > best)
  /\ dur \in {TimeGoal, TimeGoal + 1}
  /\ logLen' = logLen + 1
  /\ autoCommittedLen' = logLen + 1
  /\ baseline' = IF baseline = 0 THEN m ELSE baseline
  /\ best' = m
  /\ lastGoodSha' = IF codeDirty THEN logLen + 1 ELSE lastGoodSha
  /\ codeDirty' = FALSE
  /\ consecutiveNonKeep' = 0
  /\ tempRunLogs' = 1
  /\ tempChecksLogs' = 1
  /\ lastOutcome' = "keep"
  /\ lastSlowTip' = (dur > TimeGoal)
  /\ lastIdeasTip' = FALSE
  /\ lastRevertTip' = FALSE
  /\ UNCHANGED <<destructiveRevert, unloggedBaseline>>

Next ==
  \/ EditCode
  \/ ManualSafeRevert
  \/ RunFormatError
  \/ \E dur \in {TimeGoal, TimeGoal + 1} : RunCrash(dur)
  \/ \E dur \in {TimeGoal, TimeGoal + 1} : RunChecksFailed(dur)
  \/ \E m \in 1..MaxMetric, dur \in {TimeGoal, TimeGoal + 1} : RunDiscard(m, dur)
  \/ \E m \in 1..MaxMetric, dur \in {TimeGoal, TimeGoal + 1} : RunKeep(m, dur)

Spec == Init /\ [][Next]_vars

\* --- Safety invariants -----------------------------------------------------

NoDestructiveAutoRevert == ~destructiveRevert
DotAutoAlwaysDurable == autoCommittedLen = logLen
BoundedTempLogs == tempRunLogs <= 1 /\ tempChecksLogs <= 1
BaselineMatchesBestOrder == (baseline = 0 <=> best = 0) /\ (baseline <= best)
OnlyKeepResetsStreak == (lastOutcome = "keep") => (consecutiveNonKeep = 0)
SlowAndStreakTipsConsistent ==
  /\ (lastIdeasTip => consecutiveNonKeep >= 2 /\ consecutiveNonKeep < RevertStreak)
  /\ (lastRevertTip => consecutiveNonKeep >= RevertStreak)
  /\ ~(lastIdeasTip /\ lastRevertTip)
LastGoodShaBounded == lastGoodSha <= logLen

\* --- Reachability witnesses (negated invariants TLC must falsify) ----------

NeverKeep == lastOutcome /= "keep"
NeverNonDestructiveDiscard == ~(lastOutcome = "discard" /\ codeDirty)
NeverCrashWithLog == ~(lastOutcome = "crash" /\ tempRunLogs = 1 /\ codeDirty)
NeverChecksFailedPreservesTree == ~(lastOutcome = "checks_failed" /\ tempChecksLogs = 1 /\ codeDirty)
NeverFormatErrorUnlogged == lastOutcome /= "format_error"
NeverSlowRunTip == ~lastSlowTip
NeverIdeasTip == ~lastIdeasTip
NeverRevertStreakTip == ~lastRevertTip
NeverManualSafeRevert == lastOutcome /= "reverted"

====
