package compaction

import (
	"encoding/json"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type historyBudget struct {
	conversation                                                           []item
	planned                                                                []sessions.Entry
	window, fixedTokens, outputTokens, before, threshold, historyThreshold int
}

func prepareHistoryBudget(writer Writer, branchTip string, spec serverapi.RunSpec, credential serverapi.Credential, idle bool) (*historyBudget, error) {
	history, err := writer.History()
	if err != nil {
		return nil, err
	}
	if branchTip != "" {
		history.ActiveBranch = branchTip
	}
	active := history.ActiveBranchEntries()
	planned := sessions.FoldPlanningEntries(active)
	archivedReplacements := make(map[string]string)
	supersededContexts := make(map[string]bool)
	for _, entry := range planned {
		if entry.Kind != "tool_result_archive" && entry.Kind != "compaction" {
			continue
		}
		var data struct {
			Calls      []archivedCall `json:"archived_tool_calls"`
			Superseded []string       `json:"superseded_context_entry_ids"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		for _, call := range data.Calls {
			archivedReplacements[call.EntryID] = call.ReplacementContent
		}
		for _, cid := range data.Superseded {
			if cid != "" {
				supersededContexts[cid] = true
			}
		}
	}
	visible := sessions.ReplaceContextSnapshots(sessions.FoldCompactionEntries(planned))
	conversation := make([]item, 0)
	for _, entry := range visible {
		if entry.LoopName != "" && entry.LoopName != "root" {
			continue
		}
		if entry.Kind == "context" && entry.ID != "" && supersededContexts[entry.ID] {
			continue
		}
		if entry.Kind == "ask_user_answer" || entry.Kind == "tool_result" {
			var data map[string]any
			_ = json.Unmarshal(entry.Extra["data"], &data)
			id := asString(data["tool_call_id"])
			if id == "" {
				continue
			}
			content := data["content"]
			if entry.Kind == "ask_user_answer" {
				content = data["answer"]
				if asString(content) == "" {
					raw, _ := json.Marshal(data)
					content = string(raw)
				}
			}
			if replacement, ok := archivedReplacements[entry.ID]; ok {
				content = replacement
			}
			matched := false
			for i := len(conversation) - 1; id != "" && i >= 0; i-- {
				if conversation[i].message["role"] != "tool" || conversation[i].message["tool_call_id"] != id {
					continue
				}
				conversation[i].message["content"], conversation[i].entry = content, entry
				matched = true
				break
			}
			if !matched {
				conversation = append(conversation, item{entry: entry, message: map[string]any{
					"role": "tool", "tool_call_id": id, "content": content,
				}})
			}
			continue
		}
		if entry.Kind != "message" && entry.Kind != "context" && entry.Kind != "compaction" && entry.Kind != "planning_summary" {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil || message["role"] == nil {
			continue
		}
		message = sessions.RuntimeMessage(message)
		if replacement, ok := archivedReplacements[entry.ID]; ok {
			message["content"] = replacement
		}
		conversation = append(conversation, item{entry: entry, message: message})
	}
	if len(conversation) == 0 {
		return nil, ErrSkipped
	}
	window := spec.Provider.ContextWindow
	if window <= 0 {
		window = 128000
	}
	fixedTokens := 0
	if spec.SystemPrompt != "" {
		fixedTokens += roughTokens([]item{{message: map[string]any{"role": "system", "content": spec.SystemPrompt}}})
	}
	for _, tool := range spec.Tools {
		fixedTokens += int(float64(utf8.RuneCount(tool)) * 1.3 / 4)
	}
	outputTokens := outputTokenBudget(spec.Provider, credential.LLMExtraBody)
	before := tokensWithUsageBaseline(conversation, active, spec.Provider.SupportsVision, fixedTokens)
	threshold := automaticThreshold(spec, window, outputTokens, idle)
	historyThreshold := max(1, threshold-fixedTokens)

	return &historyBudget{conversation: conversation, planned: planned, window: window, fixedTokens: fixedTokens, outputTokens: outputTokens, before: before, threshold: threshold, historyThreshold: historyThreshold}, nil
}

// NeedsIdle uses the same projection and token calculation as RunIdle. It
// performs no model request, archive write or additional server preparation.
func NeedsIdle(writer Writer, branchTip string, spec serverapi.RunSpec, credential serverapi.Credential) (bool, error) {
	if spec.CompactionPreference != "economical" || spec.CompactionRatio <= 0 || spec.CompactionRatio >= 1 {
		return false, nil
	}
	budget, err := prepareHistoryBudget(writer, branchTip, spec, credential, true)
	if err == ErrSkipped {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return budget.before > budget.threshold, nil
}
