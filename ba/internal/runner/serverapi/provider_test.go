package serverapi

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestProviderPolicyWireAndRequest(t *testing.T) {
	var provider Provider
	if err := json.Unmarshal([]byte(`{"model":"m","model_auth_mode":"fixed_key","request_timeout_seconds":42.5,"verify_tls":false,"replay_reasoning_details":true,"requires_reasoning_replay":true,"supports_stream_usage":true,"tool_result_image_mode":"inline"}`), &provider); err != nil {
		t.Fatal(err)
	}
	request := provider.Request(llm.Request{URL: "endpoint", APIKey: "secret", Messages: []any{"message"}})
	if request.ModelAuthMode != "fixed_key" || request.RequestTimeout != 42500*time.Millisecond || request.VerifyTLS == nil || *request.VerifyTLS || !request.StreamUsage || request.Model != "m" || request.URL != "endpoint" || request.APIKey != "secret" || len(request.Messages) != 1 {
		t.Fatalf("request=%+v", request)
	}
	options := provider.MessageOptions("")
	if !options.ReplayReasoning || !options.ReplayReasoningDetails || options.ToolResultImageMode != "inline" {
		t.Fatalf("options=%+v", options)
	}
	if (Provider{}).Request(llm.Request{}).VerifyTLS != nil {
		t.Fatal("missing TLS policy acquired insecure default")
	}
}

func TestProviderRequestPreservesTokenFieldAndExplicitToolChoice(t *testing.T) {
	for _, withTools := range []bool{true, false} {
		t.Run(fmt.Sprint(withTools), func(t *testing.T) {
			var provider Provider
			if err := json.Unmarshal([]byte(`{"model":"m","max_tokens":9,"max_tokens_field":"max_completion_tokens","tool_choice":"required","temperature":0,"top_p":0,"thinking_params":{"reasoning_effort":"high"},"supports_stream_usage":true}`), &provider); err != nil {
				t.Fatal(err)
			}
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["max_completion_tokens"] != float64(9) || body["max_tokens"] != nil {
					t.Errorf("token fields=%v", body)
				}
				if body["model"] != "m" || body["temperature"] != float64(0) || body["top_p"] != float64(0) || body["reasoning_effort"] != "high" || body["stream"] != true || body["stream_options"] == nil {
					t.Errorf("request policy=%v", body)
				}
				if withTools {
					if body["tools"] == nil || body["tool_choice"] != "required" {
						t.Errorf("tool policy=%v", body)
					}
				} else if body["tools"] != nil || body["tool_choice"] != nil {
					t.Errorf("tool choice without tools=%v", body)
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			request := llm.Request{URL: endpoint.URL}
			if withTools {
				request.Tools = []any{map[string]any{"type": "function", "function": map[string]any{"name": "test"}}}
			}
			if _, err := llm.New().Complete(context.Background(), provider.Request(request), nil); err != nil {
				t.Fatal(err)
			}
		})
	}
}
