--------------------------- MODULE Runtime ---------------------------
EXTENDS Integers, FiniteSets
CONSTANTS FenceResults, RespectStop, RespectWait, ReuseTools
VARIABLES owner, lost, stopped, waiting, model, calls, accepted,
          tool, dispatches, status, badResume, badCommit
vars == <<owner, lost, stopped, waiting, model, calls, accepted,
          tool, dispatches, status, badResume, badCommit>>
Workers == {1, 2}
Loops == {"root", "child"}
Init == /\ owner = 1 /\ lost = FALSE /\ stopped = FALSE /\ waiting = FALSE
        /\ model = 0 /\ calls = [l \in Loops |-> -1]
        /\ accepted = {} /\ tool = "idle" /\ dispatches = 0
        /\ status = "running" /\ badResume = FALSE /\ badCommit = FALSE
Select == /\ model = 0 /\ model' = 1
          /\ UNCHANGED <<owner, lost, stopped, waiting, calls, accepted,
                         tool, dispatches, status, badResume, badCommit>>
Stop == /\ ~stopped /\ stopped' = TRUE
        /\ UNCHANGED <<owner, lost, waiting, model, calls, accepted,
                       tool, dispatches, status, badResume, badCommit>>
Ask == /\ ~waiting /\ waiting' = TRUE
       /\ UNCHANGED <<owner, lost, stopped, model, calls, accepted,
                      tool, dispatches, status, badResume, badCommit>>
StartCall(l) == /\ owner # 0 /\ status = "running" /\ calls[l] = -1
                /\ calls' = [calls EXCEPT ![l] = model]
                /\ UNCHANGED <<owner, lost, stopped, waiting, model, accepted,
                               tool, dispatches, status, badResume, badCommit>>
FinishCall(l) == /\ owner # 0 /\ calls[l] # -1
                 /\ (~FenceResults \/ calls[l] = model)
                 /\ accepted' = accepted \cup {<<l, calls[l]>>}
                 /\ badCommit' = (badCommit \/ calls[l] # model)
                 /\ calls' = [calls EXCEPT ![l] = -1]
                 /\ UNCHANGED <<owner, lost, stopped, waiting, model,
                                tool, dispatches, status, badResume>>
Dispatch == /\ owner # 0 /\ status = "running" /\ tool = "idle"
            /\ tool' = "issued" /\ dispatches' = dispatches + 1
            /\ UNCHANGED <<owner, lost, stopped, waiting, model, calls,
                           accepted, status, badResume, badCommit>>
SaveTool == /\ owner # 0 /\ tool = "issued" /\ tool' = "saved"
            /\ UNCHANGED <<owner, lost, stopped, waiting, model, calls,
                           accepted, dispatches, status, badResume, badCommit>>
Crash == /\ owner # 0 /\ ~lost /\ lost' = TRUE /\ owner' = 0
         /\ calls' = [l \in Loops |-> -1]
         /\ tool' = IF tool = "issued" THEN "unknown" ELSE tool
         /\ UNCHANGED <<stopped, waiting, model, accepted, dispatches,
                        status, badResume, badCommit>>
Recover(w) == /\ owner = 0 /\ owner' = w
              /\ status' = IF RespectStop /\ stopped THEN "stopped"
                            ELSE IF RespectWait /\ waiting THEN "waiting"
                            ELSE "running"
              /\ badResume' = ((stopped \/ waiting) /\ status' = "running")
              /\ tool' = IF ~ReuseTools /\ tool \in {"unknown", "saved"} THEN "idle" ELSE tool
              /\ UNCHANGED <<lost, stopped, waiting, model, calls, accepted,
                             dispatches, badCommit>>
Next == Select \/ Stop \/ Ask \/ Dispatch \/ SaveTool \/ Crash
        \/ (\E l \in Loops : StartCall(l) \/ FinishCall(l))
        \/ (\E w \in Workers : Recover(w))
Spec == Init /\ [][Next]_vars /\ WF_vars(\E w \in Workers : Recover(w))
SingleOwner == owner \in {0, 1, 2}
NoStaleCommit == ~badCommit
ControlPriority == ~badResume
NoToolReplay == dispatches <= 1
EventuallyOwned == lost ~> (owner # 0)
=============================================================================
