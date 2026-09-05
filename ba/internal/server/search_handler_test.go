package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

func TestSearchHandlerPreservesAuthenticationFailureDetail(t *testing.T) {
	const detail = "license invalid"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"detail":"` + detail + `"}`))
	}))
	defer upstream.Close()

	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	handler := NewSearchHandler(nil, client, "")
	request := httptest.NewRequest(http.MethodGet, "/api/search?q=budget", nil)
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	if response.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%q", response.Code, response.Body.String())
	}
	if !strings.Contains(response.Body.String(), `"detail":"`+detail+`"`) {
		t.Fatalf("authentication detail was lost: %q", response.Body.String())
	}
}
