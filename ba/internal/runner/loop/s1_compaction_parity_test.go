package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type s1CompactionParityModel struct {
	mode             string
	chats, summaries int
	requests         []llm.Request
	cancel           context.CancelFunc
	entered          chan struct{}
}

func (m *s1CompactionParityModel) Complete(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "压缩助手") {
		m.summaries++
		if m.mode == "auto-cancel" {
			close(m.entered)
			<-ctx.Done()
			return llm.Message{}, ctx.Err()
		}
		if m.mode == "cancel-forced" {
			m.cancel()
			return llm.Message{}, ctx.Err()
		}
		return llm.Message{Role: "assistant", Content: "brief summary"}, nil
	}
	m.chats++
	m.requests = append(m.requests, req)
	switch m.mode {
	case "overflow", "cancel-forced":
		return llm.Message{}, llm.ErrContextLengthExceeded
	case "auto-cancel":
		return llm.Message{Role: "assistant", Content: "completed output", Usage: map[string]any{"prompt_tokens": 100000}}, nil
	case "empty":
		return llm.Message{Role: "assistant", Usage: map[string]any{"prompt_tokens": 100000}}, nil
	case "pause":
		call := orderedToolCall("question", "AskUserQuestion", `{}`)
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}, Usage: map[string]any{"prompt_tokens": 100000}}, nil
	case "burst":
		if m.chats == 1 {
			calls := []llm.ToolCall{}
			for i := 0; i < 6; i++ {
				calls = append(calls, orderedToolCall(fmt.Sprintf("read-%d", i), "Read", `{"file_path":"notes.txt"}`))
			}
			return llm.Message{Role: "assistant", ToolCalls: calls}, nil
		}
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type s1BurstTool struct{ childTool }

func (s1BurstTool) Call(_ context.Context, _, _, _ string, _ map[string]any) ToolResult {
	return ToolResult{Output: strings.Repeat("展开后的超大工具结果", 8000)}
}

func TestS1PreRequestCompactionPolicy(t *testing.T) {
	for _, mode := range []string{"enabled", "disabled", "planning"} {
		t.Run(mode, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			w, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(map[string]any{"role": "assistant", "content": strings.Repeat("old content ", 2000)})
			_, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: "old-answer", ParentID: "user-1", LoopName: "root", Message: raw})
			if err != nil {
				t.Fatal(err)
			}
			if mode == "planning" {
				_, err = w.Append(context.Background(), sessions.Entry{Kind: "planning_enter", ID: "planning", ParentID: "old-answer", LoopName: "root"})
				if err != nil {
					t.Fatal(err)
				}
			}
			_ = w.Close()
			service := engine.Server.(childServer)
			service.spec.CompactionRatio = .75
			service.spec.Provider.ContextWindow = 2000
			if mode == "disabled" {
				service.spec.CompactionRatio = 0
			}
			engine.Server = service
			model := &s1CompactionParityModel{}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "pre-compact", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"latest task"`)}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			first, _ := json.Marshal(model.requests[0].Messages)
			if mode != "disabled" {
				if model.summaries != 1 || !strings.Contains(string(first), "compaction-summary") || strings.Contains(string(first), "old content") {
					t.Fatalf("pre-request compaction lost: calls=%d messages=%s", model.summaries, first)
				}
			} else if model.summaries != 0 || !strings.Contains(string(first), "old content") {
				t.Fatalf("%s altered history: summaries=%d", mode, model.summaries)
			}
			if !strings.Contains(string(first), "latest task") {
				t.Fatal("new user message lost")
			}
		})
	}
}

func TestS1LargeToolBurstArchivedBeforeSecondRequest(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.CompactionRatio = .2
	service.spec.Provider.ContextWindow = 20000
	service.spec.ToolNames = map[string]string{"Read": "file_ops:Read"}
	engine.Server = service
	model := &s1CompactionParityModel{mode: "burst"}
	engine.Model = model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return s1BurstTool{}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "burst", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.chats != 2 || model.summaries != 0 {
		t.Fatalf("chats=%d summaries=%d", model.chats, model.summaries)
	}
	count := 0
	for _, value := range model.requests[1].Messages {
		message := value.(map[string]any)
		if message["role"] == "tool" {
			count++
			text := message["content"].(string)
			if !strings.Contains(text, "历史工具结果已折叠") || len([]rune(text)) >= 1200 {
				t.Fatalf("large result not archived: chars=%d", len([]rune(text)))
			}
		}
	}
	if count != 6 {
		t.Fatalf("tool chain count=%d", count)
	}
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	found := false
	for _, entry := range history.Entries {
		found = found || entry.Kind == "tool_result_archive"
	}
	if !found {
		t.Fatal("no durable archive")
	}
}

func TestS1NoAutoCompactionAfterPauseOrEmpty(t *testing.T) {
	for _, mode := range []string{"pause", "empty"} {
		t.Run(mode, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := engine.Server.(childServer)
			service.spec.CompactionRatio = .75
			service.spec.Provider.ContextWindow = 2000
			service.spec.ToolNames = map[string]string{"AskUserQuestion": "builtin:AskUserQuestion"}
			engine.Server = service
			model := &s1CompactionParityModel{mode: mode}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: mode, Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"new task"`)}})
			err := engine.Run(context.Background(), claim)
			if mode == "empty" && err == nil {
				t.Fatal("empty answer succeeded")
			}
			if mode == "pause" && err != nil {
				t.Fatal(err)
			}
			if model.summaries != 0 {
				t.Fatalf("%s started exit compaction", mode)
			}
			history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
			for _, entry := range history.Entries {
				if entry.Kind == "compaction" {
					t.Fatalf("%s wrote compaction", mode)
				}
			}
		})
	}
}

func TestS1ForcedRetryFailureAndCancellationStayInSameStep(t *testing.T) {
	for _, mode := range []string{"overflow", "cancel-forced"} {
		t.Run(mode, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := engine.Server.(childServer)
			service.spec.CompactionRatio = .75
			service.spec.Provider.ContextWindow = 128000
			engine.Server = service
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			model := &s1CompactionParityModel{mode: mode, cancel: cancel}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: mode, Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"new task"`)}})
			err := engine.Run(ctx, claim)
			if err != nil && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			wantSummaries := 3
			if mode == "cancel-forced" {
				wantSummaries = 1
			}
			if model.summaries != wantSummaries {
				t.Fatalf("summary calls=%d", model.summaries)
			}
			wantChats := 4
			if mode == "cancel-forced" {
				wantChats = 1
			}
			if model.chats != wantChats {
				t.Fatalf("restarted full loop: chats=%d", model.chats)
			}
			history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
			counts := map[string]int{}
			var status, reason string
			for _, entry := range history.Entries {
				counts[entry.Kind]++
				if entry.Kind == "run_end" {
					_ = json.Unmarshal(entry.Extra["status"], &status)
					_ = json.Unmarshal(entry.Extra["finish_reason"], &reason)
				}
			}
			if counts["run_start"] != 1 || counts["step_start"] != 1 || counts["step_end"] != 1 || counts["run_end"] != 1 {
				t.Fatalf("unpaired lifecycle=%v", counts)
			}
			if mode == "overflow" && (status != "failed" || reason != "context_length_exceeded") {
				t.Fatalf("overflow outcome=%s/%s", status, reason)
			}
			if mode == "cancel-forced" && status != "interrupted" {
				t.Fatalf("cancel status=%s", status)
			}
		})
	}
}

func TestS1ExitCompactionCancellationPreservesCompletedChat(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.CompactionRatio = .75
	service.spec.Provider.ContextWindow = 2000
	engine.Server = service
	model := &s1CompactionParityModel{mode: "auto-cancel", entered: make(chan struct{})}
	engine.Model = model
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "exit-compaction", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"latest task"`)}})
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claim) }()
	select {
	case <-model.entered:
	case <-ctx.Done():
		t.Fatal("exit compaction never began")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	terminal := 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			terminal++
			if string(entry.Extra["status"]) != `"completed"` {
				t.Fatal("chat not completed before auto compaction")
			}
		}
	}
	if terminal != 1 {
		t.Fatalf("chat terminal count before compaction=%d", terminal)
	}
	if _, err := queue.SendCommand(context.Background(), "s1", runner.Command{ID: "cancel-maintenance", Kind: "CancelCompaction", Payload: json.RawMessage(`{"run_id":"exit-compaction"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("compaction did not settle")
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	terminal = 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			terminal++
			if string(entry.Extra["status"]) != `"completed"` {
				t.Fatal("auto-compaction cancel changed completed chat")
			}
		}
		if entry.Kind == "compaction" && len(entry.Message) > 0 {
			t.Fatal("cancelled auto compaction wrote summary")
		}
	}
	if terminal != 1 {
		t.Fatalf("duplicate chat terminal=%d", terminal)
	}
}

type smallWindowContinuationModel struct {
	summaries, chats, overflows int
	failSummaries               bool
	sawOldAttachment            bool
}

func (m *smallWindowContinuationModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	raw, _ := json.Marshal(req.Messages)
	if strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "压缩助手") {
		m.summaries++
		m.sawOldAttachment = m.sawOldAttachment || strings.Contains(string(raw), "OLD_ATTACHMENT_0")
		if m.failSummaries {
			return llm.Message{}, errors.New("summary unavailable")
		}
		if len(raw)*13/40 > 400000 {
			m.overflows++
			return llm.Message{}, llm.ErrContextLengthExceeded
		}
		return llm.Message{Role: "assistant", Content: "Continue the original task: start.", FinishReason: "stop"}, nil
	}
	m.chats++
	if len(raw)*13/40 > 400000 {
		return llm.Message{}, llm.ErrContextLengthExceeded
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func Test400KRunnerContinuesSingleUserTextHistory(t *testing.T) {
	for _, ratio := range []float64{.75, 0} {
		t.Run(fmt.Sprint(ratio), func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(map[string]any{"role": "assistant", "content": strings.Repeat("x", 2600000)})
			if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "long-answer", ParentID: "user-1", LoopName: "root", Message: raw}); err != nil {
				t.Fatal(err)
			}
			_ = writer.Close()
			service := engine.Server.(childServer)
			service.spec.BranchTip = "long-answer"
			service.spec.CompactionRatio = ratio
			service.spec.Provider.ContextWindow = 400000
			engine.Server = service
			model := &smallWindowContinuationModel{}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "small-window", Kind: "start"})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			status := s1ChatStatus(t, s1ChatRecords(t, workspace))
			if status != "completed" || model.summaries < 2 || model.overflows == 0 || model.chats == 0 {
				t.Fatalf("continuation failed: status=%s model=%+v", status, model)
			}
		})
	}
}

func Test400KRunnerFallsBackToReadableOriginalWhenSummaryFails(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"role": "assistant", "content": "ORIGINAL_PROGRESS " + strings.Repeat("x", 2600000)})
	if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: "long-answer", ParentID: "user-1", LoopName: "root", Message: raw}); err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	service := engine.Server.(childServer)
	service.spec.BranchTip = "long-answer"
	service.spec.CompactionRatio = .75
	service.spec.Provider.ContextWindow = 400000
	engine.Server = service
	m := &smallWindowContinuationModel{failSummaries: true}
	engine.Model = m
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "fallback", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if status := s1ChatStatus(t, s1ChatRecords(t, workspace)); status != "completed" {
		t.Fatalf("status=%s", status)
	}
	files, err := filepath.Glob(filepath.Join(workspace, "s1", "archive", "*", "context-snapshot-*.json"))
	if err != nil || len(files) != 1 {
		t.Fatalf("snapshot files=%v err=%v", files, err)
	}
	original, err := os.ReadFile(files[0])
	if err != nil || !strings.Contains(string(original), "ORIGINAL_PROGRESS") || !strings.Contains(string(original), "start") {
		t.Fatalf("original lost: err=%v", err)
	}
}

func Test400KForcedRecoveryDropsOldMessageAttachmentsAndRehydratesCurrent(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := "user-1"
	for i := 0; i < 13; i++ {
		source, _ := json.Marshal(map[string]any{"kind": "application-attachments", "key": fmt.Sprint(i), "form": "snapshot", "version": 1})
		data, _ := json.Marshal(map[string]any{"contribution_name": "application_attachments:" + fmt.Sprint(i), "action": "published", "revision": "old"})
		message, _ := json.Marshal(map[string]any{"role": "assistant", "content": fmt.Sprintf("OLD_ATTACHMENT_%d ", i) + strings.Repeat("x", 200000)})
		id := fmt.Sprintf("attachment-%d", i)
		if _, err := w.Append(context.Background(), sessions.Entry{Kind: "context", ID: id, ParentID: parent, LoopName: "root", Message: message, Extra: map[string]json.RawMessage{"source": source, "data": data}}); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	_ = w.Close()
	service := engine.Server.(childServer)
	service.spec.BranchTip = parent
	service.spec.CompactionRatio = 0
	service.spec.Provider.ContextWindow = 400000
	service.atoms = []serverapi.Atom{{Name: "application_attachments:current", Status: "present", InjectionPolicy: "once", UpdateFormat: "snapshot", Value: &serverapi.ContextValue{Content: "CURRENT_ATTACHMENT", Source: map[string]any{"kind": "application-attachments", "key": "current", "form": "snapshot", "version": 1, "scope": "message"}}}}
	engine.Server = service
	m := &smallWindowContinuationModel{}
	engine.Model = m
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "attachments", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"continue"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if status := s1ChatStatus(t, s1ChatRecords(t, workspace)); status != "completed" || m.chats != 2 || m.summaries == 0 || !m.sawOldAttachment {
		t.Fatalf("status=%s model=%+v", status, m)
	}
	h, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	encoded, _ := json.Marshal(modelHistory(h.ActiveBranchEntries()))
	if !strings.Contains(string(encoded), "CURRENT_ATTACHMENT") || strings.Contains(string(encoded), "OLD_ATTACHMENT_0 ") {
		t.Fatal("old/current attachment boundary was not respected")
	}
}

func Test400KSummaryRetainsArchivedRecentResultsAfterRehydration(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := "user-1"
	appendMessage := func(id string, message map[string]any) {
		raw, _ := json.Marshal(message)
		if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	appendMessage("long-prose", map[string]any{"role": "assistant", "content": strings.Repeat("x", 2600000)})
	for i := 0; i < 3; i++ {
		id := fmt.Sprint(i)
		appendMessage("call-"+id, map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": id, "type": "function", "function": map[string]any{"name": "Bash", "arguments": "{}"}}}})
		appendMessage("result-"+id, map[string]any{"role": "tool", "tool_call_id": id, "content": strings.Repeat("y", 500000)})
	}
	_ = w.Close()
	service := engine.Server.(childServer)
	service.spec.BranchTip, service.spec.CompactionRatio = parent, .75
	service.spec.Provider.ContextWindow = 400000
	engine.Server = service
	m := &smallWindowContinuationModel{}
	engine.Model = m
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "fold-summary", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if status := s1ChatStatus(t, s1ChatRecords(t, workspace)); status != "completed" || m.chats != 1 {
		t.Fatalf("status=%s model=%+v", status, m)
	}
}
