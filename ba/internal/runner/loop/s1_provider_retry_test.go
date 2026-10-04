package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type retryChildServer struct{ s1HTTPModelServer }

func (retryChildServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, SystemPrompt: "child prompt", ToolNames: map[string]string{"Write": "file_ops:Write"}}, nil
}

type retryTrackingTool struct {
	mu    sync.Mutex
	calls []string
}

func (tool *retryTrackingTool) Call(_ context.Context, _, _, id string, _ map[string]any) ToolResult {
	tool.mu.Lock()
	defer tool.mu.Unlock()
	tool.calls = append(tool.calls, id)
	return ToolResult{Output: "written"}
}
func (*retryTrackingTool) Close() error { return nil }

func TestS1ProviderRetryDoesNotReplayTools(t *testing.T) {
	for _, test := range []struct{ child, stall bool }{{false, false}, {true, false}, {false, true}, {true, true}} {
		child := test.child
		t.Run(fmt.Sprintf("child=%v/stall=%v", child, test.stall), func(t *testing.T) {
			var attempts, parentCalls atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					Messages json.RawMessage `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
					t.Error(err)
				}
				w.Header().Set("Content-Type", "text/event-stream")
				if child && !strings.Contains(string(request.Messages), "child prompt") {
					if parentCalls.Add(1) == 1 {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"agent\",\"function\":{\"name\":\"Agent\",\"arguments\":\"{\\\"description\\\":\\\"write\\\",\\\"prompt\\\":\\\"write twice\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n")
					} else {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"parent done\"}}]}\n\ndata: [DONE]\n\n")
					}
					return
				}
				attempt := attempts.Add(1)
				if attempt <= 3 {
					id := []string{"first", "abandoned", "final"}[attempt-1]
					fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":%q,\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\n", id)
				} else {
					fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"}}]}\n\n")
				}
				if attempt != 2 {
					fmt.Fprint(w, "data: [DONE]\n\n")
				} else if test.stall {
					w.(http.Flusher).Flush()
					<-r.Context().Done()
				}
			}))
			defer endpoint.Close()
			engine, queue, workspace, _ := childRunFixture(t, false)
			engine.Model = llm.New()
			engine.Server = retryChildServer{s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", MaxTurns: 5, Provider: serverapi.Provider{Model: "test", RequestTimeoutSeconds: 0.2},
				SystemPrompt: "root prompt", ToolNames: map[string]string{"Write": "file_ops:Write", "Agent": "fork:Agent"},
				Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
			}}}}
			tool := &retryTrackingTool{}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "retry", Kind: "start"})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			tool.mu.Lock()
			defer tool.mu.Unlock()
			if !reflect.DeepEqual(tool.calls, []string{"first", "final"}) || attempts.Load() != 4 {
				t.Fatalf("tool calls=%v provider attempts=%d", tool.calls, attempts.Load())
			}
			records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			var durableCalls []string
			for _, record := range records {
				var message llm.Message
				_ = json.Unmarshal(record.Message, &message)
				for _, call := range message.ToolCalls {
					if call.Function.Name == "Write" {
						durableCalls = append(durableCalls, call.ID)
					}
				}
			}
			if !reflect.DeepEqual(durableCalls, tool.calls) {
				t.Fatalf("abandoned output reached history: durable=%v executed=%v", durableCalls, tool.calls)
			}
		})
	}
}
