package llm

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestImageRejectionRecognizesOnlyLegacyErrors(t *testing.T) {
	for _, tc := range []struct {
		name     string
		status   int
		body     string
		rejected bool
	}{
		{"400", 400, `{"error":{"message":"Model does not support image input"}}`, true},
		{"plain-404", 404, `No endpoints found that support image input`, true},
		{"missing-message", 400, `{"error":{"code":"does not support image input"}}`, true},
		{"empty-message", 400, `{"error":{"message":"","detail":"does not support image input"}}`, true},
		{"404", 404, `{"error":{"message":"Image input is not supported"}}`, true},
		{"other-message", 400, `{"error":{"message":"invalid schema","metadata":"does not support image input"}}`, false},
		{"other-status", 422, `{"error":{"message":"does not support image input"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer endpoint.Close()
			_, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "vision", VisionOverrideEpoch: "stable"}, nil)
			if errors.Is(err, ErrImageInputUnsupported) != tc.rejected || calls.Load() != 1 {
				t.Fatalf("error=%v calls=%d", err, calls.Load())
			}
			if ModelSupportsImageInput(endpoint.URL+"/", " vision ", "stable") == tc.rejected {
				t.Fatal("wrong cached image policy")
			}
			if !ModelSupportsImageInput(endpoint.URL, "vision", "reset") {
				t.Fatal("reset epoch retained negative observation")
			}
		})
	}
}

func TestTextOnlyOverrideCacheIsBoundedAcrossResets(t *testing.T) {
	for n := 0; n < 260; n++ {
		markModelTextOnly("http://cache-bound.test", "vision", fmt.Sprint(n))
	}
	textOnlyModels.RLock()
	size := len(textOnlyModels.keys)
	textOnlyModels.RUnlock()
	if size != 256 || !ModelSupportsImageInput("http://cache-bound.test", "vision", "0") || ModelSupportsImageInput("http://cache-bound.test", "vision", "259") {
		t.Fatalf("override cache size=%d", size)
	}
}
