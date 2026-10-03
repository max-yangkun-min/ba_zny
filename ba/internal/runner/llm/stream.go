package llm

import (
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

// ResponseBlock is the existing history wire, in the order output was shown.
// It is presentation metadata and never enters the next provider request.
type ResponseBlock map[string]any

type streamBlock struct {
	kind string
	text strings.Builder
	call *streamToolCall
}

type streamToolCall struct {
	call    ToolCall
	args    strings.Builder
	pending []string
	created bool
}

type streamAccumulator struct {
	message      Message
	content      strings.Builder
	reasoning    strings.Builder
	blocks       []*streamBlock
	calls        map[int]*streamToolCall
	usedToolIDs  map[string]bool
	started      time.Time
	first        time.Time
	firstEmitted bool
	onDelta      func(DeltaEvent)
}

func newStreamAccumulator(model string, started time.Time, onDelta func(DeltaEvent), messages []any) *streamAccumulator {
	return &streamAccumulator{
		message: Message{Role: "assistant", Model: model, StartedAt: started.UTC().Format(time.RFC3339Nano)},
		started: started, calls: map[int]*streamToolCall{}, onDelta: onDelta, usedToolIDs: priorToolCallIDs(messages),
	}
}

func streamMilliseconds(duration time.Duration) int64 {
	return max(0, int64((duration+time.Millisecond/2)/time.Millisecond))
}

func (s *streamAccumulator) noteOutput() {
	if s.first.IsZero() {
		s.first = time.Now()
		ms := streamMilliseconds(s.first.Sub(s.started))
		s.message.FirstTokenMS = &ms
		observability.FirstDelta(s.first.Sub(s.started))
	}
}

func (s *streamAccumulator) emit(delta DeltaEvent) {
	if s.onDelta == nil {
		return
	}
	if !s.firstEmitted {
		delta.FirstTokenMS = s.message.FirstTokenMS
		delta.StartedAt = s.message.StartedAt
		delta.Model = s.message.Model
		s.firstEmitted = true
	}
	s.onDelta(delta)
}

func (s *streamAccumulator) appendText(kind, text string) {
	if text == "" {
		return
	}
	s.noteOutput()
	if kind == "thinking" {
		s.reasoning.WriteString(text)
	} else {
		s.content.WriteString(text)
	}
	if len(s.blocks) == 0 || s.blocks[len(s.blocks)-1].kind != kind {
		s.blocks = append(s.blocks, &streamBlock{kind: kind})
	}
	s.blocks[len(s.blocks)-1].text.WriteString(text)
	eventType := "llm:content:delta"
	if kind == "thinking" {
		eventType = "llm:thinking:delta"
	}
	s.emit(DeltaEvent{Type: eventType, Content: text})
}

func (s *streamAccumulator) appendTool(index int, id, kind, name, arguments string) {
	s.noteOutput()
	call := s.calls[index]
	if call == nil {
		call = &streamToolCall{call: ToolCall{Type: "function"}}
		s.calls[index] = call
	}
	if id != "" && call.call.ID == "" {
		// Allocate once per stream index, before publishing the first event. Later
		// fragments may repeat the provider's duplicate ID and must not undo it.
		call.call.ID = uniqueToolCallID(id, s.usedToolIDs)
	}
	if kind != "" {
		call.call.Type = kind
	}
	if name != "" {
		call.call.Function.Name = name
	}
	if arguments != "" {
		call.args.WriteString(arguments)
		call.pending = append(call.pending, arguments)
	}
	// Providers may send arguments before the call identity. Do not invent an
	// ID or show an unaddressable tool; flush those fragments once identified.
	if !call.created && call.call.ID != "" && call.call.Function.Name != "" {
		call.created = true
		s.blocks = append(s.blocks, &streamBlock{kind: "tool_call", call: call})
		s.emit(DeltaEvent{Type: "llm:tool_call:created", ID: call.call.ID, Name: call.call.Function.Name})
	}
	if call.created {
		for _, fragment := range call.pending {
			s.emit(DeltaEvent{Type: "llm:tool_call:arguments:delta", ID: call.call.ID, ArgumentsDelta: fragment})
		}
		call.pending = nil
	}
}

func (s *streamAccumulator) finish(finished time.Time) (Message, error) {
	message := s.message
	message.Content, message.Reasoning = s.content.String(), s.reasoning.String()
	duration := streamMilliseconds(finished.Sub(s.started))
	message.DurationMS = &duration
	if !s.first.IsZero() {
		streamDuration := streamMilliseconds(finished.Sub(s.first))
		message.StreamDurationMS = &streamDuration
	}
	indices := make([]int, 0, len(s.calls))
	for index := range s.calls {
		indices = append(indices, index)
	}
	sort.Ints(indices)
	var invalid error
	for _, index := range indices {
		call := s.calls[index]
		if index < 0 || !call.created {
			invalid = errors.New("LLM tool call has no valid index, id or name")
			continue
		}
		value := call.call
		value.Function.Arguments = call.args.String()
		message.ToolCalls = append(message.ToolCalls, value)
	}
	for _, block := range s.blocks {
		wire := ResponseBlock{"type": block.kind}
		switch block.kind {
		case "thinking":
			wire["thinking"] = block.text.String()
		case "text":
			wire["text"] = block.text.String()
		case "tool_call":
			wire["id"], wire["name"], wire["arguments"] = block.call.call.ID, block.call.call.Function.Name, block.call.args.String()
		}
		message.Blocks = append(message.Blocks, wire)
	}
	return message, invalid
}

// The scope is this request's selected conversation, as in repair_messages.
// Failed attempts create a fresh set; no cross-run or cross-child registry.
func priorToolCallIDs(messages []any) map[string]bool {
	seen := map[string]bool{}
	for _, raw := range messages {
		message, ok := raw.(map[string]any)
		if !ok || message["role"] != "assistant" {
			continue
		}
		for _, id := range toolCallIDs(message["tool_calls"]) {
			seen[id] = true
		}
	}
	return seen
}

func uniqueToolCallID(id string, seen map[string]bool) string {
	for seen[id] {
		id = "call_" + randomRequestID()
	}
	seen[id] = true
	return id
}

func requestMessages(req Request) []any {
	if messages, ok := req.ExtraBody["messages"].([]any); ok {
		return messages
	}
	return req.Messages
}
