package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
			if mode == "enabled" {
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
			if !strings.Contains(text, "已归档工具结果") || len([]rune(text)) >= 1200 {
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
			if model.summaries != 1 {
				t.Fatalf("summary calls=%d", model.summaries)
			}
			wantChats := 2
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
