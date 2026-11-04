package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/payloads"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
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

func TestRunnerAttemptAcceptedAndPersisted(t *testing.T) {
	runtime, _ := chatRuntimeFixture(t)
	for _, query := range []string{
		`CREATE TABLE llm_payloads(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,loop_name TEXT NOT NULL,chat_run_id TEXT,seq INTEGER NOT NULL,model TEXT NOT NULL,request_body_json TEXT,message_count INTEGER,tools_count INTEGER,response_summary_json TEXT,started_at TEXT NOT NULL,finished_at TEXT,duration_ms INTEGER,error TEXT,source TEXT,prompt_tokens INTEGER,completion_tokens INTEGER,cached_tokens INTEGER,request_url TEXT,decision_trace_json TEXT,UNIQUE(session_id,loop_name))`,
		`CREATE TABLE llm_call_metrics(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,loop_name TEXT NOT NULL,chat_run_id TEXT,model TEXT NOT NULL,source TEXT NOT NULL,node_id TEXT,finished_at TEXT NOT NULL,duration_ms INTEGER,stream_duration_ms INTEGER,error TEXT,prompt_tokens INTEGER,completion_tokens INTEGER,cached_tokens INTEGER)`,
		`CREATE TABLE payload_annotations(id TEXT PRIMARY KEY,payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,session_id TEXT NOT NULL,comment TEXT)`} {
		if _, err := runtime.business.store.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	store := payloads.New(runtime.business.store.DB, false, workspace, "fixture")
	defer store.Close(context.Background())
	mux := http.NewServeMux()
	RegisterPayloadHandlers(mux, store)
	key := make([]byte, 32)
	endpoint := httptest.NewServer(runnerServiceAuth(key, mux))
	defer endpoint.Close()
	client, err := serverapi.NewGateway(endpoint.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	attempt := llm.Attempt{
		CallIdentity: llm.CallIdentity{SessionID: "s1", UserID: "u", RunID: "run", RequestID: "input-request", LoopName: "root", Source: "sdk", CallRole: "main"},
		ID:           "00000000000000000000000000000001", Model: "model",
		RequestBody: json.RawMessage(`{"messages":[{"role":"user","content":"hello"}]}`),
		StartedAt:   "2026-11-04T00:00:00Z", FinishedAt: "2026-11-04T00:00:01Z", DurationMS: 1000,
		DecisionTrace: map[string]any{"provider_attempt": 1},
	}
	if err := client.RecordLLMAttempt(context.Background(), attempt); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Control(context.Background(), "s1", "flush", ""); err != nil {
		t.Fatal(err)
	}
	var traceJSON string
	if err := store.DB.QueryRow("SELECT decision_trace_json FROM llm_payloads WHERE id=?", attempt.ID).Scan(&traceJSON); err != nil {
		t.Fatal(err)
	}
	var trace map[string]any
	if err := json.Unmarshal([]byte(traceJSON), &trace); err != nil {
		t.Fatal(err)
	}
	if trace["client_request_id"] != "input-request" || trace["provider_attempt"] != float64(1) {
		t.Fatalf("trace=%v", trace)
	}
	body, err := os.ReadFile(filepath.Join(workspace, ".payloads", "s1", attempt.ID+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(body, attempt.RequestBody) {
		t.Fatalf("body=%s", body)
	}
	var count int
	if err := store.DB.QueryRow("SELECT count(*) FROM llm_call_metrics WHERE id=?", attempt.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("metrics count=%d error=%v", count, err)
	}
}
