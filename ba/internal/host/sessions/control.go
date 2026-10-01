package sessions

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// StepBoundary is the durable handoff point between runner steps. Its UI turn
// and branch tip are independent from the record's log_seq.
type StepBoundary struct {
	RunID         string   `json:"run_id"`
	StepIndex     int      `json:"step_index"`
	TurnLimit     int      `json:"turn_limit"`
	TurnID        string   `json:"turn_id"`
	BranchTip     string   `json:"branch_tip"`
	CWD           string   `json:"cwd,omitempty"`
	WorkspaceRoot string   `json:"workspace_root,omitempty"`
	SystemPrompt  string   `json:"system_prompt,omitempty"`
	Compacted     bool     `json:"compacted,omitempty"`
	NoToolRetries int      `json:"no_tool_retries,omitempty"`
	LastOutput    string   `json:"last_output,omitempty"`
	ToolCallLog   []string `json:"tool_call_log,omitempty"`
}

type LoopBoundary struct {
	RunID          string `json:"run_id"`
	LoopName       string `json:"loop_name"`
	ParentLoopName string `json:"parent_loop_name"`
	// Spec freezes the full child prompt/input, tools, model configuration,
	// remaining turns and parent branch tip supplied by the future loop.
	Spec json.RawMessage `json:"loop_spec"`
}

type RunOutcome struct {
	WorkspaceCWD     *string           `json:"workspace_cwd,omitempty"`
	Output           string            `json:"output"`
	DurationMS       *int64            `json:"duration_ms,omitempty"`
	Mode             string            `json:"mode,omitempty"`
	Model            string            `json:"model,omitempty"`
	TurnsUsed        int               `json:"turns_used"`
	Status           string            `json:"status"`
	CompactionRun    bool              `json:"compaction_run,omitempty"`
	FinishReason     string            `json:"finish_reason,omitempty"`
	StructuredResult json.RawMessage   `json:"structured_result,omitempty"`
	Error            string            `json:"error,omitempty"`
	PauseToolData    json.RawMessage   `json:"pause_tool_data,omitempty"`
	PlanStatuses     map[string]string `json:"plan_statuses,omitempty"`
}

func controlEntry(kind string, value any) (Entry, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return Entry{}, err
	}
	var fields map[string]json.RawMessage
	if err = json.Unmarshal(data, &fields); err != nil {
		return Entry{}, err
	}
	return Entry{Kind: kind, Extra: fields}, nil
}
func validObject(raw json.RawMessage) bool {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' || !json.Valid(raw) {
		return false
	}
	var value map[string]json.RawMessage
	return json.Unmarshal(raw, &value) == nil && len(value) > 0
}
func RunStartEntry(runID string, spec json.RawMessage) (Entry, error) {
	if runID == "" || !validObject(spec) {
		return Entry{}, errors.New("run_start requires a run ID and frozen run spec")
	}
	entry, err := controlEntry("run_start", struct {
		RunID string          `json:"run_id"`
		Spec  json.RawMessage `json:"run_spec"`
	}{runID, spec})
	entry.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	return entry, err
}
func StepEntry(kind string, state StepBoundary) (Entry, error) {
	if kind != "step_start" && kind != "step_end" {
		return Entry{}, fmt.Errorf("invalid step record %q", kind)
	}
	if state.RunID == "" || state.StepIndex < 0 || state.TurnLimit < 0 {
		return Entry{}, errors.New("invalid step boundary")
	}
	return controlEntry(kind, state)
}
func LoopEntry(kind string, state LoopBoundary) (Entry, error) {
	if kind != "loop_started" && kind != "loop_ended" {
		return Entry{}, fmt.Errorf("invalid loop record %q", kind)
	}
	if state.RunID == "" || state.LoopName == "" {
		return Entry{}, errors.New("loop record requires run and loop names")
	}
	if kind == "loop_started" && !validObject(state.Spec) {
		return Entry{}, errors.New("loop_started requires a frozen loop spec")
	}
	return controlEntry(kind, state)
}
func RunEndEntry(runID string, outcome RunOutcome) (Entry, error) {
	if runID == "" || outcome.Status == "" {
		return Entry{}, errors.New("run_end requires run ID and status")
	}
	// Keep in sync with the statuses the event consumer applies; an unknown
	// status would be durable but never consumable.
	switch outcome.Status {
	case "completed", "failed", "interrupted", "waiting_for_input":
	default:
		return Entry{}, fmt.Errorf("unsupported run_end status %q", outcome.Status)
	}
	entry, err := controlEntry("run_end", struct {
		RunID string `json:"run_id"`
		RunOutcome
	}{runID, outcome})
	// Memory review's idle window starts when the run ends, not when its user
	// input arrived. Persist that clock once so delayed finalization/restarts
	// do not start a fresh window or immediately review a long-running task.
	entry.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	return entry, err
}

// BusinessRunStatus ignores compaction controls, which do not change the
// conversation's running/waiting/finished state.
func BusinessRunStatus(entry Entry) string {
	switch entry.Kind {
	case "run_start":
		var spec struct {
			StartReason string `json:"start_reason"`
		}
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		if spec.StartReason != "manual-compaction" {
			return "running"
		}
	case "run_end":
		var compaction bool
		_ = json.Unmarshal(entry.Extra["compaction_run"], &compaction)
		if !compaction {
			var status string
			if err := json.Unmarshal(entry.Extra["status"], &status); err != nil || status == "" {
				// Keep malformed business controls visible so consumers reject
				// them instead of silently treating them as compaction.
				return "invalid"
			}
			return status
		}
	}
	return ""
}

// LatestBusinessRun returns the most recent business control on the supplied
// branch/history. Callers select the branch; compaction never replaces it.
func LatestBusinessRun(entries []Entry) *Entry {
	for i := len(entries) - 1; i >= 0; i-- {
		if BusinessRunStatus(entries[i]) != "" {
			return &entries[i]
		}
	}
	return nil
}
