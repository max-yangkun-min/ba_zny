package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type responseContractServer struct {
	strictImageServer
	streaming bool
}

func (s responseContractServer) GetCredential(ctx context.Context, lookup serverapi.Lookup) (serverapi.Credential, error) {
	credential, err := s.strictImageServer.GetCredential(ctx, lookup)
	credential.LLMExtraBody = map[string]any{"stream": s.streaming}
	return credential, err
}

type responseContractTool struct {
	childTool
	mu  sync.Mutex
	ids []string
}

func (t *responseContractTool) Call(_ context.Context, _, _, id string, _ map[string]any) ToolResult {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.ids = append(t.ids, id)
	return ToolResult{Output: "result " + id}
}

type responseContractModel struct {
	client  *llm.Client
	mu      sync.Mutex
	created map[string]bool
}

func (m *responseContractModel) Complete(ctx context.Context, req llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	return m.client.Complete(ctx, req, func(delta llm.DeltaEvent) {
		if delta.Type == "llm:tool_call:created" {
			m.mu.Lock()
			m.created[delta.ID] = true
			m.mu.Unlock()
		}
		if onDelta != nil {
			onDelta(delta)
		}
	})
}

func strictToolPairs(messages []map[string]any) error {
	seen := map[string]bool{}
	pending := map[string]bool{}
	for _, message := range messages {
		if message["role"] == "tool" {
			id, _ := message["tool_call_id"].(string)
			if !pending[id] {
				return fmt.Errorf("orphan/duplicate tool result %q", id)
			}
			delete(pending, id)
			continue
		}
		if len(pending) > 0 {
			return fmt.Errorf("missing results: %v", pending)
		}
		if message["role"] != "assistant" {
			continue
		}
		calls, _ := message["tool_calls"].([]any)
		for _, raw := range calls {
			call := raw.(map[string]any)
			id, _ := call["id"].(string)
			if id == "" || seen[id] {
				return fmt.Errorf("duplicate tool-call ID %q", id)
			}
			seen[id] = true
			pending[id] = true
		}
	}
	if len(pending) > 0 {
		return fmt.Errorf("missing final results: %v", pending)
	}
	return nil
}

func TestResponseContractsReachStrictProviderFromRootAndChild(t *testing.T) {
	for _, child := range []bool{false, true} {
		for _, streaming := range []bool{true, false} {
			t.Run(fmt.Sprintf("child=%t/stream=%t", child, streaming), func(t *testing.T) {
				engine, queue, workspace, _ := childRunFixture(t, false)
				calls := map[bool]int{}
				var mu sync.Mutex
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var body struct {
						Messages []map[string]any `json:"messages"`
					}
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Error(err)
						return
					}
					if err := strictToolPairs(body.Messages); err != nil {
						t.Error(err)
						http.Error(w, err.Error(), 400)
						return
					}
					isChild := r.Header.Get("X-Eval-Agent-Kind") == "fork"
					mu.Lock()
					round := calls[isChild]
					calls[isChild]++
					mu.Unlock()
					answer := map[string]any{"content": "done", "reasoning_text": "think", "reasoning_details": []any{map[string]any{"type": "reasoning.encrypted", "data": "opaque", "signature": "signed"}}}
					makeCall := func(id, name, args string, index int) map[string]any {
						return map[string]any{"index": index, "id": id, "type": "function", "function": map[string]any{"name": name, "arguments": args}}
					}
					if child && !isChild && round == 0 {
						answer["tool_calls"] = []any{makeCall("parent-agent", "Agent", `{"description":"inspect","prompt":"read"}`, 0)}
					} else if !child || isChild {
						if round == 0 {
							answer["tool_calls"] = []any{makeCall("repeated", "Read", "{}", 0), makeCall("repeated", "Read", "{}", 1)}
						}
						if round == 1 {
							answer["tool_calls"] = []any{makeCall("repeated", "Read", "{}", 0)}
						}
					}
					key := "message"
					if streaming {
						key = "delta"
					}
					raw, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{key: answer, "finish_reason": "stop"}}})
					if streaming {
						fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", raw)
					} else {
						fmt.Fprint(w, string(raw))
					}
				}))
				defer endpoint.Close()
				service := responseContractServer{strictImageServer: strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}, streaming: streaming}
				service.spec.Provider.RequiresReasoningReplay = true
				service.spec.Provider.ReplayReasoningDetails = true
				service.spec.ToolNames["Read"] = "builtin:Read"
				engine.Server = service
				model := &responseContractModel{client: llm.New(), created: map[string]bool{}}
				engine.Model = model
				tool := &responseContractTool{}
				engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					return tool, nil
				}
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "response-contract", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"inspect"`)}})
				if err := engine.Run(context.Background(), claim); err != nil {
					t.Fatal(err)
				}
				if len(tool.ids) != 3 || tool.ids[0] != "repeated" || tool.ids[1] == "repeated" || tool.ids[2] == "repeated" || tool.ids[1] == tool.ids[2] {
					t.Fatalf("execution IDs=%v", tool.ids)
				}
				records := s1ChatRecords(t, workspace)
				if status := s1ChatStatus(t, records); status != "completed" {
					t.Fatal(status)
				}
				durableCalls := map[string]bool{}
				results := map[string]bool{}
				for _, record := range records {
					var message map[string]any
					_ = json.Unmarshal(record.Message, &message)
					if message["role"] == "tool" {
						results[fmt.Sprint(message["tool_call_id"])] = true
						continue
					}
					if message["role"] != "assistant" {
						continue
					}
					if message["_reasoning"] != "think" {
						t.Errorf("reasoning_text missing: %v", message)
					}
					details, _ := message["_reasoning_details"].([]any)
					if len(details) != 1 || details[0].(map[string]any)["signature"] != "signed" {
						t.Errorf("opaque details=%v", details)
					}
					calls, _ := message["tool_calls"].([]any)
					for _, raw := range calls {
						id := raw.(map[string]any)["id"].(string)
						if durableCalls[id] {
							t.Errorf("duplicate durable ID %s", id)
						}
						durableCalls[id] = true
						if !model.created[id] {
							t.Errorf("UI used a different ID: %s", id)
						}
					}
					blocks, _ := message["_blocks"].([]any)
					for _, raw := range blocks {
						block := raw.(map[string]any)
						if block["type"] == "tool_call" && !durableCalls[fmt.Sprint(block["id"])] {
							t.Errorf("block ID differs: %v", block)
						}
					}
				}
				for _, id := range tool.ids {
					if !durableCalls[id] || !results[id] {
						t.Errorf("execution/history association missing %s", id)
					}
				}
				if child && calls[true] != 3 || !child && calls[false] != 3 {
					t.Fatalf("provider rounds=%v", calls)
				}
			})
		}
	}
}

func TestResponseRetryDoesNotExecuteFailedAttemptTools(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	calls := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch calls {
		case 1:
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discard","function":{"name":"Read","arguments":"{}"}},{"index":1,"id":"discard","function":{"name":"Read","arguments":"{}"}}]}}]}`+"\n\n")
		case 2:
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"accepted","function":{"name":"Read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`+"\n\ndata: [DONE]\n\n")
		default:
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}
	}))
	defer endpoint.Close()
	service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
	service.spec.ToolNames["Read"] = "builtin:Read"
	engine.Server = service
	engine.Model = llm.New()
	tool := &responseContractTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "response-retry", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"inspect"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if calls != 3 || len(tool.ids) != 1 || tool.ids[0] != "accepted" {
		t.Fatalf("calls=%d executions=%v", calls, tool.ids)
	}
	for _, record := range s1ChatRecords(t, workspace) {
		var message struct {
			ToolCalls  []llm.ToolCall `json:"tool_calls"`
			ToolCallID string         `json:"tool_call_id"`
		}
		_ = json.Unmarshal(record.Message, &message)
		for _, call := range message.ToolCalls {
			if call.ID != "accepted" {
				t.Fatalf("failed tool persisted: %s", record.Message)
			}
		}
		if message.ToolCallID != "" && message.ToolCallID != "accepted" {
			t.Fatalf("failed tool result persisted: %s", record.Message)
		}
	}
}
