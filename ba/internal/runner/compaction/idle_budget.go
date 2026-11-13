package compaction

import (
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type historyBudget struct {
	request                                                                RequestBudget
	measure                                                                func([]item) (RequestBudget, error)
	conversation                                                           []item
	planned                                                                []sessions.Entry
	window, fixedTokens, outputTokens, before, threshold, historyThreshold int
}

func prepareHistoryBudget(writer Writer, branchTip string, spec serverapi.RunSpec, credential serverapi.Credential, idle bool, builders ...RequestBuilder) (*historyBudget, error) {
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
		if sessions.IsRetiredModelContext(entry) {
			continue
		}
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
		message["content"] = sessions.ModelContextContent(entry, message["content"])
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
	var build RequestBuilder
	if len(builders) > 0 {
		build = builders[0]
	}
	if build == nil {
		build = func(entries []sessions.Entry) (llm.Request, error) {
			messages := make([]any, 0, len(entries))
			for _, entry := range entries {
				var message map[string]any
				if json.Unmarshal(entry.Message, &message) == nil {
					messages = append(messages, message)
				}
			}
			input := make([]any, 0, len(messages)+1)
			if spec.SystemPrompt != "" {
				input = append(input, map[string]any{"role": "system", "content": spec.SystemPrompt})
			}
			input = append(input, messages...)
			normalized, err := llm.NormalizeMessages(input, spec.Provider.MessageOptions(credential.LLMAPIBase))
			tools := make([]any, 0, len(spec.Tools))
			for _, raw := range spec.Tools {
				var tool any
				if json.Unmarshal(raw, &tool) == nil {
					tools = append(tools, tool)
				}
			}
			return spec.Provider.Request(llm.Request{Messages: normalized, Tools: tools, ExtraBody: credential.LLMExtraBody}), err
		}
	}
	measure := func(entries []item) (RequestBudget, error) {
		candidate := make([]sessions.Entry, 0, len(entries))
		for _, it := range entries {
			if it.superseded {
				continue
			}
			entry := it.entry
			entry.Message, _ = json.Marshal(it.message)
			if entry.Kind == "" || entry.Kind == "tool_result" || entry.Kind == "ask_user_answer" {
				entry.Kind = "message"
			}
			candidate = append(candidate, entry)
		}
		request, err := build(candidate)
		if err != nil {
			return RequestBudget{}, err
		}
		_, budget := BudgetRequest(request, window)
		return budget, nil
	}
	initial, err := measure(conversation)
	if err != nil {
		return nil, err
	}
	if initial.FixedTokens >= initial.InputLimit {
		return nil, errors.New("当前模型的上下文窗口无法容纳任务说明和工具，请选择窗口更大的模型")
	}
	fixedTokens := initial.FixedTokens
	outputTokens := outputTokenBudget(spec.Provider, credential.LLMExtraBody)
	// A response to a Fit projection must not veto the full request estimate.
	var usageErr error
	before := tokensWithUsageBaseline(conversation, active, initial.InputTokens, func(later []item) int {
		budget, err := measure(later)
		usageErr = err
		return max(0, budget.InputTokens-budget.FixedTokens)
	})
	if usageErr != nil {
		return nil, usageErr
	}
	threshold := automaticThreshold(spec, window, initial.InputLimit, idle)
	historyThreshold := max(1, threshold-fixedTokens)

	return &historyBudget{request: initial, measure: measure, conversation: conversation, planned: planned, window: window, fixedTokens: fixedTokens, outputTokens: outputTokens, before: before, threshold: threshold, historyThreshold: historyThreshold}, nil
}

// NeedsIdle uses the same projection and token calculation as RunIdle. It
// performs no model request, archive write or additional server preparation.
func NeedsIdle(writer Writer, branchTip string, spec serverapi.RunSpec, credential serverapi.Credential, build ...RequestBuilder) (bool, error) {
	if spec.CompactionPreference != "economical" || spec.CompactionRatio <= 0 || spec.CompactionRatio >= 1 {
		return false, nil
	}
	budget, err := prepareHistoryBudget(writer, branchTip, spec, credential, true, build...)
	if err == ErrSkipped {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return budget.before > budget.threshold, nil
}
