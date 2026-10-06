package loop

import (
	"context"
	"encoding/json"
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

type wakeHookServer struct{ childServer }

func (wakeHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[{"command":"capture"}]}]}}`)}, nil
}

type changingHookServer struct {
	wakeHookServer
	tool      *wakeHookTool
	workspace string
}

func (s changingHookServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	if s.tool.calls > 0 {
		return "prompt-after-hook", nil
	}
	return "prompt-before-hook", nil
}
func (s changingHookServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	history, err := sessions.ReadRootHistoryAt(s.workspace, "s1")
	if err != nil {
		return nil, err
	}
	content := "context-before-completion"
	for _, entry := range history.Entries {
		if len(entry.Extra["notification_id"]) > 0 {
			content = "context-after-completion"
		}
	}
	return []serverapi.Atom{{Name: "memory", Status: "present", Value: &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "memory", "form": "diff", "key": "s1"}}}}, nil
}

func (s changingHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}

type wakeHookTool struct {
	message string
	calls   int
}

func (*wakeHookTool) Close() error { return nil }
func (*wakeHookTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{}
}
func (t *wakeHookTool) ExecuteHook(_ context.Context, _ string, payload string, _ time.Duration) (int, string, error) {
	var event struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal([]byte(payload), &event)
	t.calls++
	t.message = event.Message
	return 0, "", nil
}

type backgroundModel struct{ sawCompletion, sawHookPrompt, sawCompletionContext bool }

func (m *backgroundModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	encoded, _ := json.Marshal(req.Messages)
	m.sawCompletionContext = strings.Contains(string(encoded), "context-after-completion")
	m.sawHookPrompt = strings.Contains(string(encoded), "prompt-after-hook")
	m.sawCompletion = strings.Contains(string(encoded), "bg-123") && strings.Contains(string(encoded), "check time")
	return llm.Message{Role: "assistant", Content: "task finished"}, nil
}

func TestBackgroundCompletionWakesEndedRun(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	server := engine.Server.(childServer)
	server.spec.Message = json.RawMessage(`"old user message"`)
	hookTool := &wakeHookTool{}
	engine.Server = changingHookServer{wakeHookServer{server}, hookTool, workspace}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return hookTool, nil
	}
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
	if !model.sawCompletionContext {
		t.Fatal("first model request used context from before background admission")
	}
	if !model.sawHookPrompt {
		t.Fatal("first model request used prompt from before ChatStart")
	}
	if !model.sawCompletion {
		t.Fatal("background completion did not reach the resumed model")
	}
	if !strings.Contains(hookTool.message, "bg-123") || strings.Contains(hookTool.message, "old user message") {
		t.Fatalf("ChatStart received %q instead of the completion input", hookTool.message)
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
