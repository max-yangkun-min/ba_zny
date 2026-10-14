// Package projections contains the wire types used by the session projection
// API. The fields intentionally do not use omitempty: Python's Pydantic
// model_dump(mode="json") emits defaults and null optional fields.
package projections

import (
	"bytes"
	"encoding"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"strconv"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
)

type ContentBlockType string

const (
	ContentText               ContentBlockType = "text"
	ContentThinking           ContentBlockType = "thinking"
	ContentToolUse            ContentBlockType = "tool_use"
	ContentToolResult         ContentBlockType = "tool_result"
	ContentToolUI             ContentBlockType = "tool_ui"
	ContentToolBridge         ContentBlockType = "tool_bridge"
	ContentSystemNotification ContentBlockType = "system_notification"
	ContentModeChange         ContentBlockType = "mode_change"
	ContentPlanStatus         ContentBlockType = "plan_status"
	ContentAskUserAnswer      ContentBlockType = "ask_user_answer"
)

type TurnRole string

const (
	RoleUser      TurnRole = "user"
	RoleAssistant TurnRole = "assistant"
	RoleSystem    TurnRole = "system"
)

type TurnStatus string

const (
	StatusStreaming   TurnStatus = "streaming"
	StatusCompleted   TurnStatus = "completed"
	StatusPaused      TurnStatus = "paused"
	StatusFailed      TurnStatus = "failed"
	StatusInterrupted TurnStatus = "interrupted"
)

type TurnKind string

const (
	KindMessage    TurnKind = "message"
	KindContext    TurnKind = "context"
	KindCompaction TurnKind = "compaction"
)

type ToolCallStatus string

const (
	ToolPending        ToolCallStatus = "pending"
	ToolDone           ToolCallStatus = "done"
	ToolError          ToolCallStatus = "error"
	ToolCancelled      ToolCallStatus = "cancelled"
	ToolAwaitingAnswer ToolCallStatus = "awaiting_answer"
)

type ContextAction string

const (
	ContextPublished ContextAction = "published"
	ContextRetained  ContextAction = "retained"
	ContextRemoved   ContextAction = "removed"
)

type CompactionTrigger string

const (
	CompactionAuto        CompactionTrigger = "auto"
	CompactionManual      CompactionTrigger = "manual"
	CompactionForcedRetry CompactionTrigger = "forced_retry"
)

type ContentBlock struct {
	Type        ContentBlockType `json:"type"`
	Content     any              `json:"content"`
	ToolCallID  *string          `json:"tool_call_id"`
	DeliveryID  *string          `json:"delivery_id"`
	ToolName    *string          `json:"tool_name"`
	DisplayName *string          `json:"display_name"`
	contentSet  bool
	contentRaw  json.RawMessage
}

func (b *ContentBlock) UnmarshalJSON(data []byte) error {
	type wire ContentBlock
	var x wire
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&x); err != nil {
		return err
	}
	*b = ContentBlock(x)
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	_, b.contentSet = fields["content"]
	if b.contentSet {
		b.contentRaw = append(json.RawMessage(nil), fields["content"]...)
	} else {
		// Pydantic applies the field default when content is omitted. Keep
		// explicit JSON null distinct from that default.
		b.Content = ""
	}
	return nil
}

func (b ContentBlock) MarshalJSON() ([]byte, error) {
	type wire ContentBlock
	x := wire(b)
	if b.contentSet && b.contentRaw != nil {
		fields := map[string]json.RawMessage{}
		raw, err := json.Marshal(x)
		if err != nil {
			return nil, err
		}
		if err = json.Unmarshal(raw, &fields); err != nil {
			return nil, err
		}
		current, err := marshalPythonValue(b.Content)
		if err != nil {
			return nil, err
		}
		if bytes.Equal(current, b.contentRaw) {
			fields["content"] = b.contentRaw
		} else {
			fields["content"] = current
		}
		return json.Marshal(fields)
	}
	if !b.contentSet && b.Content == nil {
		b.Content = ""
	}
	raw, err := json.Marshal(x)
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	fields["content"], err = marshalPythonValue(b.Content)
	if err != nil {
		return nil, err
	}
	return json.Marshal(fields)
}

type PendingQuestionRef struct {
	ChildLoopName   string  `json:"child_loop_name"`
	ChildToolCallID string  `json:"child_tool_call_id"`
	Description     *string `json:"description"`
}

// RunTiming is the wall-clock span of one run (a user chat turn or a
// subagent).  It mirrors host/projections/types.py::RunTiming; nil
// started_at/duration_ms mean unknown rather than zero.
type RunTiming struct {
	RunID      string  `json:"run_id"`
	Scope      string  `json:"scope"`
	LoopID     string  `json:"loop_id"`
	StartedAt  *string `json:"started_at"`
	DurationMS *int    `json:"duration_ms"`
	Status     string  `json:"status"`
}

type ToolCallProjection struct {
	Evidence      any            `json:"evidence,omitempty"`
	ID            string         `json:"id"`
	ToolName      string         `json:"tool_name"`
	DisplayName   string         `json:"display_name"`
	Arguments     string         `json:"arguments"`
	Status        ToolCallStatus `json:"status"`
	Result        any            `json:"result"`
	DurationMS    *int           `json:"duration_ms"`
	StartedAt     *string        `json:"started_at"`
	RanInParallel bool           `json:"ran_in_parallel"`
	// SubagentRuns are the child runs this call spawned; they are display-only
	// and never feed model/tool sampling.
	SubagentRuns       []RunTiming         `json:"subagent_runs"`
	PendingQuestionRef *PendingQuestionRef `json:"pending_question_ref"`
	// WorkflowSteps are the persisted workflow_step records of a workflow:run
	// call (a skill's fixed flow); refresh rebuilds its timeline from them.
	WorkflowSteps []WorkflowStepProjection `json:"workflow_steps"`
}

// WorkflowStepProjection mirrors Python projections.types.WorkflowStepProjection.
type WorkflowStepProjection struct {
	StepID   string `json:"step_id"`
	Desc     string `json:"desc"`
	StepKind string `json:"step_kind"`
	Status   string `json:"status"`
	Output   string `json:"output"`
	// Seq / LogSeq are the live order of the step's announcement and of its
	// output/failure line; records persist at terminal time, rebuild sorts.
	Seq    *int `json:"seq"`
	LogSeq *int `json:"log_seq"`
}

func (t ToolCallProjection) MarshalJSON() ([]byte, error) {
	type wire ToolCallProjection
	x := wire(t)
	if x.Status == "" {
		x.Status = ToolPending
	}
	if x.SubagentRuns == nil {
		x.SubagentRuns = []RunTiming{}
	}
	raw, err := json.Marshal(x)
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	fields["result"], err = marshalPythonValue(t.Result)
	if err != nil {
		return nil, err
	}
	return json.Marshal(fields)
}

func (t *ToolCallProjection) UnmarshalJSON(data []byte) error {
	type wire ToolCallProjection
	var x wire
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&x); err != nil {
		return err
	}
	*t = ToolCallProjection(x)
	return nil
}

type MemoryRef struct {
	ID             int     `json:"id"`
	ContentPreview string  `json:"content_preview"`
	SkillName      *string `json:"skill_name"`
}
type FinalArtifact struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	Label  string `json:"label"`
}
type PostChatFollowup struct {
	AssistantEntryID string          `json:"assistant_entry_id"`
	Recaption        string          `json:"recaption"`
	Suggestions      []string        `json:"suggestions"`
	FinalArtifacts   []FinalArtifact `json:"final_artifacts"`
	FeedbackEligible bool            `json:"feedback_eligible"`
	FeedbackScope    string          `json:"feedback_scope"`
}

func (p PostChatFollowup) MarshalJSON() ([]byte, error) {
	type wire PostChatFollowup
	x := wire(p)
	if x.Suggestions == nil {
		x.Suggestions = []string{}
	}
	if x.FinalArtifacts == nil {
		x.FinalArtifacts = []FinalArtifact{}
	}
	if x.FeedbackScope == "" {
		x.FeedbackScope = "latest_result"
	}
	return marshalPythonValue(x)
}

type TurnProjection struct {
	ID                   string               `json:"id"`
	Sequence             int                  `json:"sequence"`
	TurnID               string               `json:"turn_id"`
	LoopID               string               `json:"loop_id"`
	Kind                 TurnKind             `json:"kind"`
	Role                 TurnRole             `json:"role"`
	Status               TurnStatus           `json:"status"`
	ErrorMessage         *string              `json:"error_message"`
	Blocks               []ContentBlock       `json:"blocks"`
	ToolCalls            []ToolCallProjection `json:"tool_calls"`
	Model                *string              `json:"model"`
	Usage                map[string]any       `json:"usage"`
	DurationMS           *int                 `json:"duration_ms"`
	FirstTokenMS         *int                 `json:"first_token_ms"`
	StreamDurationMS     *int                 `json:"stream_duration_ms"`
	FirstTokenDeliveryMS *float64             `json:"first_token_delivery_ms"`
	StartedAt            *string              `json:"started_at"`
	// StartedAt 是否来自生产者上报（而非旧会话的落盘回落）。
	HasReportedTiming     bool               `json:"has_reported_timing"`
	ContextWindow         int                `json:"context_window"`
	MemoryRefs            []MemoryRef        `json:"memory_refs"`
	ParentForkToolCallID  *string            `json:"parent_fork_tool_call_id"`
	ContextKind           *string            `json:"context_kind"`
	ContextKey            *string            `json:"context_key"`
	ContextName           *string            `json:"context_name"`
	ContextOrder          *int               `json:"context_order"`
	ContextAction         *ContextAction     `json:"context_action"`
	ContextRevision       *string            `json:"context_revision"`
	ContextContent        any                `json:"context_content"`
	DisplayTitle          *string            `json:"display_title"`
	DisplaySummary        *string            `json:"display_summary"`
	Sources               []any              `json:"sources"`
	ClientRequestID       *string            `json:"client_request_id"`
	Refs                  []map[string]any   `json:"refs,omitempty"`
	ContextAttachments    []map[string]any   `json:"context_attachments,omitempty"`
	TopicAssetRefs        []TopicAssetRef    `json:"topic_asset_refs"`
	CompactionID          *string            `json:"compaction_id"`
	SummaryPreview        *string            `json:"summary_preview"`
	SummaryFull           *string            `json:"summary_full"`
	ArchivedCount         *int               `json:"archived_count"`
	ArchivedFiles         []map[string]any   `json:"archived_files"`
	ArchivedToolCalls     []map[string]any   `json:"archived_tool_calls"`
	TokensBefore          *int               `json:"tokens_before"`
	TokensAfter           *int               `json:"tokens_after"`
	SavedRatio            *float64           `json:"saved_ratio"`
	Trigger               *CompactionTrigger `json:"trigger"`
	FailureReason         *string            `json:"failure_reason"`
	FallbackApplied       *bool              `json:"fallback_applied"`
	PostChatFollowup      *PostChatFollowup  `json:"post_chat_followup"`
	firstTokenDeliveryRaw json.RawMessage
	savedRatioRaw         json.RawMessage
}

func (t *TurnProjection) UnmarshalJSON(data []byte) error {
	type wire TurnProjection
	var x wire
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&x); err != nil {
		return err
	}
	*t = TurnProjection(x)
	var f map[string]json.RawMessage
	if err := json.Unmarshal(data, &f); err != nil {
		return err
	}
	t.firstTokenDeliveryRaw = append(json.RawMessage(nil), f["first_token_delivery_ms"]...)
	t.savedRatioRaw = append(json.RawMessage(nil), f["saved_ratio"]...)
	return nil
}

func (t TurnProjection) MarshalJSON() ([]byte, error) {
	type wire TurnProjection
	x := wire(t)
	if x.Kind == "" {
		x.Kind = KindMessage
	}
	if x.Blocks == nil {
		x.Blocks = []ContentBlock{}
	}
	if x.ToolCalls == nil {
		x.ToolCalls = []ToolCallProjection{}
	}
	fields := map[string]json.RawMessage{}
	raw, err := marshalPythonValue(x)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	if len(t.firstTokenDeliveryRaw) > 0 && sameNumber(t.FirstTokenDeliveryMS, t.firstTokenDeliveryRaw) {
		fields["first_token_delivery_ms"] = t.firstTokenDeliveryRaw
	}
	if len(t.savedRatioRaw) > 0 && sameNumber(t.SavedRatio, t.savedRatioRaw) {
		fields["saved_ratio"] = t.savedRatioRaw
	}
	if t.FirstTokenDeliveryMS != nil && (len(t.firstTokenDeliveryRaw) == 0 || !sameNumber(t.FirstTokenDeliveryMS, t.firstTokenDeliveryRaw)) {
		fields["first_token_delivery_ms"] = json.RawMessage(pycompat.FloatJSON(*t.FirstTokenDeliveryMS))
	}
	if t.SavedRatio != nil && (len(t.savedRatioRaw) == 0 || !sameNumber(t.SavedRatio, t.savedRatioRaw)) {
		fields["saved_ratio"] = json.RawMessage(pycompat.FloatJSON(*t.SavedRatio))
	}
	openValues := map[string]any{
		"usage": t.Usage, "context_content": t.ContextContent,
		"sources": t.Sources, "archived_files": t.ArchivedFiles,
		"archived_tool_calls": t.ArchivedToolCalls,
	}
	for key, value := range openValues {
		encoded, err := marshalPythonValue(value)
		if err != nil {
			return nil, err
		}
		fields[key] = encoded
	}
	return json.Marshal(fields)
}

func sameNumber(v *float64, raw json.RawMessage) bool {
	if v == nil {
		return false
	}
	n, err := strconv.ParseFloat(string(raw), 64)
	return err == nil && n == *v
}

// marshalPythonValue recursively preserves json.Number tokens and formats
// newly constructed float64 values the way Python's JSON encoder does.
func marshalPythonValue(v any) ([]byte, error) {
	return json.Marshal(pythonizeValue(v))
}

func decodeUseNumber(data []byte, target any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		if err == nil {
			return fmt.Errorf("trailing JSON value")
		}
		return err
	}
	return nil
}

func pythonizeValue(v any) any {
	return pythonizeValueSeen(v, 0, map[visit]bool{})
}

type visit struct {
	typ reflect.Type
	ptr uintptr
	len int
}

func pythonizeValueSeen(v any, depth int, seen map[visit]bool) any {
	if depth > 1000 {
		return json.RawMessage("!")
	}
	rv0 := reflect.ValueOf(v)
	if rv0.IsValid() && (rv0.Kind() == reflect.Pointer || rv0.Kind() == reflect.Interface) && rv0.IsNil() {
		return nil
	}
	if rv0.IsValid() && rv0.Kind() == reflect.Pointer {
		key := visit{rv0.Type(), rv0.Pointer(), 0}
		if seen[key] {
			return json.RawMessage("!")
		}
		seen[key] = true
		defer delete(seen, key)
	}
	// A lone UTF-16 escape is represented by a private marker while parsing
	// tool metadata.  Keep its raw JSON escape here; routing it through the
	// generic json.Marshaler branch would decode the escape again and turn it
	// into U+FFFD.
	if preserved, ok := v.(preservedJSONString); ok {
		raw, err := preserved.MarshalJSON()
		if err != nil {
			return json.RawMessage("!")
		}
		return json.RawMessage(raw)
	}
	if preserved, ok := v.(preservedKeyObject); ok {
		return preserved
	}
	if m, ok := v.(json.Marshaler); ok {
		if raw, err := m.MarshalJSON(); err == nil {
			var decoded any
			if decodeUseNumber(raw, &decoded) == nil {
				return pythonizeValueSeen(decoded, depth+1, seen)
			}
			return json.RawMessage("!")
		} else {
			return json.RawMessage("!")
		}
	}
	if tm, ok := v.(encoding.TextMarshaler); ok {
		if b, err := tm.MarshalText(); err == nil {
			return string(b)
		} else {
			return json.RawMessage("!")
		}
	}
	switch x := v.(type) {
	case float64:
		return json.RawMessage(pycompat.FloatJSON(x))
	case float32:
		return json.RawMessage(strconv.FormatFloat(float64(x), 'g', -1, 32))
	case json.Number:
		return json.RawMessage(x.String())
	case map[string]any:
		if x == nil {
			return nil
		}
		key := visit{reflect.TypeOf(x), reflect.ValueOf(x).Pointer(), len(x)}
		if seen[key] {
			return json.RawMessage("!")
		}
		seen[key] = true
		defer delete(seen, key)
		out := make(map[string]any, len(x))
		preservesKey := false
		for k, value := range x {
			if containsGenericSurrogateMarker(k) {
				preservesKey = true
			}
			out[k] = pythonizeValueSeen(value, depth+1, seen)
		}
		if preservesKey {
			return preservedKeyObject(out)
		}
		return out
	case []any:
		if x == nil {
			return nil
		}
		key := visit{reflect.TypeOf(x), reflect.ValueOf(x).Pointer(), len(x)}
		if seen[key] {
			return json.RawMessage("!")
		}
		seen[key] = true
		defer delete(seen, key)
		out := make([]any, len(x))
		for i, value := range x {
			out[i] = pythonizeValueSeen(value, depth+1, seen)
		}
		return out
	default:
		rv := reflect.ValueOf(v)
		if !rv.IsValid() {
			return v
		}
		for rv.Kind() == reflect.Pointer || rv.Kind() == reflect.Interface {
			if rv.IsNil() {
				return nil
			}
			rv = rv.Elem()
		}
		if rv.Kind() == reflect.Float32 || rv.Kind() == reflect.Float64 {
			if rv.Kind() == reflect.Float32 {
				return json.RawMessage(strconv.FormatFloat(rv.Float(), 'g', -1, 32))
			}
			return json.RawMessage(pycompat.FloatJSON(rv.Float()))
		}
		if rv.Kind() == reflect.Struct {
			for i := 0; i < rv.NumField(); i++ {
				if rt := rv.Type().Field(i); rt.Anonymous && !rv.Field(i).CanInterface() {
					if raw, err := json.Marshal(v); err == nil {
						var decoded any
						if decodeUseNumber(raw, &decoded) == nil {
							return pythonizeValueSeen(decoded, depth+1, seen)
						}
					}
				}
			}
			out := make(map[string]any)
			embedded := make(map[string]bool)
			rt := rv.Type()
			for i := 0; i < rv.NumField(); i++ {
				if !rv.Field(i).CanInterface() {
					continue
				}
				if rt.Field(i).Tag.Get("json") == "-" {
					continue
				}
				jsonTag := rt.Field(i).Tag.Get("json")
				jsonName := strings.Split(jsonTag, ",")[0]
				if rt.Field(i).Anonymous && jsonName == "" {
					if rv.Field(i).Kind() == reflect.Pointer {
						if rv.Field(i).IsNil() {
							continue
						}
					}
					field := rv.Field(i)
					if field.Kind() == reflect.Pointer {
						field = field.Elem()
					}
					if field.IsValid() && field.Kind() == reflect.Struct {
						if nested, ok := pythonizeValueSeen(field.Interface(), depth+1, seen).(map[string]any); ok {
							for k, value := range nested {
								if _, exists := out[k]; !exists {
									out[k] = value
									embedded[k] = true
								} else if embedded[k] {
									delete(out, k)
									delete(embedded, k)
								}
							}
						}
						continue
					}
				}
				name := rt.Field(i).Name
				if tag := rt.Field(i).Tag.Get("json"); tag != "" && tag != "-" {
					if n := strings.Split(tag, ",")[0]; n != "" {
						name = n
					}
				}
				if name != "" && name != "-" {
					tag := rt.Field(i).Tag.Get("json")
					field := rv.Field(i)
					if strings.Contains(tag, ",omitempty") && jsonEmpty(field) {
						continue
					}
					if field.CanAddr() {
						addr := field.Addr().Interface()
						_, jm := addr.(json.Marshaler)
						_, tm := addr.(encoding.TextMarshaler)
						if jm || tm {
							raw, err := json.Marshal(addr)
							if err != nil {
								out[name] = json.RawMessage("!")
								continue
							}
							var decoded any
							if decodeUseNumber(raw, &decoded) != nil {
								out[name] = json.RawMessage("!")
								continue
							}
							out[name] = pythonizeValueSeen(decoded, depth+1, seen)
							continue
						}
					}
					if strings.Contains(tag, ",omitempty") && jsonEmpty(rv.Field(i)) {
						continue
					}
					kind := rv.Field(i).Kind()
					if kind == reflect.Pointer && !rv.Field(i).IsNil() {
						kind = rv.Field(i).Elem().Kind()
					}
					if strings.Contains(tag, ",string") && (kind == reflect.String || kind == reflect.Bool || (kind >= reflect.Int && kind <= reflect.Float64)) {
						if rv.Field(i).Kind() == reflect.Pointer && rv.Field(i).IsNil() {
							out[name] = nil
							continue
						}
						raw, err := json.Marshal(rv.Field(i).Interface())
						if err != nil {
							out[name] = json.RawMessage("!")
							continue
						}
						out[name] = string(raw)
						continue
					}
					field = rv.Field(i)
					if field.CanAddr() {
						addr := field.Addr().Interface()
						_, jm := addr.(json.Marshaler)
						_, tm := addr.(encoding.TextMarshaler)
						if jm || tm {
							if raw, err := json.Marshal(addr); err == nil {
								var decoded any
								if decodeUseNumber(raw, &decoded) == nil {
									out[name] = pythonizeValueSeen(decoded, depth+1, seen)
									continue
								}
							}
						}
					}
					out[name] = pythonizeValueSeen(field.Interface(), depth+1, seen)
				}
			}
			return out
		}
		if rv.Kind() == reflect.Map {
			key := visit{rv.Type(), rv.Pointer(), 0}
			if seen[key] {
				return json.RawMessage("!")
			}
			seen[key] = true
			defer delete(seen, key)
			if rv.IsNil() {
				return v
			}
			out := make(map[string]any, rv.Len())
			preservesKey := false
			iter := rv.MapRange()
			for iter.Next() {
				keyValue := iter.Key()
				var keyText string
				if tm, ok := keyValue.Interface().(encoding.TextMarshaler); ok {
					b, err := tm.MarshalText()
					if err != nil {
						return json.RawMessage("!")
					}
					keyText = string(b)
				} else {
					switch keyValue.Kind() {
					case reflect.String:
						keyText = keyValue.String()
					case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
						keyText = strconv.FormatInt(keyValue.Int(), 10)
					case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
						keyText = strconv.FormatUint(keyValue.Uint(), 10)
					default:
						if tm, ok := keyValue.Interface().(encoding.TextMarshaler); ok {
							b, err := tm.MarshalText()
							if err != nil {
								return json.RawMessage("!")
							}
							keyText = string(b)
						} else {
							return json.RawMessage("!")
						}
					}
				}
				if containsGenericSurrogateMarker(keyText) {
					preservesKey = true
				}
				out[keyText] = pythonizeValueSeen(iter.Value().Interface(), depth+1, seen)
			}
			if preservesKey {
				return preservedKeyObject(out)
			}
			return out
		}
		if (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) && rv.Type().Elem().Kind() != reflect.Uint8 {
			if rv.Kind() == reflect.Slice {
				key := visit{rv.Type(), rv.Pointer(), rv.Len()}
				if seen[key] {
					return json.RawMessage("!")
				}
				seen[key] = true
				defer delete(seen, key)
			}
			if rv.Kind() == reflect.Slice && rv.IsNil() {
				return v
			}
			out := make([]any, rv.Len())
			for i := 0; i < rv.Len(); i++ {
				out[i] = pythonizeValueSeen(rv.Index(i).Interface(), depth+1, seen)
			}
			return out
		}
		return v
	}

}

func jsonEmpty(v reflect.Value) bool {
	switch v.Kind() {
	case reflect.Array, reflect.Struct:
		return v.Kind() == reflect.Array && v.Len() == 0
	case reflect.Map, reflect.Slice, reflect.String:
		return v.Len() == 0
	case reflect.Bool:
		return !v.Bool()
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return v.Int() == 0
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return v.Uint() == 0
	case reflect.Float32, reflect.Float64:
		return v.Float() == 0
	case reflect.Interface, reflect.Pointer:
		return v.IsNil()
	}
	return false
}

type PatchData struct {
	Turn             *TurnProjection `json:"turn"`
	WorkspaceChanged map[string]any  `json:"workspace_changed"`
}

func (p PatchData) MarshalJSON() ([]byte, error) {
	data := make(map[string]any, 2)
	if p.Turn != nil {
		data["turn"] = p.Turn
	}
	if p.WorkspaceChanged != nil {
		data["workspace_changed"] = p.WorkspaceChanged
	}
	return marshalPythonValue(data)
}

type PatchEnvelope struct {
	Sequence  int            `json:"sequence"`
	TurnID    string         `json:"turn_id"`
	LoopID    string         `json:"loop_id"`
	PatchType string         `json:"patch_type"`
	Data      map[string]any `json:"data"`
}

func (p PatchEnvelope) MarshalJSON() ([]byte, error) {
	type wire PatchEnvelope
	x := wire(p)
	if x.Data == nil {
		x.Data = map[string]any{}
	}
	raw, err := json.Marshal(x)
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	fields["data"], err = marshalPythonValue(x.Data)
	if err != nil {
		return nil, err
	}
	return json.Marshal(fields)
}

func (p *PatchEnvelope) UnmarshalJSON(data []byte) error {
	type wire PatchEnvelope
	var x wire
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&x); err != nil {
		return err
	}
	*p = PatchEnvelope(x)
	return nil
}

// TopicAssetRef is historical display identity, never an authorization grant.
type TopicAssetRef struct {
	TopicID string `json:"topic_id"`
	Path    string `json:"path"`
}

func topicAssetRefs(value any) []TopicAssetRef {
	items, ok := value.([]any)
	// Match Python's canonical optional-field serialization: missing/null is
	// null, while an explicit empty selection remains an empty array.
	if !ok || items == nil {
		return nil
	}
	refs := make([]TopicAssetRef, 0, len(items))
	for _, item := range items {
		data := mapValue(item)
		topicID, name := asString(data["topic_id"]), asString(data["path"])
		if topicID != "" && name != "" {
			refs = append(refs, TopicAssetRef{TopicID: topicID, Path: name})
		}
		if len(refs) == 20 {
			break
		}
	}
	return refs
}
