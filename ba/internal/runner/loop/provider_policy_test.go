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
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestProviderDetailsReplayAfterToolAndHistoryReload(t *testing.T) {
	var requests []map[string]any
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		requests = append(requests, request)
		w.Header().Set("Content-Type", "text/event-stream")
		if len(requests) == 1 {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"index":0,"type":"reasoning.encrypted","data":"opaque","format":"anthropic-v1","unknown":"preserved"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"index":0,"signature":"signed"}],"tool_calls":[{"index":0,"id":"read-1","type":"function","function":{"name":"Read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`+"\n\ndata: [DONE]\n\n")
		} else {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}
	}))
	defer endpoint.Close()
	engine, queue, workspace, _ := childRunFixture(t, false)
	policy := serverapi.Provider{Model: "test", RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true, ReplayReasoningDetails: true, RequestTimeoutSeconds: 2}
	engine.Model = llm.New()
	engine.Server = s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 3, Provider: policy, ToolNames: map[string]string{"Read": "builtin:Read"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}}}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "provider", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if len(requests) != 2 {
		t.Fatalf("requests=%d", len(requests))
	}
	var live map[string]any
	for _, item := range requests[1]["messages"].([]any) {
		message := item.(map[string]any)
		if message["role"] == "assistant" {
			live = message
		}
	}
	var want any
	_ = json.Unmarshal([]byte(`[{"index":0,"type":"reasoning.encrypted","data":"opaque","format":"anthropic-v1","unknown":"preserved","signature":"signed"}]`), &want)
	if live == nil || !reflect.DeepEqual(live["reasoning_details"], want) || live["reasoning_content"] != nil {
		t.Fatalf("tool round lost raw replay: %#v", live)
	}
	records, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, record := range records {
		var message map[string]any
		_ = json.Unmarshal(record.Message, &message)
		if message["_reasoning_details"] == nil {
			continue
		}
		found = true
		if !reflect.DeepEqual(message["_reasoning_details"], want) {
			t.Fatalf("history=%#v", message)
		}
		replay, err := prepareConversation("system", []any{modelMessage(message)}, policy, "", workspace, "s1", map[string]string{})
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(replay[1])
		var recovered map[string]any
		_ = json.Unmarshal(encoded, &recovered)
		if !reflect.DeepEqual(recovered, live) {
			t.Fatalf("history replay differs: live=%#v recovered=%#v", live, recovered)
		}
	}
	if !found {
		t.Fatal("raw details absent from durable history")
	}
}

type providerCheckingChildModel struct {
	inner         *childModel
	t             *testing.T
	childRequests int
}

func (m *providerCheckingChildModel) Complete(ctx context.Context, request llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	if request.RequestTimeout != 42*time.Second || request.VerifyTLS == nil || *request.VerifyTLS || !request.StreamUsage {
		m.t.Errorf("root/child lost policy: %+v", request)
	}
	isChild := len(request.Messages) > 0 && strings.Contains(request.Messages[0].(map[string]any)["content"].(string), "child prompt")
	if isChild {
		m.childRequests++
		if m.childRequests == 2 {
			found := false
			for _, item := range request.Messages {
				message := item.(map[string]any)
				if message["role"] == "assistant" && message["reasoning_details"] != nil {
					raw, _ := json.Marshal(message["reasoning_details"])
					if string(raw) != `[{"data":"opaque","signature":"signed","type":"reasoning.encrypted"}]` || message["reasoning_content"] != nil {
						m.t.Errorf("child details=%s", raw)
					}
					found = true
				}
			}
			if !found {
				m.t.Error("child lost replay details")
			}
		}
	}
	answer, err := m.inner.Complete(ctx, request, onDelta)
	if isChild && m.childRequests == 1 {
		answer.ReasoningDetails = []map[string]any{{"type": "reasoning.encrypted", "data": "opaque", "signature": "signed"}}
	}
	return answer, err
}

func TestProviderPolicyAndDetailsReachChild(t *testing.T) {
	engine, queue, _, model := childRunFixture(t, false)
	model.requestCase = "reasoning"
	checked := &providerCheckingChildModel{inner: model, t: t}
	engine.Model = checked
	server := engine.Server.(childServer)
	verify := false
	server.spec.Provider = serverapi.Provider{Model: "test", RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true, ReplayReasoningDetails: true, RequestTimeoutSeconds: 42, VerifyTLS: &verify, SupportsStreamUsage: true}
	engine.Server = server
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "child-policy", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if checked.childRequests != 2 {
		t.Fatalf("child requests=%d", checked.childRequests)
	}
}
