package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestRunnerLogCommandsKeepHistoryIdentityAndOwnerScope(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		data := `{"kind":"tool_bridge","id":"old-command","log_seq":1,"loop_name":"root","data":{"tool_call_id":"","bridge":{"action":"installSkill","payload":{"name":"partner/old","file_count":1}}}}
{"kind":"tool_bridge","id":"new-command","parent_id":"old-command","log_seq":2,"loop_name":"root","data":{"tool_call_id":"","bridge":{"action":"installSkill","payload":{"name":"partner/new","file_count":2}}}}
`
		if legacy {
			data = strings.ReplaceAll(strings.ReplaceAll(data, `"log_seq":1,`, ""), `"log_seq":2,`, "")
		}
		workspace, _ := replayFile(t, data)
		mux := http.NewServeMux()
		RegisterRunnerLogHandlers(mux, workspace)
		read := func(id string, owner bool, mode string, after uint64) []map[string]any {
			t.Helper()
			body, _ := json.Marshal(map[string]any{"session_id": "s1", "subscription_id": id,
				"include_context": owner, "mode": mode, "after_log_seq": after})
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/log-read", bytes.NewReader(body)))
			if response.Code != 200 {
				t.Fatal(response.Body.String())
			}
			var result struct {
				Records []map[string]any `json:"records"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			return result.Records
		}
		initial := read("owner-initial-0001", true, "full", 0)
		if len(initial) != 2 {
			t.Fatalf("legacy=%v records=%v", legacy, initial)
		}
		for i, id := range []string{"old-command", "new-command"} {
			events := initial[i]["events"].([]any)
			if len(events) != 1 {
				t.Fatalf("legacy=%v command events=%v", legacy, events)
			}
			event := events[0].(map[string]any)
			if event["type"] != "loop:tool_bridge" || event["payload"].(map[string]any)["delivery_id"] != id {
				t.Fatalf("command identity changed: %v", event)
			}
		}
		if got := read("owner-reconnect-01", true, "full", 1); !reflect.DeepEqual(got, initial[1:]) {
			t.Fatalf("reconnect did not preserve the suffix: %v", got)
		}
		if got := read("owner-initial-0001", true, "full", 2); len(got) != 0 {
			t.Fatalf("cursor repeated commands: %v", got)
		}
		for _, scope := range []struct {
			id    string
			owner bool
			mode  string
		}{
			{"viewer-subscribe", false, "full"}, {"owner-status-0001", true, "status"},
		} {
			for _, record := range read(scope.id, scope.owner, scope.mode, 0) {
				if len(record["events"].([]any)) != 0 {
					t.Fatalf("command escaped owner full scope: %v", record)
				}
			}
		}
	}
}

func TestRunnerLogHandlersScopeLifecycleAndTemporaryWire(t *testing.T) {
	workspace, _ := replayFile(t, `{"kind":"run_start","log_seq":1,"run_id":"r1","run_spec":{}}
{"kind":"step_start","log_seq":2,"run_id":"r1","turn_id":"turn1","step_index":0}
`)
	mux := http.NewServeMux()
	RegisterRunnerLogHandlers(mux, workspace)
	call := func(operation, subscription, session string, context bool, extra map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		body := map[string]any{"subscription_id": subscription, "session_id": session, "include_context": context}
		for key, value := range extra {
			body[key] = value
		}
		encoded, _ := json.Marshal(body)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/"+operation, bytes.NewReader(encoded)))
		return response
	}
	id := "0000000000000001"
	response := call("log-read", id, "s1", true, nil)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	if got := call("log-read", id, "s1", false, nil); got.Code != http.StatusConflict {
		t.Fatalf("scope changed: %s", got.Body.String())
	}
	if got := call("log-read", id, "s2", true, nil); got.Code != http.StatusConflict {
		t.Fatalf("session changed: %s", got.Body.String())
	}
	event := map[string]any{"session_id": "s1", "step_log_seq": 2, "delta_seq": 1, "kind": "llm_delta", "start_step": true, "payload": map[string]any{"content": "hello"}}
	projected := call("log-project", id, "s1", true, map[string]any{"event": event})
	if projected.Code != 200 {
		t.Fatal(projected.Body.String())
	}
	var result struct {
		Events []map[string]any `json:"events"`
	}
	if err := json.Unmarshal(projected.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Events) != 2 || result.Events[0]["type"] != "loop:turn" || result.Events[1]["type"] != "llm:content:delta" {
		t.Fatalf("events=%v", result.Events)
	}
	// Failed delivery retries do not lose loop:turn to server-side mutable state.
	retry := call("log-project", id, "s1", true, map[string]any{"event": event})
	if retry.Body.String() != projected.Body.String() {
		t.Fatal("project retry changed")
	}
	event["session_id"] = "s2"
	if got := call("log-project", id, "s1", true, map[string]any{"event": event}); got.Code != 400 {
		t.Fatal("cross-session event accepted")
	}
	if got := call("log-close", id, "s1", true, nil); got.Code != 200 {
		t.Fatal(got.Body.String())
	}
	// Reuse only after explicit close: a fresh viewer has a new reader scope.
	if got := call("log-read", id, "s1", false, map[string]any{"after_log_seq": 1}); got.Code != 200 {
		t.Fatal(got.Body.String())
	} else {
		var suffix struct {
			Records []map[string]any `json:"records"`
		}
		if err := json.Unmarshal(got.Body.Bytes(), &suffix); err != nil {
			t.Fatal(err)
		}
		if len(suffix.Records) != 1 || suffix.Records[0]["log_seq"] != float64(2) {
			t.Fatalf("rebuilt suffix=%v", suffix.Records)
		}
	}
	if got := call("log-read", "0000000000000002", "../escape", false, nil); got.Code != 400 {
		t.Fatal("traversal accepted")
	}
}

func TestRunnerLogHandlersDoNotLeakContextBetweenSubscriptions(t *testing.T) {
	workspace, _ := replayFile(t, `{"kind":"context","id":"context-1","log_seq":1,"loop_name":"root","message":{"role":"user","content":"owner-only secret"},"source":{"kind":"role","key":"private-role"},"data":{"contribution_name":"role","order":10,"action":"published","revision":"sha256:secret","display":{"title":"Role"}}}
`)
	mux := http.NewServeMux()
	RegisterRunnerLogHandlers(mux, workspace)
	for _, owner := range []bool{true, false, true, false} {
		id := "000000000000owner"
		if !owner {
			id = "0000000000viewer"
		}
		body, _ := json.Marshal(map[string]any{"session_id": "s1", "subscription_id": id, "include_context": owner})
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/log-read", bytes.NewReader(body)))
		if response.Code != 200 {
			t.Fatal(response.Body.String())
		}
		if bytes.Contains(response.Body.Bytes(), []byte("owner-only secret")) != owner {
			t.Fatalf("owner=%v body=%s", owner, response.Body.String())
		}
	}
}
