----------------------------- MODULE LoopTable -----------------------------
(* Prints every row of Loop!Step: each state, each event, where it leads and
   the effects it asks for. formal/check.mjs saves the rows, and
   tests/loop-model.test.mjs runs the real `step` on each one. A row that would
   count past the model's sizes is left out. *)
EXTENDS Loop, TLC

ASSUME \A s \in States : \A e \in Events :
    LET r == Step(s, e) IN r.state \in States => PrintT(<<"row", s, e, r.state, r.fx>>)

VARIABLE done
Init == done = TRUE
Next == UNCHANGED done
=============================================================================
