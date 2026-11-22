package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestSubagentToolScopeAndUnstartedSettlement(t *testing.T) {
	ctx := context.Background()
	db := sessionHandlerDB(t)
	createChatQueueTables(t, db)
	if _, err := db.Exec(`INSERT INTO sessions
		(id,intent,status,created_at,updated_at,user_id,parent_session_id,subagent_name,subagent_create_request_id,subagent_readonly,disable_tools_json)
		VALUES('child','child','created','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','u1','owned','/root/child','create',TRUE,'[]')`); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, subdir := range []string{".blade/history", "workspace"} {
		if err := os.MkdirAll(filepath.Join(workspace, "child", subdir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/prepare-subagent" {
			t.Errorf("unexpected domain route: %s", r.URL.Path)
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"session_id": "child", "name": "/root/child", "created": false})
	}))
	defer python.Close()
	query, err := serverapi.New(python.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	business := queueBusiness{
		store: chatqueue.Store{DB: db}, workspace: workspace,
		control: func(context.Context, string) (runnerControlState, error) { return runnerControlState{}, nil },
		notify:  func(context.Context, string) error { return nil },
	}
	mux := http.NewServeMux()
	registerSubagentTools(mux, reader, &chatRuntime{business: business}, query, nil)
	call := func(parent, user, tool, args string, wantStatus int) map[string]any {
		t.Helper()
		body := `{"session_id":"` + parent + `","user_id":"` + user + `","arguments":` + args + `}`
		req := httptest.NewRequest(http.MethodPost, "/api/internal/runner/subagents/"+tool, strings.NewReader(body))
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != wantStatus {
			t.Fatalf("%s returned %d want %d: %s", tool, res.Code, wantStatus, res.Body.String())
		}
		var response map[string]any
		_ = json.Unmarshal(res.Body.Bytes(), &response)
		return response
	}
	spawn := call("owned", "u1", "spawn_agent", `{"name":"child","task":"first task","request_id":"create"}`, http.StatusOK)
	if spawn["state"] != "accepted" || spawn["execution_request_id"] != "spawn-init:child" {
		t.Fatalf("misleading spawn receipt: %+v", spawn)
	}
	send := `{"name":"/root/child","message":"second task","request_id":"follow-up"}`
	call("owned", "u2", "send_message", send, http.StatusForbidden)
	call("shared", "u2", "send_message", send, http.StatusNotFound)
	call("child", "u1", "spawn_agent", `{}`, http.StatusForbidden)
	for range 2 {
		sent := call("owned", "u1", "send_message", send, http.StatusOK)
		if sent["state"] != "accepted" || sent["queued_request_id"] != "follow-up" || sent["session_id"] != "child" {
			t.Fatalf("follow-up receipt changed: %+v", sent)
		}
	}
	call("owned", "u1", "send_message", strings.Replace(send, "second task", "changed", 1), http.StatusConflict)
	wait := `{"agents":["/root/child"],"timeout_seconds":0}`
	call("child", "u1", "wait", wait, http.StatusForbidden)
	call("owned", "u1", "wait", `{"timeout_seconds":0}`, http.StatusBadRequest)
	for _, name := range []string{`"child"`, `"root/child"`, `"/root/"`, `"/root/child/nested"`, `"/root/child\u007f"`} {
		call("owned", "u1", "wait", `{"agents":[`+name+`],"timeout_seconds":0}`, http.StatusBadRequest)
	}
	call("owned", "u1", "interrupt_agent", `{"session_id":"child"}`, http.StatusNotFound)
	if call("owned", "u1", "wait", wait, http.StatusOK)["timed_out"] != true {
		t.Fatal("wait should time out while the request is pending")
	}
	if _, err := business.store.Claim(ctx, "child"); err != nil {
		t.Fatal(err)
	}
	if call("owned", "u1", "interrupt_agent", `{"name":"/root/child"}`, http.StatusOK)["acknowledged"] != true {
		t.Fatal("interrupt not acknowledged")
	}
	ended := call("owned", "u1", "wait", wait, http.StatusOK)
	item := ended["items"].([]any)[0].(map[string]any)
	if item["state"] != "ended" || item["end_reason"] != "cancelled" || item["execution_id"] != nil {
		t.Fatalf("pre-admission cancellation must settle by request identity: %+v", ended)
	}
	parent, err := business.store.Snapshot(ctx, "owned")
	if err != nil || len(parent.Items) != 2 {
		t.Fatalf("expected both requests to settle without execution: %+v %v", parent, err)
	}
}

func TestSubagentExternalWritesAndVisibility(t *testing.T) {
	ctx := context.Background()
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET parent_session_id='private',subagent_name='/root/read-only',subagent_readonly=TRUE WHERE id='shared'`); err != nil {
		t.Fatal(err)
	}
	reader := sessions.NewReader(db, sessions.SQLite)
	row, err := reader.Get(ctx, "shared")
	if err != nil || !row.SubagentReadonly || *row.SubagentName != "/root/read-only" {
		t.Fatalf("child metadata missing: %+v %v", row, err)
	}
	if allowed, err := reader.Readable(ctx, "shared", "u1"); err != nil || allowed {
		t.Fatalf("shared flag exposed a read-only child: %v %v", allowed, err)
	}
	list, err := reader.List(ctx, sessions.ListOptions{})
	if err != nil || len(list) != 2 {
		t.Fatalf("child leaked into ordinary list: %+v %v", list, err)
	}

	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	guard := subagentWriteGuard(reader, next)
	for _, route := range []struct{ method, path string }{
		{"POST", "/api/sessions/shared/stop"}, {"POST", "/api/sessions/shared/compact"},
		{"POST", "/api/sessions/shared/rewind"}, {"POST", "/api/sessions/shared/checkout"},
		{"POST", "/api/sessions/shared/answer"}, {"DELETE", "/api/sessions/shared"},
		{"POST", "/api/sessions/shared/share"},
	} {
		res := httptest.NewRecorder()
		guard.ServeHTTP(res, httptest.NewRequest(route.method, route.path, nil))
		if res.Code != http.StatusForbidden {
			t.Errorf("%+v write guard status: %d", route, res.Code)
		}
	}
	res := httptest.NewRecorder()
	guard.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/api/sessions/shared/turns", nil))
	if res.Code != http.StatusNoContent {
		t.Fatalf("owner timeline read not forwarded: %d", res.Code)
	}

	q := queueBusiness{access: runnerStreamAccess(reader), readonly: reader.SubagentReadonly}
	runtime := &chatRuntime{business: q}
	handlers := q.handlers()
	for name, handler := range runtime.handlers() {
		handlers[name] = handler
	}
	for name, handler := range handlers {
		if name == "chat:queue:list" || name == "chat:model" {
			continue
		}
		ack, err := handler(ctx, socketiogateway.Identity{UserID: "u2"}, []any{map[string]any{
			"session_id": "shared", "client_request_id": "request", "item_id": "item", "expected_version": 1,
			"message": "write", "expected_revision": 0, "ordered_ids": []string{},
		}})
		if err != nil || ack.(map[string]any)["message"] != "Access denied" {
			t.Errorf("%s accepted a write from the owner: %+v %v", name, ack, err)
		}
	}
}

func TestSubagentRosterDistinguishesUnsubmittedFromReadFailure(t *testing.T) {
	ctx := context.Background()
	db := sessionHandlerDB(t)
	createChatQueueTables(t, db)
	business := queueBusiness{store: chatqueue.Store{DB: db}}
	name := "/root/child"
	children := []sessions.Session{{ID: "child", SubagentName: &name}}
	atom, err := business.subagentRoster(ctx, children)
	if err != nil || atom.Value == nil || !strings.Contains(atom.Value.Content.(string), "未提交任务") {
		t.Fatalf("confirmed empty queue: %+v %v", atom, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := business.subagentRoster(canceled, children); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation hidden: %v", err)
	}
	expired, cancel := context.WithDeadline(ctx, time.Now().Add(-time.Second))
	defer cancel()
	if _, err := business.subagentRoster(expired, children); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout hidden: %v", err)
	}
	if _, err := db.Exec("DROP TABLE queued_chat_messages"); err != nil {
		t.Fatal(err)
	}
	if _, err := business.subagentRoster(ctx, children); err == nil || errors.Is(err, errSubagentUnsubmitted) {
		t.Fatalf("read failure hidden: %v", err)
	}
}
