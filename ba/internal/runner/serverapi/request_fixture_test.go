package serverapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

// Python supplies policies from the current compiler and expected requests from
// the retained Python builder. Only the model endpoint is a loopback fixture.
func TestProviderRequestCompatibilityFixture(t *testing.T) {
	path := os.Getenv("BLADE_PROVIDER_REQUEST_FIXTURE")
	if path == "" {
		t.Skip("enabled by the cross-language request test")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name            string         `json:"name"`
		Provider        Provider       `json:"provider"`
		Messages        []any          `json:"messages"`
		Tools           []any          `json:"tools"`
		ExtraBody       map[string]any `json:"extra_body"`
		Expected        map[string]any `json:"expected"`
		InitialExpected map[string]any `json:"initial_expected"`
		ErrorMessage    string         `json:"error_message"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			calls := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				want := test.Expected
				fallback := test.ErrorMessage != "" && calls == 1
				if fallback {
					want = test.InitialExpected
				}
				if !reflect.DeepEqual(body, want) {
					actual, _ := json.Marshal(body)
					expected, _ := json.Marshal(want)
					t.Errorf("actual=%s\nexpected=%s", actual, expected)
				}
				if fallback {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": test.ErrorMessage}})
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			request := test.Provider.Request(llm.Request{URL: endpoint.URL, Messages: test.Messages, Tools: test.Tools, ExtraBody: test.ExtraBody})
			if _, err := llm.New().Complete(context.Background(), request, nil); err != nil {
				t.Fatal(err)
			}
			wantCalls := 1
			if test.ErrorMessage != "" {
				wantCalls = 2
			}
			if calls != wantCalls {
				t.Fatalf("requests=%d want=%d", calls, wantCalls)
			}
		})
	}
}
