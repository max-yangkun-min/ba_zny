package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/payloads"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func TestObservationIngressAuthAndOwner(t *testing.T) {
	runtime, _ := chatRuntimeFixture(t)
	store := payloads.New(runtime.business.store.DB, false, t.TempDir(), "fixture")
	defer store.Close(context.Background())
	mux := http.NewServeMux()
	RegisterPayloadHandlers(mux, store)
	key := make([]byte, 32)
	handler := runnerServiceAuth(key, mux)
	base := map[string]any{"id": "00000000000000000000000000000001", "session_id": "s1", "user_id": "u", "loop_name": "root", "started_at": "2026-10-27", "finished_at": "2026-10-27", "duration_ms": 1, "model": "m", "source": "ui", "request_body": map[string]any{"messages": []any{}}}
	for _, tc := range []struct {
		name  string
		auth  bool
		key   string
		value any
		want  int
	}{
		{name: "missing-auth", want: 401},
		{name: "other-owner", auth: true, key: "user_id", value: "other", want: 404},
		{name: "missing-session", auth: true, key: "session_id", value: "missing", want: 404},
		{name: "uppercase-attempt", auth: true, key: "id", value: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", want: 422},
		{name: "traversal", auth: true, key: "id", value: "../bad", want: 422},
		{name: "array-body", auth: true, key: "request_body", value: []any{}, want: 422},
		{name: "negative-duration", auth: true, key: "duration_ms", value: -1, want: 422},
		{name: "extra-field", auth: true, key: "secret", value: "must-not-log", want: 422},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := map[string]any{}
			for k, v := range base {
				input[k] = v
			}
			if tc.key != "" {
				input[tc.key] = tc.value
			}
			raw, _ := json.Marshal(input)
			r := httptest.NewRequest(http.MethodPost, "/api/internal/runner/llm-attempt", bytes.NewReader(raw))
			if tc.auth {
				r.Header.Set("Authorization", serviceauth.Bearer(key))
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", w.Code, tc.want, w.Body.String())
			}
		})
	}
}
