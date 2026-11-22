package loop

import (
	"encoding/json"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
)

func (r *runState) chatStartDigest() string {
	if r.spec.Mode == "planning" || r.resuming || r.recovering ||
		r.spec.StartReason == "manual-compaction" || r.spec.StartReason == "replay" ||
		len(r.spec.Message) == 0 || string(r.spec.Message) == "null" {
		return ""
	}
	return hooks.New(r.prepared.Configs, nil).ChatStartDigest()
}

type chatStartProgress struct {
	digest                 string
	started, passed, ready bool
}

func (p chatStartProgress) pending() bool {
	return !p.ready && (p.digest != "" || p.started || p.passed)
}
func (p chatStartProgress) interrupted() bool { return p.pending() && p.started && !p.passed }

func (r *runState) recoveredChatStart() chatStartProgress {
	var p chatStartProgress
	for i := len(r.history.Entries) - 1; i >= 0; i-- {
		entry := r.history.Entries[i]
		switch entry.Kind {
		case "run_start", "chat_start_started", "chat_start_passed", "chat_start_ready", "step_start":
		default:
			continue
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		if runID != r.claim.Request.RunID {
			continue
		}
		switch entry.Kind {
		case "run_start":
			_ = json.Unmarshal(entry.Extra["chat_start_rules_digest"], &p.digest)
			return p
		case "chat_start_started":
			p.started = true
		case "chat_start_passed":
			p.passed = true
		case "chat_start_ready", "step_start":
			p.ready = true
		}
	}
	return p
}

func (r *runState) markChatStart(kind string) error {
	runID, _ := json.Marshal(r.claim.Request.RunID)
	requestID, _ := json.Marshal(r.chatStartRequestID())
	_, err := r.handle.Append(r.ctx, sessions.Entry{Kind: kind, LoopName: "root", Extra: map[string]json.RawMessage{
		"run_id": runID, "client_request_id": requestID,
	}})
	return err
}

func (r *runState) chatStartRequestID() string {
	if input := r.claim.Request.Input; input != nil && input.ClientRequestID != "" {
		return input.ClientRequestID
	}
	return r.spec.ClientRequestID
}

func (r *runState) failChatStart(reason, message string) error {
	finished := r.handle
	r.handle = nil
	r.runStatus = "failed"
	outcome := sessions.RunOutcome{Status: "failed", FinishReason: reason, Error: message,
		ClientRequestID: r.chatStartRequestID(), PreLLMRejected: true}
	if r.headless {
		outcome.StructuredResult = headlessEndResult(message, r.outputSchema, "")
	}
	return r.endOwned(r.ctx, finished, outcome)
}
