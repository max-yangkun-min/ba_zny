package loop

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type completedEvidenceServer struct{ childServer }

func (s completedEvidenceServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{SystemPrompt: "child prompt", ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, ToolNames: map[string]string{"Read": "code:run"}}, nil
}

type completedEvidenceTool struct {
	status  string
	entered chan struct{}
}

func (*completedEvidenceTool) Close() error { return nil }
func (tool *completedEvidenceTool) Call(ctx context.Context, _, _, _ string, _ map[string]any) ToolResult {
	close(tool.entered)
	result := ToolResult{Output: `{"status":"runtime_error"}`, IsError: true, CompletedEvidence: []sessionmcp.Evidence{{ID: "saved", Title: "Policy", Text: "saved paragraph"}}, Evidence: []sessionmcp.Evidence{{ID: "failed"}}}
	if tool.status != "error" {
		<-ctx.Done()
		result.Canceled = tool.status == "cancelled"
		result.Interrupted = tool.status == "unconfirmed"
	}
	return result
}

func TestChildProgramKeepsCompletedEvidenceOnFailureAndStop(t *testing.T) {
	for _, status := range []string{"error", "cancelled", "unconfirmed"} {
		t.Run(status, func(t *testing.T) {
			engine, queue, workspace, model := childRunFixture(t, false)
			model.requestCase = "evidence"
			engine.Server = completedEvidenceServer{engine.Server.(childServer)}
			tool := &completedEvidenceTool{status: status, entered: make(chan struct{})}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "evidence-" + status, Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(context.Background(), claim) }()
			select {
			case <-tool.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("child tool did not start")
			}
			if status != "error" {
				if _, err := queue.SendCommand(context.Background(), "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"evidence-` + status + `"}`)}); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case err := <-done:
				if err != nil && (status != "unconfirmed" || !strings.Contains(err.Error(), "tool execution state is unknown")) {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("run did not end")
			}
			records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, record := range records {
				var message map[string]any
				if record.Kind != "message" || json.Unmarshal(record.Message, &message) != nil || message["role"] != "tool" {
					continue
				}
				var saved []savedEvidence
				_ = json.Unmarshal(record.Message, &struct {
					Evidence *[]savedEvidence `json:"_evidence"`
				}{&saved})
				if len(saved) == 0 {
					continue
				}
				count++
				if len(saved) != 1 || saved[0].ID != "saved" || saved[0].N != 1 || !strings.HasPrefix(record.LoopName, "agent:") || message["_error"] != true {
					t.Fatalf("child evidence/status = %s", record.Message)
				}
				if !strings.Contains(modelMessage(message)["content"].(string), "[1] Policy") {
					t.Fatal("missing model citation")
				}
			}
			stream, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
			if err != nil {
				t.Fatal(err)
			}
			published := 0
			for _, item := range stream {
				var event runner.Event
				raw, _ := item.Values["payload"].(string)
				if json.Unmarshal([]byte(raw), &event) != nil || event.Kind != "message" {
					continue
				}
				var record sessions.Entry
				_ = json.Unmarshal(event.Payload, &record)
				var message map[string]any
				_ = json.Unmarshal(record.Message, &message)
				if strings.HasPrefix(record.LoopName, "agent:") && message["_evidence"] != nil {
					published++
				}
			}
			if published != 1 {
				t.Fatalf("published evidence count=%d", published)
			}
			if count != 1 {
				t.Fatalf("evidence message count=%d", count)
			}
			if status == "error" {
				raw, _ := json.Marshal(model.childRequest)
				if !strings.Contains(string(raw), "[1] Policy") {
					t.Fatalf("next child model request lost citation: %s", raw)
				}
			}
		})
	}
}
