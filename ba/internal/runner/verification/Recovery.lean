import Std

/- This proves decision rules, not Go, Redis, HTTP, or filesystem semantics.
   recovery_model_test.go maps durable histories to the exported decision table. -/
inductive Intent where
  | none | stop | wait | continueRun
  deriving BEq, Repr

def recovery (active stopped waiting : Bool) : Intent :=
  if !active then .none else if stopped then .stop else if waiting then .wait else .continueRun

theorem stop_priority (waiting : Bool) : recovery true true waiting = .stop := by
  simp [recovery]

theorem unanswered_stays_waiting : recovery true false true = .wait := by
  rfl

theorem no_reopen_terminal (stopped waiting : Bool) : recovery false stopped waiting = .none := by
  simp [recovery]

def acceptResult (requested current : Nat) (cancelled : Bool) : Bool :=
  requested == current && !cancelled

theorem accepted_result_is_current (requested current : Nat) (cancelled : Bool)
    (h : acceptResult requested current cancelled = true) : requested = current := by
  simp [acceptResult] at h
  exact h.1

inductive ToolOutcome where
  | notDispatched | saved | unknown
  deriving BEq, Repr

def mayDispatch : ToolOutcome → Bool
  | .notDispatched => true
  | .saved => false
  | .unknown => false

theorem never_replay_unknown : mayDispatch .unknown = false := rfl
theorem never_replay_saved : mayDispatch .saved = false := rfl

def intentName : Intent → String
  | .none => "none"
  | .stop => "stop"
  | .wait => "wait"
  | .continueRun => "continue"

def cases : List String :=
  [false, true].flatMap fun active =>
    [false, true].flatMap fun stopped =>
      [false, true].map fun waiting =>
        s!"{active},{stopped},{waiting},{intentName (recovery active stopped waiting)}"

#eval IO.println (String.intercalate "\n" cases)
