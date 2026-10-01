package serverapi

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"testing"
	"time"
)

func TestProviderPolicyWireAndRequest(t *testing.T) {
	var provider Provider
	if err := json.Unmarshal([]byte(`{"model":"m","request_timeout_seconds":42.5,"verify_tls":false,"replay_reasoning_details":true,"requires_reasoning_replay":true,"supports_stream_usage":true}`), &provider); err != nil {
		t.Fatal(err)
	}
	request := provider.Request(llm.Request{URL: "endpoint", APIKey: "secret", Messages: []any{"message"}})
	if request.RequestTimeout != 42500*time.Millisecond || request.VerifyTLS == nil || *request.VerifyTLS || !request.StreamUsage || request.Model != "m" || request.URL != "endpoint" || request.APIKey != "secret" || len(request.Messages) != 1 {
		t.Fatalf("request=%+v", request)
	}
	options := provider.MessageOptions()
	if !options.ReplayReasoning || !options.ReplayReasoningDetails {
		t.Fatalf("options=%+v", options)
	}
	if (Provider{}).Request(llm.Request{}).VerifyTLS != nil {
		t.Fatal("missing TLS policy acquired insecure default")
	}
}
