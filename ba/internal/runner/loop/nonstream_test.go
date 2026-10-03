package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type nonStreamReadTool struct{ calls int }

func (t *nonStreamReadTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	t.calls++
	return ToolResult{Output: "file contents"}
}
func (*nonStreamReadTool) Close() error { return nil }

func TestNonStreamFallbackExecutesToolOnceAndPersistsResponse(t *testing.T) {
	requests := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		requests++
		if requests <= 2 {
			if requests == 2 && body["stream"] != false {
				t.Errorf("fallback stream=%v", body["stream"])
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"choices":[{"message":{"content":"checking","reasoning_details":[{"type":"reasoning.encrypted","data":"opaque","signature":"signed"}],"tool_calls":[{"id":"read-1","type":"function","function":{"name":"Read","arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3}}`)
			return
		}
		// The next model turn remains an ordinary streaming request. Its history
		// contains exactly the accepted JSON result, never the discarded first one.
		if body["stream"] != true {
			t.Errorf("mode leaked to next turn: %v", body["stream"])
		}
		assistants, tools := 0, 0
		for _, raw := range body["messages"].([]any) {
			message := raw.(map[string]any)
			if message["role"] == "assistant" {
				assistants++
				if message["reasoning_details"] == nil {
					t.Error("opaque reasoning missing on tool continuation")
				}
			}
			if message["role"] == "tool" {
				tools++
			}
		}
		if assistants != 1 || tools != 1 {
			t.Errorf("continuation assistants=%d tools=%d", assistants, tools)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer endpoint.Close()
	engine, queue, workspace, _ := childRunFixture(t, false)
	policy := serverapi.Provider{Model: "test", RequiresReasoningReplay: true, ReplayReasoningDetails: true, RequestTimeoutSeconds: 2}
	engine.Server = s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 3, Provider: policy, ToolNames: map[string]string{"Read": "builtin:Read"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
	tool := &nonStreamReadTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	model := llm.New()
	var attempts []llm.Attempt
	model.Observe = func(_ context.Context, attempt llm.Attempt) error { attempts = append(attempts, attempt); return nil }
	engine.Model = model
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "nonstream", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if requests != 3 || tool.calls != 1 || len(attempts) != 3 {
		t.Fatalf("requests=%d toolcalls=%d attempts=%d", requests, tool.calls, len(attempts))
	}
	records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	assistants, toolResults, ends := 0, 0, 0
	for _, record := range records {
		var message map[string]any
		_ = json.Unmarshal(record.Message, &message)
		if message["role"] == "assistant" {
			assistants++
			if message["content"] == "checking" && (message["_usage"] == nil || message["_reasoning_details"] == nil || message["_blocks"] == nil) {
				t.Fatalf("history metadata=%v", message)
			}
		}
		if message["role"] == "tool" {
			toolResults++
		}
		if record.Kind == "run_end" {
			ends++
		}
	}
	if assistants != 2 || toolResults != 1 || ends != 1 {
		t.Fatalf("durable assistants=%d tools=%d ends=%d", assistants, toolResults, ends)
	}
}
