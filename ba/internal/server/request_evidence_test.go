package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestRequestEvidenceRetainsBranchesAndRejectsIncompleteHistory(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	for _, p := range []string{root, filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	loader := NewFileHistoryLoader(workspace)
	handler, _ := NewHistoryHandler(loader, nil)
	path := filepath.Join(root, "session.jsonl")
	for _, tc := range []struct {
		name, body, status, run string
		bad                     bool
	}{
		{name: "unrelated legacy user", body: `{"kind":"message","message":{"role":"user"}}`, status: "not_found"},
		{name: "abandoned branch consumed", body: `{"kind":"message","id":"u1","client_request_id":"original","input_run_id":"run1","message":{"role":"user"}}
{"kind":"rewind_marker","target_id":"other"}`, status: "consumed", run: "run1"},
		{name: "matching without execution", body: `{"kind":"message","id":"u1","client_request_id":"original","message":{"role":"user"}}`, status: "unknown"},
		{name: "conflicting execution", body: `{"kind":"message","id":"u1","client_request_id":"original","input_run_id":"run1","message":{"role":"user"}}
{"kind":"message","id":"u2","client_request_id":"original","input_run_id":"run2","message":{"role":"user"}}`, status: "unknown"},
		{name: "zero sequence", body: `{"kind":"run_start","log_seq":0}`, bad: true},
		{name: "negative sequence", body: `{"kind":"run_start","log_seq":-1}`, bad: true},
		{name: "string sequence", body: `{"kind":"run_start","log_seq":"x"}`, bad: true},
		{name: "null sequence", body: `{"kind":"run_start","log_seq":null}`, bad: true},
		{name: "fractional sequence", body: `{"kind":"run_start","log_seq":1.5}`, bad: true},
		{name: "overflow sequence", body: `{"kind":"run_start","log_seq":18446744073709551616}`, bad: true},
		{name: "consumed with corrupt sequence", body: `{"kind":"message","log_seq":0,"id":"u1","client_request_id":"original","input_run_id":"run1","message":{"role":"user"}}`, bad: true},
		{name: "positive sequence", body: `{"kind":"run_start","log_seq":2}`, status: "not_found"},
		{name: "corrupt complete", body: `{broken}`, bad: true},
		{name: "corrupt trailing", body: "{\"kind\":", bad: true},
		{name: "missing", bad: true},
		{name: "blank", body: "\n\n", bad: true},
		{name: "no header", body: `{"kind":"message","message":{"role":"user"}}`, bad: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_ = os.Remove(path)
			if tc.body != "" {
				body := `{"kind":"session_header","id":"s1"}` + "\n" + tc.body + "\n"
				if tc.name == "corrupt trailing" || tc.name == "blank" {
					body = tc.body
				}
				if tc.name == "no header" {
					body = tc.body + "\n"
				}
				if err := os.WriteFile(path, []byte(body), 0600); err != nil {
					t.Fatal(err)
				}
			}
			req := httptest.NewRequest("GET", "/api/sessions/s1/history?request_id=original", nil)
			req.SetPathValue("session_id", "s1")
			recorder := httptest.NewRecorder()
			handler.RequestEvidence(recorder, req)
			if tc.bad {
				if recorder.Code == 200 {
					t.Fatalf("unsafe success: %s", recorder.Body.String())
				}
				return
			}
			var result sessions.RequestEvidence
			if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if recorder.Code != 200 || result.RequestID != "original" || result.Status != tc.status || result.ExecutionID != tc.run {
				t.Fatalf("%d %s", recorder.Code, recorder.Body.String())
			}
		})
	}
	// Old external tool result files are deliberately absent: only identities are needed.
	body := `{"kind":"session_header","id":"s1"}` + "\n" + strings.Repeat(`{"kind":"message","id":"old","message":{"role":"tool","content":"__FILE__:absent"},"padding":"`+strings.Repeat("x", 8000)+`"}`+"\n", 10000)
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	result, err := loader.RequestEvidence(context.Background(), "s1", "missing-request")
	if err != nil || result.Status != "not_found" {
		t.Fatalf("%+v %v", result, err)
	}
	raw, _ := json.Marshal(result)
	t.Logf("journal_bytes=%d response_bytes=%d elapsed=%s", len(body), len(raw), time.Since(started))
	request := httptest.NewRequest("GET", "/api/sessions/s1/history?request_id=missing-request", nil)
	request.SetPathValue("session_id", "s1")
	response := httptest.NewRecorder()
	started = time.Now()
	handler.RequestEvidence(response, request)
	t.Logf("handler_status=%d response_bytes=%d elapsed=%s", response.Code, response.Body.Len(), time.Since(started))
	if response.Code != 200 || response.Body.Len() > 200 {
		t.Fatalf("%d %s", response.Code, response.Body.String())
	}
	if len(raw) > 200 {
		t.Fatal("response grew with history")
	}
}

func TestRequestEvidenceQueryRequiresOriginalSessionOwner(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		_ = json.NewEncoder(w).Encode(map[string]string{"user_id": user})
	}))
	defer upstream.Close()
	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,shared BOOLEAN); INSERT INTO sessions VALUES('s1','owner',1)`); err != nil {
		t.Fatal(err)
	}
	handler, _ := NewHistoryHandler(evidenceAuthLoader{}, nil)
	handler.WithReadableSessionAuth(client, db)
	for _, user := range []string{"owner", "viewer"} {
		req := httptest.NewRequest("GET", "/api/sessions/s1/history?request_id=original", nil)
		req.SetPathValue("session_id", "s1")
		req.Header.Set("Authorization", "Bearer "+user)
		response := httptest.NewRecorder()
		handler.HistoryHandler().ServeHTTP(response, req)
		want := 200
		if user == "viewer" {
			want = 403
		}
		if response.Code != want {
			t.Fatalf("%s: %d %s", user, response.Code, response.Body.String())
		}
		if user == "viewer" && strings.Contains(response.Body.String(), "private-run") {
			t.Fatal("shared viewer received execution identity")
		}
	}
}

type evidenceAuthLoader struct{ staticHistoryLoader }

func (evidenceAuthLoader) RequestEvidence(_ context.Context, sid, rid string) (sessions.RequestEvidence, error) {
	return sessions.RequestEvidence{RequestID: rid, Status: "consumed", ExecutionID: "private-run"}, nil
}
