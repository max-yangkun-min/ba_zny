package projections

import (
	"bytes"
	"encoding/json"
	"slices"
)

// DetachTurns copies a selected projection page before leaving its owning
// actor. Strings stay shared because they are immutable; maps, slices and
// pointers must not be retained while the reducer processes the next record.
func DetachTurns(turns []TurnProjection) []TurnProjection {
	if turns == nil {
		return nil
	}
	out := make([]TurnProjection, len(turns))
	for i := range turns {
		out[i] = turns[i].Clone()
	}
	return out
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func (t TurnProjection) Clone() TurnProjection {
	out := t
	out.ChatRun = cloneChatRun(t.ChatRun)
	out.ErrorMessage = clonePtr(t.ErrorMessage)
	out.Blocks = cloneSliceWith(t.Blocks, ContentBlock.Clone)
	out.ToolCalls = cloneSliceWith(t.ToolCalls, ToolCallProjection.Clone)
	out.Model = clonePtr(t.Model)
	out.Usage = cloneStringMap(t.Usage)
	out.DurationMS = clonePtr(t.DurationMS)
	out.FirstTokenMS = clonePtr(t.FirstTokenMS)
	out.StreamDurationMS = clonePtr(t.StreamDurationMS)
	out.FirstTokenDeliveryMS = clonePtr(t.FirstTokenDeliveryMS)
	out.StartedAt = clonePtr(t.StartedAt)
	out.MemoryRefs = cloneSliceWith(t.MemoryRefs, MemoryRef.Clone)
	out.ParentForkToolCallID = clonePtr(t.ParentForkToolCallID)
	out.ContextKind = clonePtr(t.ContextKind)
	out.ContextKey = clonePtr(t.ContextKey)
	out.ContextName = clonePtr(t.ContextName)
	out.ContextOrder = clonePtr(t.ContextOrder)
	out.ContextAction = clonePtr(t.ContextAction)
	out.ContextRevision = clonePtr(t.ContextRevision)
	out.ContextContent = cloneJSONValue(t.ContextContent)
	out.DisplayTitle = clonePtr(t.DisplayTitle)
	out.DisplaySummary = clonePtr(t.DisplaySummary)
	out.Sources = cloneAnySlice(t.Sources)
	out.ClientRequestID = clonePtr(t.ClientRequestID)
	out.Refs = cloneMapSlice(t.Refs)
	out.ContextAttachments = cloneMapSlice(t.ContextAttachments)
	out.TopicAssetRefs = slices.Clone(t.TopicAssetRefs)
	out.CompactionID = clonePtr(t.CompactionID)
	out.SummaryPreview = clonePtr(t.SummaryPreview)
	out.SummaryFull = clonePtr(t.SummaryFull)
	out.ArchivedCount = clonePtr(t.ArchivedCount)
	out.ArchivedFiles = cloneMapSlice(t.ArchivedFiles)
	out.ArchivedToolCalls = cloneMapSlice(t.ArchivedToolCalls)
	out.TokensBefore = clonePtr(t.TokensBefore)
	out.TokensAfter = clonePtr(t.TokensAfter)
	out.SavedRatio = clonePtr(t.SavedRatio)
	out.Trigger = clonePtr(t.Trigger)
	out.FailureReason = clonePtr(t.FailureReason)
	out.FallbackApplied = clonePtr(t.FallbackApplied)
	if t.PostChatFollowup != nil {
		f := t.PostChatFollowup.Clone()
		out.PostChatFollowup = &f
	}
	out.firstTokenDeliveryRaw = bytes.Clone(t.firstTokenDeliveryRaw)
	out.savedRatioRaw = bytes.Clone(t.savedRatioRaw)
	return out
}

func (b ContentBlock) Clone() ContentBlock {
	out := b
	out.Content = cloneJSONValue(b.Content)
	out.ToolCallID = clonePtr(b.ToolCallID)
	out.DeliveryID = clonePtr(b.DeliveryID)
	out.ToolName = clonePtr(b.ToolName)
	out.DisplayName = clonePtr(b.DisplayName)
	out.contentRaw = bytes.Clone(b.contentRaw)
	return out
}

func (t ToolCallProjection) Clone() ToolCallProjection {
	out := t
	out.Evidence = cloneJSONValue(t.Evidence)
	out.Result = cloneJSONValue(t.Result)
	out.DurationMS = clonePtr(t.DurationMS)
	out.StartedAt = clonePtr(t.StartedAt)
	out.SubagentRuns = cloneSliceWith(t.SubagentRuns, RunTiming.Clone)
	if t.PendingQuestionRef != nil {
		ref := *t.PendingQuestionRef
		ref.Description = clonePtr(ref.Description)
		out.PendingQuestionRef = &ref
	}
	out.WorkflowSteps = cloneSliceWith(t.WorkflowSteps, WorkflowStepProjection.Clone)
	return out
}

func cloneChatRun(run *RunTiming) *RunTiming {
	if run == nil {
		return nil
	}
	copy := run.Clone()
	return &copy
}

func (r RunTiming) Clone() RunTiming {
	out := r
	out.StartedAt = clonePtr(r.StartedAt)
	out.DurationMS = clonePtr(r.DurationMS)
	return out
}

func (w WorkflowStepProjection) Clone() WorkflowStepProjection {
	out := w
	out.Seq = clonePtr(w.Seq)
	out.LogSeq = clonePtr(w.LogSeq)
	return out
}

func (m MemoryRef) Clone() MemoryRef {
	out := m
	out.SkillName = clonePtr(m.SkillName)
	return out
}

func (p PostChatFollowup) Clone() PostChatFollowup {
	out := p
	out.Suggestions = slices.Clone(p.Suggestions)
	out.FinalArtifacts = slices.Clone(p.FinalArtifacts)
	return out
}

func cloneSliceWith[T any](in []T, fn func(T) T) []T {
	if in == nil {
		return nil
	}
	out := make([]T, len(in))
	for i := range in {
		out[i] = fn(in[i])
	}
	return out
}

func cloneStringMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = cloneJSONValue(v)
	}
	return out
}

func cloneAnySlice(in []any) []any {
	if in == nil {
		return nil
	}
	out := make([]any, len(in))
	for i, v := range in {
		out[i] = cloneJSONValue(v)
	}
	return out
}

func cloneMapSlice(in []map[string]any) []map[string]any {
	if in == nil {
		return nil
	}
	out := make([]map[string]any, len(in))
	for i, m := range in {
		out[i] = cloneStringMap(m)
	}
	return out
}

func cloneJSONValue(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case map[string]any:
		return cloneStringMap(x)
	case preservedKeyObject:
		if x == nil {
			return preservedKeyObject(nil)
		}
		return preservedKeyObject(cloneStringMap(map[string]any(x)))
	case []any:
		return cloneAnySlice(x)
	case []map[string]any:
		return cloneMapSlice(x)
	case []string:
		return slices.Clone(x)
	case json.RawMessage:
		return bytes.Clone(x)
	case []byte:
		return bytes.Clone(x)
	default:
		return v
	}
}
