package loop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type childServer struct{ fakeServer }

type credentialCaptureServer struct {
	childServer
	models []string
}

func (s *credentialCaptureServer) GetCredential(_ context.Context, lookup serverapi.Lookup) (serverapi.Credential, error) {
	var input struct {
		ModelOverride string `json:"model_override"`
	}
	_ = json.Unmarshal(lookup.Input, &input)
	s.models = append(s.models, input.ModelOverride)
	return serverapi.Credential{LLMAPIBase: "http://llm", LLMAPIKey: input.ModelOverride}, nil
}

func TestParentHistorySummaryHidesReadContents(t *testing.T) {
	history := []any{
		map[string]any{"role": "assistant", "tool_calls": []any{
			map[string]any{"id": "read-1", "function": map[string]any{"name": "Read", "arguments": `{"file_path":"notes.txt"}`}},
		}},
		map[string]any{"role": "tool", "tool_call_id": "read-1", "content": "private file body"},
	}
	summary := parentHistorySummary(history)
	if !strings.Contains(summary, "notes.txt") || strings.Contains(summary, "private file body") {
		t.Fatalf("unexpected parent summary: %q", summary)
	}
}

func (s childServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, _, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ToolNames: map[string]string{"AskUserQuestion": "builtin:AskUserQuestion"},
		Tools:           []json.RawMessage{json.RawMessage(`{"type":"function","function":{"name":"AskUserQuestion"}}`)},
		ContextMessages: []json.RawMessage{json.RawMessage(`{"role":"system","content":"child context"}`)},
		ContextRecords:  []json.RawMessage{json.RawMessage(`{"kind":"context","loop_name":"agent:one","source":{"kind":"test","key":"one"},"message":{"role":"system","content":"child context"},"data":{"order":1}}`)}}, nil
}

type childModel struct {
	mu             sync.Mutex
	parentCalls    int
	childCalls     int
	pause          bool
	pauseBoth      bool
	parallel       bool
	mixed          bool
	pausedOnce     bool
	pausedByPrompt map[string]bool
	requestCase    string
	childRequest   []any
}

func (m *childModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	isChild := len(req.Messages) > 0 && strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt")
	m.mu.Lock()
	defer m.mu.Unlock()
	if isChild {
		m.childCalls++
		if m.requestCase != "" {
			if m.childCalls == 1 {
				calls := []llm.ToolCall{{ID: "read-1", Type: "function"}}
				calls[0].Function.Name, calls[0].Function.Arguments = "Read", `{}`
				if m.requestCase == "mixed" {
					question := llm.ToolCall{ID: "question-1", Type: "function"}
					question.Function.Name, question.Function.Arguments = "AskUserQuestion", `{}`
					calls = append([]llm.ToolCall{question}, calls...)
				}
				content := ""
				if m.requestCase == "max_turns" {
					content = "查找中"
				}
				return llm.Message{Role: "assistant", Content: content, ToolCalls: calls, Reasoning: "check first"}, nil
			}
			m.childRequest = req.Messages
			return llm.Message{Role: "assistant", Content: "child done"}, nil
		}
		encoded, _ := json.Marshal(req.Messages)
		if m.pauseBoth {
			key, questionID := "find it", "question-1"
			if strings.Contains(string(encoded), "draft it") {
				key, questionID = "draft it", "question-2"
			}
			if m.pausedByPrompt == nil {
				m.pausedByPrompt = map[string]bool{}
			}
			if !m.pausedByPrompt[key] {
				m.pausedByPrompt[key] = true
				call := llm.ToolCall{ID: questionID, Type: "function"}
				call.Function.Name, call.Function.Arguments = "AskUserQuestion", `{"questions":[{"question":"Choose?"}]}`
				return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
			}
		}
		if m.pause && !m.pausedOnce && ((!m.parallel && m.childCalls == 1) || (m.parallel && strings.Contains(string(encoded), "find it"))) {
			m.pausedOnce = true
			call := llm.ToolCall{ID: "question-1", Type: "function"}
			call.Function.Name, call.Function.Arguments = "AskUserQuestion", `{"questions":[{"question":"Choose?"}]}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
		return llm.Message{Role: "assistant", Content: "child done"}, nil
	}
	m.parentCalls++
	if m.parentCalls == 1 {
		if m.mixed {
			calls := []llm.ToolCall{}
			for _, item := range []struct{ id, name, args string }{
				{"read-before", "Read", `{"file_path":"before.txt"}`},
				{"agent-1", "Agent", `{"description":"research","prompt":"find it"}`},
				{"read-between", "Read", `{"file_path":"between.txt"}`},
				{"agent-2", "Agent", `{"description":"write","prompt":"draft it"}`},
			} {
				call := llm.ToolCall{ID: item.id, Type: "function"}
				call.Function.Name, call.Function.Arguments = item.name, item.args
				calls = append(calls, call)
			}
			return llm.Message{Role: "assistant", ToolCalls: calls}, nil
		}
		call := llm.ToolCall{ID: "agent-1", Type: "function"}
		call.Function.Name, call.Function.Arguments = "Agent", `{"description":"research","prompt":"find it"}`
		if m.parallel {
			second := llm.ToolCall{ID: "agent-2", Type: "function"}
			second.Function.Name, second.Function.Arguments = "Agent", `{"description":"write","prompt":"draft it"}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call, second}}, nil
		}
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "parent done"}, nil
}

type childTool struct{}

func (childTool) Close() error { return nil }
func (childTool) Call(_ context.Context, _, name, callID string, _ map[string]any) ToolResult {
	if name == "builtin:AskUserQuestion" {
		return ToolResult{Pause: map[string]any{"name": name, "tool_call_id": callID}}
	}
	if name == "builtin:Read" {
		return ToolResult{Output: "file read"}
	}
	return ToolResult{Output: "unexpected tool", IsError: true}
}

func childRunFixture(t *testing.T, pause bool) (*Engine, runner.Redis, string, *childModel) {
	t.Helper()
	redisServer, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(redisServer.Close)
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	queue := runner.Redis{Client: client}
	if err := queue.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"start"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	model := &childModel{pause: pause}
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "test"},
		SystemPrompt: "root prompt", MaxTurns: 5, BranchTip: "user-1", ToolNames: map[string]string{"Agent": "fork:Agent"},
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","model":"test"}`)}
	engine := &Engine{Redis: queue, Server: childServer{fakeServer{spec: spec}}, Model: model,
		NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
			return childTool{}, nil
		},
		Workspace: workspace, RunnerID: "runner-1", UserLimit: 2}
	return engine, queue, workspace, model
}

func claimChildRun(t *testing.T, queue runner.Redis, req runner.RunRequest) runner.PendingRun {
	t.Helper()
	ctx := context.Background()
	if _, err := queue.SubmitRun(ctx, req); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	return claims[0]
}

func TestChildRequestReplaysReasoningAfterTool(t *testing.T) {
	engine, queue, _, model := childRunFixture(t, false)
	model.requestCase = "reasoning"
	server := engine.Server.(childServer)
	server.spec.Provider.RequiresReasoningReplay = true
	server.spec.Provider.ReplayAssistantReasoningContent = true
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.childCalls != 2 {
		t.Fatalf("child calls=%d", model.childCalls)
	}
	var replayed bool
	for _, item := range model.childRequest {
		message, ok := item.(map[string]any)
		if ok && message["role"] == "assistant" && message["reasoning_content"] == "check first" && message["_reasoning"] == nil {
			replayed = true
		}
	}
	if !replayed {
		t.Fatalf("child request did not replay reasoning: %#v", model.childRequest)
	}
}

func TestChildMaxTurnsSummaryIsPersistedAndReturnedToParent(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.requestCase = "max_turns"
	server := engine.Server.(childServer)
	server.spec.MaxTurns = 1
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.childCalls != 1 {
		t.Fatalf("child calls=%d", model.childCalls)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var summary, parentResult, loopResult string
	for _, entry := range entries {
		if entry.Kind == "message" {
			var message struct {
				Role       string `json:"role"`
				Content    string `json:"content"`
				ToolCallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(entry.Message, &message) != nil {
				t.Fatalf("invalid message: %s", entry.Message)
			}
			if entry.LoopName != "root" && message.Role == "assistant" && strings.Contains(message.Content, "轮执行上限") {
				summary = message.Content
			}
			if entry.LoopName == "root" && message.ToolCallID == "agent-1" {
				parentResult = message.Content
			}
		}
		if entry.Kind == "loop_ended" {
			_ = json.Unmarshal(entry.Extra["result"], &loopResult)
		}
	}
	if !strings.Contains(summary, "因达到 1 轮执行上限") || !strings.Contains(summary, "共记录 1 次工具调用") ||
		!strings.Contains(summary, "最后输出预览:\n  查找中") || !strings.Contains(summary, "Read") ||
		parentResult != summary || loopResult != summary {
		t.Fatalf("summary=%q parent=%q loop=%q", summary, parentResult, loopResult)
	}
}

func TestChildResumeRepairsOtherCallsInPausedBatch(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.requestCase = "mixed"
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"yes"`)}})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	paired := map[string]string{}
	for _, item := range model.childRequest {
		message, ok := item.(map[string]any)
		if !ok || message["role"] != "tool" {
			continue
		}
		id, _ := message["tool_call_id"].(string)
		paired[id], _ = message["content"].(string)
	}
	if paired["question-1"] != "yes" || !strings.Contains(paired["read-1"], "没有返回结果") {
		t.Fatalf("unpaired child resume request: %#v", model.childRequest)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.LoopName == "root" || entry.Kind != "message" {
			continue
		}
		if strings.Contains(string(entry.Message), `"tool_call_id":"read-1"`) && strings.Contains(string(entry.Message), `"role":"tool"`) {
			t.Fatal("synthetic request repair was written to history")
		}
	}
}

func TestChildLoopRecordsAndPairsParentCall(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	if counts["loop_started"] != 1 || counts["loop_ended"] != 1 || counts["run_end"] != 1 || model.parentCalls != 2 || model.childCalls != 1 {
		t.Fatalf("records=%v parent=%d child=%d", counts, model.parentCalls, model.childCalls)
	}
	if counts["run_timing"] != 1 {
		t.Fatalf("child timing missing: %v", counts)
	}
	if counts["context"] != 1 {
		t.Fatalf("child context was not persisted: %v", counts)
	}
	var loopName string
	var historyTiming map[string]any
	for _, entry := range entries {
		if entry.Kind == "loop_started" {
			loopName = entry.LoopName
		}
		if entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`) && !strings.Contains(string(entry.Message), "child done") {
			t.Fatalf("parent was paired before child completion: %s", entry.Message)
		}
		if entry.Kind == "run_timing" {
			var timing map[string]any
			if json.Unmarshal(entry.Extra["data"], &timing) != nil || timing["scope"] != "subagent" ||
				timing["parent_fork_tool_call_id"] != "agent-1" || timing["status"] != "completed" {
				t.Fatalf("unexpected timing: %s", entry.Extra["data"])
			}
			historyTiming = timing
		}
	}
	if !strings.HasPrefix(loopName, "agent:") {
		t.Fatalf("child loop name=%q", loopName)
	}
	events, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	live := map[string]map[string]any{}
	for _, event := range events {
		encoded, _ := event.Values["payload"].(string)
		var value runner.Event
		if json.Unmarshal([]byte(encoded), &value) != nil || (value.Kind != "agent:start" && value.Kind != "agent:end") {
			continue
		}
		var payload map[string]any
		if json.Unmarshal(value.Payload, &payload) == nil {
			live[value.Kind] = payload
		}
	}
	start, end := live["agent:start"], live["agent:end"]
	if start == nil || end == nil || historyTiming == nil {
		t.Fatalf("missing live/history child timing: %v %v", live, historyTiming)
	}
	for liveField, historyField := range map[string]string{
		"run_id": "run_id", "started_at": "started_at", "parent_fork_tool_call_id": "parent_fork_tool_call_id",
	} {
		if start[liveField] != historyTiming[historyField] {
			t.Fatalf("%s live=%v history=%v", liveField, start[liveField], historyTiming[historyField])
		}
	}
	if start["loop_name"] != loopName || end["loop_name"] != loopName ||
		end["run_status"] != historyTiming["status"] || end["run_duration_ms"] != historyTiming["duration_ms"] ||
		end["parent_fork_tool_call_id"] != historyTiming["parent_fork_tool_call_id"] {
		t.Fatalf("child live/history fields differ: start=%v end=%v timing=%v", start, end, historyTiming)
	}
}

func TestParallelChildrenShareOrderedHistory(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.parallel = true
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	loops, ended := 0, 0
	for _, entry := range entries {
		if entry.Kind == "loop_started" {
			loops++
		}
		if entry.Kind == "loop_ended" {
			ended++
		}
	}
	if loops != 2 || ended != 2 || model.childCalls != 2 {
		t.Fatalf("parallel children: started=%d ended=%d calls=%d", loops, ended, model.childCalls)
	}
}

func TestForksAfterOtherToolsSeeEarlierResults(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.mixed = true
	server := engine.Server.(childServer)
	server.spec.ToolNames["Read"] = "builtin:Read"
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	summaries := map[string]string{}
	for _, entry := range entries {
		if entry.Kind != "loop_started" {
			continue
		}
		var spec childSpec
		if err := json.Unmarshal(entry.Extra["loop_spec"], &spec); err != nil {
			t.Fatal(err)
		}
		summaries[spec.Prompt] = spec.ParentSummary
	}
	first, second := summaries["find it"], summaries["draft it"]
	if !strings.Contains(first, "before.txt") || strings.Contains(first, "between.txt") ||
		!strings.Contains(second, "between.txt") || !strings.Contains(second, "结果摘要：child done") {
		t.Fatalf("fork summaries did not follow tool order: first=%q second=%q", first, second)
	}
}

func TestParallelChildPauseRestoresCompletedSibling(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, true)
	model.parallel = true
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	beforeAnswer, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	pairedBefore := map[string]bool{}
	for _, entry := range beforeAnswer {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
			pairedBefore[message.ToolCallID] = true
		}
	}
	if pairedBefore["agent-1"] || !pairedBefore["agent-2"] {
		t.Fatalf("completed sibling was not paired at pause: %v", pairedBefore)
	}
	answer := &runner.ChatInput{Message: json.RawMessage(`"yes"`)}
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start", Input: answer})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	paired := map[string]bool{}
	for _, entry := range entries {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
			paired[message.ToolCallID] = true
		}
	}
	if !paired["agent-1"] || !paired["agent-2"] {
		t.Fatalf("parallel parent calls not paired after resume: %v", paired)
	}
}

func TestParallelChildrenPauseAndAnswerInOrder(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	model.parallel, model.pauseBoth = true, true
	ctx := context.Background()
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(ctx, first); err != nil {
		t.Fatal(err)
	}
	paused, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var questions []struct{ loopName, callID string }
	for _, entry := range paused {
		if entry.Kind != "child_pause" {
			continue
		}
		var data childPause
		if json.Unmarshal(entry.Extra["data"], &data) == nil {
			questions = append(questions, struct{ loopName, callID string }{data.ChildLoopName, data.ChildPauseToolCallID})
		}
	}
	if len(questions) != 2 {
		t.Fatalf("pending questions: %v", questions)
	}
	ambiguous := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "ambiguous", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"yes"`)}})
	if err := engine.Run(ctx, ambiguous); err != nil {
		t.Fatal(err)
	}
	unchanged, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range unchanged {
		if entry.Kind == "ask_user_answer" {
			t.Fatal("ambiguous input assigned to a sibling question")
		}
	}
	for i, runID := range []string{"r2", "r3"} {
		writer, err := sessions.OpenWriter(workspace, "s1", nil)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(map[string]any{"tool_call_id": questions[i].callID, "answer": "yes"})
		_, err = writer.Append(ctx, sessions.Entry{Kind: "ask_user_answer", LoopName: questions[i].loopName,
			Extra: map[string]json.RawMessage{"data": data}})
		if err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: runID, Kind: "start"})
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	answers, ended := 0, 0
	paired := map[string]bool{}
	for _, entry := range entries {
		switch entry.Kind {
		case "ask_user_answer":
			answers++
		case "loop_ended":
			ended++
		case "message":
			if entry.LoopName != "root" {
				continue
			}
			var message struct {
				Role       string `json:"role"`
				ToolCallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" {
				paired[message.ToolCallID] = true
			}
		}
	}
	if answers != 2 || ended != 2 || !paired["agent-1"] || !paired["agent-2"] || model.parentCalls != 2 {
		t.Fatalf("answers=%d ended=%d paired=%v parentCalls=%d", answers, ended, paired, model.parentCalls)
	}
}

func TestChildPauseRestoresFromHistory(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, true)
	server := &credentialCaptureServer{childServer: engine.Server.(childServer)}
	engine.Server = server
	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var pause, parentResult bool
	for _, entry := range entries {
		pause = pause || entry.Kind == "child_pause"
		parentResult = parentResult || entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`)
	}
	if !pause || parentResult {
		t.Fatalf("pause=%v parentResult=%v", pause, parentResult)
	}
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"yes"`)}})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	entries, err = sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var answers, endings, parentResults int
	for _, entry := range entries {
		if entry.Kind == "ask_user_answer" {
			answers++
		}
		if entry.Kind == "loop_ended" {
			endings++
		}
		if entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"agent-1"`) {
			parentResults++
		}
	}
	if answers != 1 || endings != 1 || parentResults != 1 || model.childCalls != 2 || model.parentCalls != 2 {
		t.Fatalf("answers=%d endings=%d parentResults=%d model=%+v", answers, endings, parentResults, model)
	}
	if len(server.models) < 3 || server.models[len(server.models)-1] != "test" {
		t.Fatalf("child resumed with a credential for another model: %v", server.models)
	}
	var timings []struct{ RunID, Status string }
	for _, entry := range entries {
		if entry.Kind != "run_timing" {
			continue
		}
		var data struct {
			RunID  string `json:"run_id"`
			Status string `json:"status"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) == nil {
			timings = append(timings, struct{ RunID, Status string }{data.RunID, data.Status})
		}
	}
	if len(timings) != 2 || timings[0].RunID == "" || timings[0].RunID != timings[1].RunID ||
		timings[0].Status != "paused" || timings[1].Status != "completed" {
		t.Fatalf("resumed timing=%v", timings)
	}
}
