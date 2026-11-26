package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type s1SnapshotChildServer struct {
	childServer
	childSpecCalls int
	version        string
}

func (s *s1SnapshotChildServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	s.childSpecCalls++
	return serverapi.ChildSpec{ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, SystemPrompt: "child prompt", ToolNames: map[string]string{"AskUserQuestion": "builtin:AskUserQuestion", s.version: "mcp_sdk:" + s.version}, Tools: []json.RawMessage{json.RawMessage(`{"type":"function","function":{"name":"` + s.version + `","parameters":{"type":"object"}}}`)}}, nil
}

type s1RepeatedQuestionModel struct {
	childCalls, parentCalls int
	childTools              [][]any
	childRequests           [][]any
}

func (m *s1RepeatedQuestionModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	first, _ := req.Messages[0].(map[string]any)
	if strings.Contains(first["content"].(string), "child prompt") {
		m.childCalls++
		m.childTools = append(m.childTools, req.Tools)
		m.childRequests = append(m.childRequests, req.Messages)
		if m.childCalls < 3 {
			call := llm.ToolCall{ID: []string{"q1", "q2"}[m.childCalls-1], Type: "function"}
			call.Function.Name = "AskUserQuestion"
			call.Function.Arguments = `{"questions":[{"question":"Choose?"}]}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
		return llm.Message{Role: "assistant", Content: "child completed"}, nil
	}
	m.parentCalls++
	if m.parentCalls == 1 {
		call := llm.ToolCall{ID: "fork-1", Type: "function"}
		call.Function.Name = "Agent"
		call.Function.Arguments = `{"description":"child","prompt":"task"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "parent completed"}, nil
}

func TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	remote := &s1SnapshotChildServer{childServer: engine.Server.(childServer), version: "original_tool"}
	model := &s1RepeatedQuestionModel{}
	engine.Server, engine.Model = remote, model
	for i, runID := range []string{"r1", "r2", "r3"} {
		var input *runner.ChatInput
		if i > 0 {
			persistChildAnswer(t, workspace, []string{"q1", "q2"}[i-1], []string{"first answer", "second answer"}[i-1])
			remote.version = "new_tool"
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			answerIsTip := false
			for _, entry := range history.ActiveBranchEntries() {
				if entry.ID == history.ActiveBranch && entry.Kind == "ask_user_answer" {
					answerIsTip = true
				}
			}
			if !answerIsTip {
				t.Fatal("answer did not become the selected branch tip")
			}
			answer, _ := json.Marshal([]string{"first answer", "second answer"}[i-1])
			input = &runner.ChatInput{BranchTip: history.ActiveBranch, StartReason: "ask-user-resume", Message: answer}
			remote.spec.BranchTip = input.BranchTip
			remote.spec.Raw, _ = json.Marshal(remote.spec)
		}
		claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: runID, Kind: "start", Input: input})
		if err := engine.Run(context.Background(), claim); err != nil {
			t.Fatal(err)
		}
		history, err := sessions.ReadRootHistoryAt(workspace, "s1")
		if err != nil {
			t.Fatal(err)
		}
		pending := sessions.PendingQuestions(history)
		if i < 2 {
			if len(pending) != 1 || pending[0].ToolCallID != []string{"q1", "q2"}[i] || pending[0].Answered {
				t.Fatalf("run=%d pending=%+v", i, pending)
			}
		} else if len(pending) != 0 {
			t.Fatalf("completed child retained questions %+v", pending)
		}
	}
	if remote.childSpecCalls != 1 || model.childCalls != 3 || model.parentCalls != 2 {
		t.Fatalf("spec=%d child=%d parent=%d", remote.childSpecCalls, model.childCalls, model.parentCalls)
	}
	for _, schema := range model.childTools {
		raw, _ := json.Marshal(schema)
		if !strings.Contains(string(raw), "original_tool") || strings.Contains(string(raw), "new_tool") {
			t.Fatalf("child schema changed: %s", raw)
		}
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	answers, results := 0, 0
	var loopNames []string
	var pausedIDs []string
	for _, entry := range history.Entries {
		if entry.Kind == "child_pause" {
			var data map[string]any
			_ = json.Unmarshal(entry.Extra["data"], &data)
			pausedIDs = append(pausedIDs, data["child_pause_tool_call_id"].(string))
			loopNames = append(loopNames, data["child_loop_name"].(string))
		}
	}
	for _, entry := range history.ActiveBranchEntries() {
		if entry.Kind == "ask_user_answer" {
			answers++
		}
		if entry.Kind == "message" && entry.LoopName == "root" && strings.Contains(string(entry.Message), `"tool_call_id":"fork-1"`) {
			results++
		}
	}
	if !reflect.DeepEqual(pausedIDs, []string{"q1", "q2"}) || len(loopNames) != 2 || loopNames[0] != loopNames[1] || answers != 2 || results != 1 {
		t.Fatalf("pause=%v loops=%v answers=%d parent results=%d", pausedIDs, loopNames, answers, results)
	}
	turns, err := projectRunnerHistory(t, history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		for _, call := range turn.ToolCalls {
			if call.Status == projections.ToolAwaitingAnswer {
				t.Fatalf("answered call still shown waiting: %+v", call)
			}
		}
	}
	request, _ := json.Marshal(model.childRequests[2])
	if !strings.Contains(string(request), "first answer") || !strings.Contains(string(request), "second answer") {
		t.Fatalf("child lost earlier answer: %s", request)
	}
}

func TestS1ExplicitBranchBeforeForkStartsNewTurnWithoutResumingChild(t *testing.T) {
	for _, selection := range []string{"current", "explicit_current", "before_fork"} {
		t.Run(selection, func(t *testing.T) {
			engine, queue, workspace, model := childRunFixture(t, true)
			first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "paused", Kind: "start"})
			if err := engine.Run(context.Background(), first); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if questions := sessions.PendingQuestions(history); len(questions) != 1 || questions[0].ToolCallID != "question-1" {
				t.Fatalf("initial child question=%+v", questions)
			}
			var frozen string
			for _, entry := range history.Entries {
				if entry.Kind == "loop_started" {
					frozen = string(entry.Extra["loop_spec"])
				}
			}
			tip := ""
			if selection == "explicit_current" {
				tip = history.ActiveBranch
			} else if selection == "before_fork" {
				tip = "user-1"
			}
			input := &runner.ChatInput{BranchTip: tip, Message: json.RawMessage(`"take another route"`)}
			remote := engine.Server.(childServer)
			remote.spec.BranchTip = history.ActiveBranch
			if tip != "" {
				remote.spec.BranchTip = tip
			}
			remote.spec.Raw, _ = json.Marshal(remote.spec)
			engine.Server = remote
			second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "selected", Kind: "start", Input: input})
			if err := engine.Run(context.Background(), second); err != nil {
				t.Fatal(err)
			}
			history, err = sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			status, starts := "", 0
			for _, entry := range history.Entries {
				if entry.Kind == "loop_started" {
					starts++
					if string(entry.Extra["loop_spec"]) != frozen {
						t.Fatal("branch selection replaced the original frozen child specification")
					}
				}
				if entry.Kind == "run_end" {
					_ = json.Unmarshal(entry.Extra["status"], &status)
				}
			}
			if starts != 1 || model.childCalls != 1 {
				t.Fatalf("unexpected child execution: starts=%d calls=%d", starts, model.childCalls)
			}
			if selection != "before_fork" {
				if status != "waiting_for_input" || model.parentCalls != 1 {
					t.Fatalf("current branch bypassed unanswered child: status=%s parent calls=%d", status, model.parentCalls)
				}
				return
			}
			if status != "completed" || model.parentCalls != 2 {
				t.Fatalf("selected earlier branch was blocked by abandoned child: status=%s parent calls=%d", status, model.parentCalls)
			}
			visible := ""
			for _, entry := range history.ActiveBranchEntries() {
				if entry.Kind == "message" {
					visible += string(entry.Message)
					if entry.LoopName != "root" {
						t.Fatal("abandoned child leaked into the new branch")
					}
				}
			}
			if !strings.Contains(visible, "take another route") || !strings.Contains(visible, "parent done") || strings.Contains(visible, "question-1") {
				t.Fatalf("new branch lost its input/output or retained the old question: %s", visible)
			}
		})
	}
}

type s1RoundContextModel struct{ requests [][]any }

func (m *s1RoundContextModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.requests = append(m.requests, req.Messages)
	if len(m.requests) == 1 {
		call := llm.ToolCall{ID: "refresh", Type: "function"}
		call.Function.Name = "Refresh"
		call.Function.Arguments = `{}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}
func TestS1RootToolRoundKeepsContextFrozen(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	remote := &s1ChangingOnceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 2, Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Refresh": "test:Refresh"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
	model := &s1RoundContextModel{}
	engine.Server, engine.Model = remote, model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{result: ToolResult{Output: "profile changed"}}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "freeze", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if remote.loads != 1 || len(model.requests) != 2 {
		t.Fatalf("loads=%d requests=%d", remote.loads, len(model.requests))
	}
	for _, messages := range model.requests {
		raw, _ := json.Marshal(messages)
		if !strings.Contains(string(raw), "frozen first value") || strings.Contains(string(raw), "changed during the same run") {
			t.Fatalf("snapshot changed: %s", raw)
		}
		first := messages[0].(map[string]any)
		if strings.Contains(first["content"].(string), "frozen first value") {
			t.Fatal("user Context leaked into system prompt")
		}
	}
}

func TestS1ChildAnswerResumesWithFrozenLocalTimestampAcrossMidnight(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	remote := &s1SnapshotChildServer{childServer: engine.Server.(childServer), version: "original_tool"}
	model := &s1RepeatedQuestionModel{}
	engine.Server, engine.Model = remote, model

	first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r-pause", Kind: "start"})
	if err := engine.Run(context.Background(), first); err != nil {
		t.Fatal(err)
	}

	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	pending := sessions.PendingQuestions(history)
	if len(pending) != 1 || pending[0].ToolCallID != "q1" {
		t.Fatalf("unexpected pending child question: %+v", pending)
	}
	// Server UTC is still 2026-11-12T16:05:02Z, while user's Asia/Shanghai clock at reception was 2026-11-13T00:05:00+08:00.
	answerData, _ := json.Marshal(map[string]any{"tool_call_id": "q1", "answer": "按今天（11月13日）汇总"})
	writtenAnswer, err := writer.Append(context.Background(), sessions.Entry{
		Kind:      "ask_user_answer",
		ID:        newID("answer"),
		ParentID:  history.ActiveBranch,
		LoopName:  pending[0].LoopName,
		Timestamp: "2026-11-12T16:05:02.000000+00:00",
		Extra: map[string]json.RawMessage{
			"data":        answerData,
			"run_id":      json.RawMessage(`"r-resume"`),
			"received_at": json.RawMessage(`"2026-11-12T16:05:00Z"`),
			"time_zone":   json.RawMessage(`"Asia/Shanghai"`),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	input := &runner.ChatInput{BranchTip: writtenAnswer.ID, StartReason: "ask-user-resume", Message: json.RawMessage(`"按今天（11月13日）汇总"`)}
	remote.spec.BranchTip = writtenAnswer.ID
	remote.spec.Raw, _ = json.Marshal(remote.spec)
	second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r-resume", Kind: "start", Input: input})
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}

	if len(model.childRequests) < 2 {
		t.Fatalf("expected resumed child LLM call, got %d", len(model.childRequests))
	}
	resumedWire, _ := json.Marshal(model.childRequests[1])
	if !strings.Contains(string(resumedWire), "[2026-11-13T00:05:00+08:00]\\n按今天（11月13日）汇总") {
		t.Fatalf("resumed child LLM call missing frozen local timestamp: %s", resumedWire)
	}
	if strings.Contains(string(resumedWire), "2026-11-12T16:05:02") {
		t.Fatalf("resumed child LLM call leaked server UTC entry timestamp: %s", resumedWire)
	}

	reloaded, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	_, interactions := modelChildHistory(reloaded.Entries, pending[0].LoopName)
	reloadedWire, _ := json.Marshal(interactions)
	if !strings.Contains(string(reloadedWire), "[2026-11-13T00:05:00+08:00]\\n按今天（11月13日）汇总") ||
		strings.Contains(string(reloadedWire), "2026-11-12T16:05:02") {
		t.Fatalf("reloaded child history diverged from live resumed timestamp: %s", reloadedWire)
	}
}

func projectRunnerHistory(t *testing.T, history sessions.History) ([]projections.TurnProjection, error) {
	t.Helper()
	convert := func(entries []sessions.Entry) ([]map[string]any, error) {
		raw, err := json.Marshal(entries)
		if err != nil {
			return nil, err
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		var records []map[string]any
		err = decoder.Decode(&records)
		return records, err
	}
	primary, err := convert(sessions.AnswerBranchEntries(history))
	if err != nil {
		return nil, err
	}
	all, err := convert(history.Entries)
	if err != nil {
		return nil, err
	}
	return projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(projections.HistoryInput{
		Entries: primary, AllEntries: all, ActiveQuestions: sessions.ActiveQuestions(history),
	})
}
