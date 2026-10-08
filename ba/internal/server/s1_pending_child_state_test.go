package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestRunnerStateUsesAuthoritativeIdlessChildQuestions(t *testing.T) {
	c, writes := finalizationFixture(t)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	records := []string{
		`{"kind":"run_start","run_id":"waiting","run_spec":{"branch_tip":""}}`,
		`{"kind":"message","id":"before-fork","loop_name":"root","message":{"role":"user","content":"work"}}`,
		`{"kind":"message","id":"fork","parent_id":"before-fork","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-call","function":{"name":"ForkAgent","arguments":"{}"}}]}}`,
		`{"kind":"loop_started","loop_name":"agent:child","loop_spec":{"parent_tool_call_id":"fork-call"}}`,
		`{"kind":"message","id":"question","parent_id":"fork","loop_name":"agent:child","message":{"role":"assistant","tool_calls":[{"id":"ask-child","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}`,
		`{"kind":"child_pause","loop_name":"root","parent_tip":"fork","data":{"child_loop_name":"agent:child","child_pause_tool_call_id":"ask-child","parent_fork_tool_call_id":"fork-call","pause_tool_data":{"tool_call_id":"ask-child","source_loop":{"name":"agent:child"},"parent_fork_tool_call_id":"fork-call"}}}`,
		`{"kind":"run_end","run_id":"waiting","status":"waiting_for_input","pause_tool_data":{"tool_call_id":"ask-child","source_loop":{"name":"agent:child"}}}`,
	}
	for _, raw := range records {
		var entry sessions.Entry
		if err := json.Unmarshal([]byte(raw), &entry); err != nil {
			t.Fatal(err)
		}
		written, err := writer.Append(context.Background(), entry)
		if err != nil {
			t.Fatal(err)
		}
		if entry.Kind == "child_pause" && (written.ID != "" || written.ParentID != "") {
			t.Fatal("control changed DAG")
		}
	}
	writer.Close()
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
	read := func(branch *string) (int, map[string]any) {
		payload := map[string]any{"session_id": "s1", "include_pending": true}
		if branch != nil {
			payload["branch_tip"] = *branch
		}
		raw, _ := json.Marshal(payload)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/state", bytes.NewReader(raw)))
		result := map[string]any{}
		_ = json.Unmarshal(response.Body.Bytes(), &result)
		return response.Code, result
	}
	code, current := read(nil)
	pending, _ := current["pending_child_question"].(map[string]any)
	if code != 200 || pending["tool_call_id"] != "ask-child" {
		t.Fatalf("pending: %d %v", code, current)
	}
	before := "before-fork"
	code, earlier := read(&before)
	if code != 200 || earlier["pending_child_question"] != nil {
		t.Fatalf("foreign branch blocked: %d %v", code, earlier)
	}
	if earlier["admission_log_seq"] != current["admission_log_seq"] || earlier["status"] != current["status"] {
		t.Fatal("selected branch changed physical admission")
	}
	missing := "another-session-node"
	if code, _ := read(&missing); code != 404 {
		t.Fatalf("missing branch accepted: %d", code)
	}
	writer, err = writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(context.Background(), sessions.Entry{Kind: "ask_user_answer", ID: "answer", ParentID: "question", LoopName: "root", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"tool_call_id":"ask-child","answer":"yes"}`)}})
	if err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if code, answered := read(nil); code != 200 || answered["pending_child_question"] != nil {
		t.Fatalf("answered question repeated: %d %v", code, answered)
	}
}
