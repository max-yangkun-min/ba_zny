package runner

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"time"
)

// completeOutcome preserves the fields used by process-local callers. Read the
// run's own records, including steps produced before a planned handoff.
func completeOutcome(entries []sessions.Entry, runID string, outcome sessions.RunOutcome, now time.Time) sessions.RunOutcome {
	active := false
	for _, entry := range entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if entry.Kind == "run_start" {
			active = id == runID
			if !active {
				continue
			}
			var spec struct{ Mode, Model string }
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
			outcome.Mode, outcome.Model = spec.Mode, spec.Model
			if started, err := time.Parse(time.RFC3339Nano, entry.Timestamp); err == nil {
				elapsed := now.Sub(started).Milliseconds()
				outcome.DurationMS = &elapsed
			}
		}
		if !active {
			continue
		}
		if entry.Kind == "step_start" && id == runID {
			var index int
			if json.Unmarshal(entry.Extra["step_index"], &index) == nil {
				outcome.TurnsUsed = index + 1
			}
		}
		if entry.Kind == "message" && (entry.LoopName == "" || entry.LoopName == "root") {
			var message struct {
				Role    string
				Content json.RawMessage
			}
			if json.Unmarshal(entry.Message, &message) == nil && message.Role == "assistant" {
				var text string
				if json.Unmarshal(message.Content, &text) == nil {
					outcome.Output = text
				}
			}
		}
	}
	if outcome.Error == "" && len(outcome.StructuredResult) > 0 {
		var result struct {
			Error string `json:"err_msg"`
		}
		_ = json.Unmarshal(outcome.StructuredResult, &result)
		outcome.Error = result.Error
	}
	return outcome
}
