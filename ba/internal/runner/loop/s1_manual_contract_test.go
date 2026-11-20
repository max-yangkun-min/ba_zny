package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
)

type s1ManualFailureModel struct {
	queue  runner.Redis
	cancel bool
	calls  int
}

func (m *s1ManualFailureModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.cancel {
		if _, err := m.queue.SendCommand(ctx, "s1", runner.Command{ID: "cancel-manual", Kind: "CancelCompaction", Payload: json.RawMessage(`{"run_id":"manual"}`)}); err != nil {
			return llm.Message{}, err
		}
		<-ctx.Done()
		return llm.Message{}, ctx.Err()
	}
	return llm.Message{}, errors.New("internal-secret")
}
func TestS1ManualCompactionHasOneSanitizedTerminalNotification(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		name := "failure"
		if cancelled {
			name = "cancel"
		}
		t.Run(name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			w, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range []sessions.Entry{{Kind: "message", ID: "old-reply", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"old result"}`)}, {Kind: "message", ID: "latest-task", ParentID: "old-reply", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"latest task"}`)}} {
				if _, err := w.Append(context.Background(), entry); err != nil {
					t.Fatal(err)
				}
			}
			_ = w.Close()
			engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 1, CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: 128000}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","start_reason":"manual-compaction"}`)}}
			model := &s1ManualFailureModel{queue: queue, cancel: cancelled}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "manual", Kind: "start", Input: &runner.ChatInput{StartReason: "manual-compaction"}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if model.calls != 1 {
				t.Fatalf("summary calls=%d", model.calls)
			}
			reader := server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
			records, err := reader.Read(context.Background(), 0)
			if err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootMetadataAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			controls := 0
			for _, entry := range history.Entries {
				if entry.Kind != "run_end" {
					continue
				}
				controls++
				var compactionRun bool
				_ = json.Unmarshal(entry.Extra["compaction_run"], &compactionRun)
				if !compactionRun {
					t.Fatal("maintenance changed business chat outcome")
				}
			}
			events := 0
			want := "compaction:error"
			if cancelled {
				want = "compaction:abort"
			}
			for _, record := range records {
				for _, event := range record["events"].([]map[string]any) {
					if event["type"] == "chat:start" || event["type"] == "chat:end" {
						t.Fatal("maintenance emitted business chat lifecycle")
					}
					inner := event
					if event["type"] == "log:notification" {
						outer := event["payload"].(map[string]any)
						inner = outer["event"].(map[string]any)
					}
					if inner["type"] == want {
						events++
					}
				}
			}
			raw, _ := json.Marshal(records)
			if events != 1 || controls != 1 || strings.Contains(string(raw), "internal-secret") {
				t.Fatalf("terminal events=%d controls=%d leaked=%v", events, controls, strings.Contains(string(raw), "internal-secret"))
			}
		})
	}
}
