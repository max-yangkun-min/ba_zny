package loop

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

type backgroundModel struct{ sawCompletion bool }

func (m *backgroundModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	encoded, _ := json.Marshal(req.Messages)
	m.sawCompletion = strings.Contains(string(encoded), "bg-123") && strings.Contains(string(encoded), "check time")
	return llm.Message{Role: "assistant", Content: "task finished"}, nil
}

func TestBackgroundCompletionWakesEndedRun(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("prior-run", json.RawMessage(`{"model":"test"}`))
	end, _ := sessions.RunEndEntry("prior-run", sessions.RunOutcome{Status: "completed"})
	for _, entry := range []sessions.Entry{start, end} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "bg_logs")
	dir := filepath.Join(root, "bg-123")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"meta.json":   `{"id":"bg-123","run_nonce":"nonce"}`,
		"result.json": `{"run_nonce":"nonce","exit_code":0}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	task := runner.BackgroundTask{SessionID: "s1", UserID: "alice", TaskID: "bg-123", RunNonce: "nonce",
		HostRoot: root, ContainerRoot: "/var/blade/bg", Command: "date", Description: "check time"}
	if err := runner.RegisterBackgroundTask(workspace, task); err != nil {
		t.Fatal(err)
	}
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	model := &backgroundModel{}
	engine.Model = model
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if !model.sawCompletion {
		t.Fatal("background completion did not reach the resumed model")
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range entries {
		if entry.Kind == "message" && strings.Contains(string(entry.Extra["notification_id"]), runner.BackgroundNotificationID(task)) {
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) != nil || message["_start_reason"] != "background-completion" {
				t.Fatalf("wakeup history marker missing: %s", entry.Message)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("completion input missing from history")
	}
}
