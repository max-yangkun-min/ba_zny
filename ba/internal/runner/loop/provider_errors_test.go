package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestProviderContextOverflowCompactsBeforeRetry(t *testing.T) {
	for _, tc := range []struct {
		name     string
		status   int
		body     string
		overflow bool
	}{
		{"structured-413", 413, `{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"too many tokens"}}`, true},
		{"structured-sse-200", 200, "data: {\"error\":{\"type\":\"invalid_request_error\",\"code\":\"context_length_exceeded\",\"message\":\"too many tokens\"}}\n\n", true},
		{"structured-json-200", 200, `{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"too many tokens"}}`, true},
		{"message-sse-200", 200, "data: {\"error\":{\"message\":\"Maximum context length exceeded\"}}\n\n", false},
		{"code-only-json-200", 200, `{"error":{"code":"context_length_exceeded","message":"too many tokens"}}`, false},
		{"compaction-billing", 400, `{"error":{"message":"Maximum context length exceeded"}}`, true},
		{"message-400", 400, `{"error":{"message":"Maximum context length exceeded"}}`, true},
		{"message-413", 413, `{"error":{"message":"Maximum context length exceeded"}}`, false},
		{"code-only-413", 413, `{"error":{"code":"context_length_exceeded","message":"too many tokens"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			var chats, summaries atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					Messages []map[string]any `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
					t.Error(err)
				}
				text, _ := json.Marshal(request.Messages)
				if strings.Contains(request.Messages[0]["content"].(string), "压缩助手") {
					summaries.Add(1)
					if tc.name == "compaction-billing" {
						w.WriteHeader(http.StatusPaymentRequired)
						fmt.Fprint(w, `{"error":{"code":"insufficient_balance","message":"private billing diagnostic"}}`)
						return
					}
					fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"provider summary\"}}]}\n\ndata: [DONE]\n\n")
					return
				}
				if chats.Add(1) == 1 {
					w.WriteHeader(tc.status)
					if tc.name == "structured-sse-200" {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"abandoned-overflow-call\",\"function\":{\"name\":\"Write\",\"arguments\":\"{\"}}]}}]}\n\n")
					}
					fmt.Fprint(w, tc.body)
					return
				}
				if summaries.Load() != 1 || !strings.Contains(string(text), "provider summary") || !strings.Contains(string(text), "latest task") {
					t.Errorf("retry did not use compacted history: summaries=%d messages=%s", summaries.Load(), text)
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"}}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
			service.spec.CompactionRatio = .75
			service.spec.Provider.ContextWindow = 128000
			engine.Server, engine.Model = service, llm.New()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "overflow", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"latest task"`)}})
			err := engine.Run(context.Background(), claim)
			if tc.name == "compaction-billing" {
				if err != nil || chats.Load() != 1 || summaries.Load() != 1 {
					t.Fatalf("compaction retried a billing error: chats=%d summaries=%d err=%v", chats.Load(), summaries.Load(), err)
				}
				var terminal, assistant, compactionFailure string
				for _, record := range s1ChatRecords(t, workspace) {
					switch record.Kind {
					case "run_end":
						_ = json.Unmarshal(record.Extra["error"], &terminal)
					case "message":
						var message llm.Message
						if json.Unmarshal(record.Message, &message) == nil && message.Error {
							assistant = message.ErrorMessage
						}
					case "compaction":
						var data struct {
							Reason string `json:"reason"`
						}
						_ = json.Unmarshal(record.Extra["data"], &data)
						compactionFailure = data.Reason
					}
				}
				if !strings.Contains(terminal, "对话超出当前模型上下文上限") || !strings.Contains(terminal, "余额不足") ||
					terminal != assistant || !strings.Contains(compactionFailure, "余额不足") || strings.Contains(compactionFailure, "自动重试") ||
					strings.Contains(terminal+compactionFailure, "private") {
					t.Fatalf("terminal=%q assistant=%q compaction=%q", terminal, assistant, compactionFailure)
				}
				return
			}
			if tc.overflow {
				if err != nil || chats.Load() != 2 || summaries.Load() != 1 {
					t.Fatalf("overflow failed to compact: chats=%d summaries=%d err=%v", chats.Load(), summaries.Load(), err)
				}
				if got := s1ChatStatus(t, s1ChatRecords(t, workspace)); got != "completed" {
					t.Fatalf("status=%s", got)
				}
				for _, record := range s1ChatRecords(t, workspace) {
					if strings.Contains(string(record.Message), "abandoned-overflow-call") {
						t.Fatal("abandoned overflow attempt reached durable history")
					}
				}
			} else if err == nil || chats.Load() != 1 || summaries.Load() != 0 {
				t.Fatalf("non-overflow retried or compacted: chats=%d summaries=%d err=%v", chats.Load(), summaries.Load(), err)
			}
		})
	}
}

func TestImageRejectionDowngradesNextEngineRequest(t *testing.T) {
	for _, status := range []int{400, 404} {
		for _, source := range []string{"root", "child"} {
			t.Run(fmt.Sprintf("%s/%d", source, status), func(t *testing.T) {
				engine, queue, workspace, _ := childRunFixture(t, false)
				var rootCalls, childCalls, rejected atomic.Int32
				var wantImages atomic.Bool
				wantImages.Store(true)
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var request struct {
						Messages []map[string]any `json:"messages"`
					}
					if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
						t.Error(err)
					}
					isChild := request.Messages[0]["content"] == "child prompt"
					images := 0
					for _, message := range request.Messages {
						parts, _ := message["content"].([]any)
						for _, raw := range parts {
							part, _ := raw.(map[string]any)
							if part["type"] == "image_url" {
								images++
							}
						}
					}
					if isChild {
						if childCalls.Add(1) == 1 {
							fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"read-image\",\"function\":{\"name\":\"Read\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
							return
						}
					} else {
						rootCalls.Add(1)
					}
					if source == "root" && rejected.Load() == 0 || source == "child" && isChild {
						if images != 1 {
							t.Errorf("rejection had %d images", images)
						}
						rejected.Add(1)
						w.WriteHeader(status)
						fmt.Fprint(w, `{"error":{"message":"No endpoints found that support image input"}}`)
						return
					}
					expected := 0
					if wantImages.Load() {
						expected = 1
					}
					if source == "child" && rootCalls.Load() == 2 {
						expected = 0
					}
					if images != expected {
						t.Errorf("next request images=%d want=%d (root=%d child=%d)", images, expected, rootCalls.Load(), childCalls.Load())
					}
					if source == "child" && rootCalls.Load() == 1 {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"child-image\",\"function\":{\"name\":\"Agent\",\"arguments\":\"{\\\"description\\\":\\\"read chart\\\",\\\"prompt\\\":\\\"inspect chart\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n")
					} else {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"}}]}\n\ndata: [DONE]\n\n")
					}
				}))
				defer endpoint.Close()
				service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
				service.spec.Provider.SupportsVision = true
				service.spec.Provider.VisionOverrideEpoch = "before-reset"
				engine.Server, engine.Model = service, llm.New()
				asset, err := sessions.PrepareRunnerImage(workspace, "s1", imageFilterPNG("chart"))
				if err != nil {
					t.Fatal(err)
				}
				tool := &strictImageTool{url: "/api/sessions/s1/media/" + asset.AssetID}
				engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					return tool, nil
				}
				input, _ := json.Marshal([]any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": tool.url}}})
				run := func(id string, message json.RawMessage) error {
					claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: id, Kind: "start", Input: &runner.ChatInput{Message: message}})
					return engine.Run(context.Background(), claim)
				}
				err = run("reject-image", input)
				if source == "root" && !errors.Is(err, llm.ErrImageInputUnsupported) || source == "child" && err != nil {
					t.Fatalf("first request error=%v", err)
				}
				expectedRoot := int32(1)
				if source == "child" {
					expectedRoot = 2
				}
				if rejected.Load() != 1 || rootCalls.Load() != expectedRoot {
					t.Fatalf("rejected payload was retried: rejected=%d roots=%d", rejected.Load(), rootCalls.Load())
				}
				wantImages.Store(false)
				if err := run("text-only", json.RawMessage(`"continue"`)); err != nil {
					t.Fatal(err)
				}
				engine.Model = llm.New()
				if err := run("text-only-new-client", json.RawMessage(`"continue"`)); err != nil {
					t.Fatal(err)
				}
				for _, scope := range []string{"model", "endpoint", "reset"} {
					next := service
					switch scope {
					case "model":
						next.spec.Provider.Model = "other"
					case "endpoint":
						next.url += "/other"
					case "reset":
						next.spec.Provider.VisionOverrideEpoch = "after-reset"
					}
					engine.Server = next
					wantImages.Store(true)
					if err := run("image-"+scope, json.RawMessage(`"continue"`)); err != nil {
						t.Fatal(err)
					}
				}
				retained := 0
				for _, record := range s1ChatRecords(t, workspace) {
					if strings.Contains(string(record.Message), `"image_url"`) {
						retained++
					}
				}
				if retained == 0 {
					t.Fatal("image rejection mutated durable image history")
				}
			})
		}
	}
}
