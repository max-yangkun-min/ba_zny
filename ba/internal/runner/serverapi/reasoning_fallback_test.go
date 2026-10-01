package serverapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func TestProviderReasoningFallbackUsesAdvertisedCandidateOnce(t *testing.T) {
	for _, test := range []struct {
		name                string
		failAgain, override bool
	}{
		{name: "success"}, {name: "rejected_again", failAgain: true}, {name: "admin_override", failAgain: true, override: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var policy Provider
			if err := json.Unmarshal([]byte(`{"model":"m","thinking_params":{"reasoning_effort":"maximum"},"reasoning_fallbacks":[{"value":"advanced","preference":2,"thinking_params":{"reasoning_effort":"advanced"}},{"value":"low","preference":4,"thinking_params":{"reasoning_effort":"low"}}]}`), &policy); err != nil {
				t.Fatal(err)
			}
			calls, resets := 0, 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				want := "maximum"
				if calls > 1 {
					want = "advanced"
				}
				if test.override {
					want = "pinned"
				}
				if body["reasoning_effort"] != want {
					t.Errorf("effort=%v want=%s", body["reasoning_effort"], want)
				}
				provider, _ := body["provider"].(map[string]any)
				order, _ := provider["order"].([]any)
				if len(order) != 1 || order[0] != "preferred" {
					t.Errorf("provider order=%v", body["provider"])
				}
				if calls == 1 || test.failAgain {
					w.WriteHeader(400)
					fmt.Fprint(w, `{"error":{"message":"Unsupported reasoning. Valid levels: low, or advanced. Received: maximum"}}`)
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			extra := map[string]any{"provider": map[string]any{"order": []string{"preferred"}}}
			if test.override {
				extra["reasoning_effort"] = "pinned"
			}
			result, err := llm.New().Complete(context.Background(), policy.Request(llm.Request{URL: endpoint.URL, ExtraBody: extra}), func(event llm.DeltaEvent) {
				if event.Reset {
					resets++
				}
			})
			if calls != 2 || resets != 1 {
				t.Fatalf("calls=%d resets=%d error=%v", calls, resets, err)
			}
			if test.failAgain != (err != nil) {
				t.Fatalf("result=%+v error=%v", result, err)
			}
			if policy.ThinkingParams["reasoning_effort"] != "maximum" {
				t.Fatal("frozen provider mutated")
			}
		})
	}
}
