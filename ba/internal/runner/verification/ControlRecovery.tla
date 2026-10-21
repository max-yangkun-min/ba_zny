------------------------ MODULE ControlRecovery ------------------------
EXTENDS Naturals, Sequences, TLC
CONSTANTS IndependentControl, PersistBeforeAck, RespectEnd, DependenciesUp
VARIABLES control, cut, owner, queued, receipt, ends, outcome, crashes, attempts
vars == <<control, cut, owner, queued, receipt, ends, outcome, crashes, attempts>>
Kinds == {"stop", "wait_root", "wait_child", "stop_wait_root", "stop_wait_child"}
Cuts(kind) == IF kind = "stop" THEN {"queued", "recorded", "acknowledged", "ended"}
              ELSE IF kind \in {"wait_root", "wait_child"} THEN {"recorded", "ended"}
              ELSE {"queued"}
Stopping == control \in {"stop", "stop_wait_root", "stop_wait_child"}
Waiting == control # "stop"

Init == /\ control \in Kinds /\ cut \in Cuts(control)
        /\ PrintT("CONTROL_CASE," \o control \o "," \o cut)
        /\ owner = 0 /\ attempts = 0 /\ crashes = 0
        /\ queued = (Stopping /\ cut \in {"queued", "recorded"})
        /\ receipt = (Stopping /\ cut # "queued")
        /\ ends = IF cut = "ended" THEN 1 ELSE 0
        /\ outcome = IF cut # "ended" THEN ""
                      ELSE IF Stopping THEN "interrupted" ELSE "waiting_for_input"

Acquire(w) == /\ owner = 0 /\ attempts < 3
              /\ (IndependentControl \/ DependenciesUp)
              /\ owner' = w /\ attempts' = attempts + 1
              /\ UNCHANGED <<control, cut, queued, receipt, ends, outcome, crashes>>
SaveStop == /\ owner # 0 /\ queued /\ ~receipt /\ receipt' = TRUE
            /\ UNCHANGED <<control, cut, owner, queued, ends, outcome, crashes, attempts>>
AckStop == /\ owner # 0 /\ queued /\ (~PersistBeforeAck \/ receipt)
           /\ queued' = FALSE
           /\ UNCHANGED <<control, cut, owner, receipt, ends, outcome, crashes, attempts>>
SaveEnd == /\ owner # 0 /\ ~queued /\ (receipt \/ Waiting)
           /\ (ends = 0 \/ (~RespectEnd /\ ends < 2))
           /\ ends' = ends + 1
           /\ outcome' = IF receipt THEN "interrupted" ELSE "waiting_for_input"
           /\ UNCHANGED <<control, cut, owner, queued, receipt, crashes, attempts>>
Release == /\ owner # 0 /\ ends = 1 /\ owner' = 0
           /\ UNCHANGED <<control, cut, queued, receipt, ends, outcome, crashes, attempts>>
Crash == /\ owner # 0 /\ crashes = 0 /\ owner' = 0 /\ crashes' = 1
         /\ UNCHANGED <<control, cut, queued, receipt, ends, outcome, attempts>>
AcquireAny == \E w \in {1, 2} : Acquire(w)
Next == AcquireAny \/ SaveStop \/ AckStop \/ SaveEnd \/ Release \/ Crash
Spec == Init /\ [][Next]_vars /\ WF_vars(AcquireAny)
        /\ WF_vars(SaveStop) /\ WF_vars(AckStop) /\ WF_vars(SaveEnd) /\ WF_vars(Release)
OneEnd == ends <= 1
StopReceipt == ~Stopping \/ queued \/ receipt
ControlOutcome == ends = 0 \/ outcome = IF Stopping THEN "interrupted" ELSE "waiting_for_input"
ControlEventuallySettles == <> (ends = 1 /\ owner = 0)
=============================================================================
