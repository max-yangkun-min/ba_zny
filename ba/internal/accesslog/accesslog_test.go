package accesslog

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAttribution(t *testing.T) {
	for _, status := range []int{200, 401, 429} {
		var record map[string]any
		handler := middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if status != 401 {
				SetIdentity(r.Context(), "verified-user", "bearer")
			}
			SetRoute(r.Context(), "/api/sessions/{id}/env")
			w.WriteHeader(status)
		}), func(r map[string]any) { record = r })
		req := httptest.NewRequest("PUT", "http://localhost/api/sessions/s1/env?token=secret-query", nil)
		req.Header.Set("Authorization", "Bearer secret-header")
		req.Header.Set("Referer", "http://127.0.0.1:21550/path?token=secret-ref")
		req.Header.Set("X-User-ID", "forged-user")
		req.Header.Set("X-Request-ID", strings.Repeat("a", 32))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		data, _ := json.Marshal(record)
		if strings.Contains(string(data), "secret") || strings.Contains(string(data), "forged-user") {
			t.Fatal(string(data))
		}
		if record["referer_origin_claim"] != "http://127.0.0.1:21550" || w.Header().Get("X-Request-ID") != strings.Repeat("a", 32) {
			t.Fatal(record, w.Header())
		}
		if status == 401 && record["user_id"] != "" {
			t.Fatal(record)
		}
		if status != 401 && record["user_id"] != "verified-user" {
			t.Fatal(record)
		}
	}
}
func TestStreaming(t *testing.T) {
	var record map[string]any
	h := middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		if record != nil {
			t.Fatal("logged before completion")
		}
	}), func(r map[string]any) { record = r })
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/events", nil))
	if record["transport"] != true || record["status"] != 200 {
		t.Fatal(record)
	}
	if !validID.MatchString(record["request_id"].(string)) {
		t.Fatal(record)
	}
}
func TestQueueDoesNotBlock(t *testing.T) {
	// No writer is started in unit tests: filling the queue models blocked stdout.
	for len(records) < cap(records) {
		records <- map[string]any{}
	}
	before := dropped.Load()
	emit(map[string]any{})
	if dropped.Load() != before+1 {
		t.Fatal("missing drop")
	}
	for len(records) > 0 {
		<-records
	}
}
func BenchmarkAttribution(b *testing.B) {
	h := middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }), func(map[string]any) {})
	for i := 0; i < b.N; i++ {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("PUT", "/api/sessions/s/env", nil))
	}
}

func TestPathCredentials(t *testing.T) {
	for _, path := range []string{"/share/secret", "/api/share/secret/media/a", "/api/sessions/s1/share/secret", "/api/agent-board/projects/export/download/secret"} {
		if strings.Contains(safePath(path), "secret") || !strings.Contains(safePath(path), "[redacted]") {
			t.Fatal(safePath(path))
		}
	}
}

func TestPanicIsRecordedAndPropagated(t *testing.T) {
	var record map[string]any
	h := middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { panic("handler failure") }), func(r map[string]any) { record = r })
	defer func() {
		if recover() == nil {
			t.Fatal("panic swallowed")
		}
		if record["completed"] != false || record["status"] != 500 {
			t.Fatal(record)
		}
	}()
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/version", nil))
}
