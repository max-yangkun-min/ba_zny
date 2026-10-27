package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func backgroundTestHandler(t *testing.T) (*sessionBackground, *fakeSessionOwnerReader) {
	t.Helper()
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{"session-1": {ID: "session-1", UserID: sessionUserID("alice")}}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, t.TempDir(), sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return &sessionBackground{versions: resolver}, reader
}

func TestBackgroundOwnershipAndDeletedTeardown(t *testing.T) {
	h, reader := backgroundTestHandler(t)
	for _, test := range []struct {
		user, sid string
		teardown  bool
		code      int
	}{
		{"alice", "session-1", false, 0}, {"bob", "session-1", false, 403}, {"alice", "missing", false, 404}, {"alice", "missing", true, 0}, {"", "missing", true, 404}, {"alice", "../escape", true, 404},
	} {
		service, code, err := h.service(context.Background(), backgroundRequest{SessionID: test.sid, UserID: test.user}, test.teardown)
		if code != test.code || (err != nil) != (test.code != 0) {
			t.Fatalf("%+v: code %d err %v", test, code, err)
		}
		if err == nil && !strings.HasPrefix(service.Root, h.versions.workspace+string(os.PathSeparator)) {
			t.Fatal("root escaped workspace", service.Root)
		}
	}
	delete(reader.sessions, "session-1")
	for _, op := range []string{"list", "detail", "stop", "stop-all"} {
		req := httptest.NewRequest("POST", "/", strings.NewReader(`{"session_id":"session-1","user_id":"alice","reason":"user_stop"}`))
		req.SetPathValue("operation", op)
		out := httptest.NewRecorder()
		h.internal(out, req)
		if out.Code != 404 {
			t.Fatalf("deleted %s status=%d", op, out.Code)
		}
	}
	req := httptest.NewRequest("POST", "/", strings.NewReader(`{"session_id":"session-1","user_id":"alice","reason":"session_teardown"}`))
	req.SetPathValue("operation", "stop-all")
	out := httptest.NewRecorder()
	h.internal(out, req)
	if out.Code != 200 || strings.TrimSpace(out.Body.String()) != `{"results":[]}` {
		t.Fatalf("teardown %d %s", out.Code, out.Body.String())
	}
}

func TestBackgroundInternalContractAndPublicValidation(t *testing.T) {
	h, _ := backgroundTestHandler(t)
	service, _, err := h.service(context.Background(), backgroundRequest{SessionID: "session-1", UserID: "alice"}, false)
	if err != nil {
		t.Fatal(err)
	}
	task := filepath.Join(service.Root, "bg-1")
	if err = os.MkdirAll(task, 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"meta.json": `{"id":"bg-1","command":"echo hi","run_nonce":"n","created_at":1}`, "result.json": `{"exit_code":0,"run_nonce":"n"}`, "combined.log": "hello\nworld\n"} {
		if err = os.WriteFile(filepath.Join(task, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, op := range []string{"list", "detail", "stop"} {
		req := httptest.NewRequest("POST", "/", strings.NewReader(`{"session_id":"session-1","user_id":"alice","task_id":"bg-1","tail":0,"reason":"user_stop"}`))
		req.SetPathValue("operation", op)
		out := httptest.NewRecorder()
		h.internal(out, req)
		if out.Code != 200 {
			t.Fatalf("%s %d %s", op, out.Code, out.Body.String())
		}
		var result map[string]any
		if err = json.Unmarshal(out.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if op == "detail" {
			task := result["task"].(map[string]any)
			if task["output"] != "" || strings.Contains(task["log_path"].(string), h.versions.workspace) {
				t.Fatal(task)
			}
		}
	}
	for _, method := range []string{"GET", "POST"} {
		req := httptest.NewRequest(method, "/api/sessions/session-1/background-tasks?tail=no", nil)
		out := httptest.NewRecorder()
		h.ServeHTTP(out, req)
		if out.Code == 422 {
			t.Fatalf("unused tail rejected on %s", method)
		}
	}

	for _, query := range []string{"?debug=perhaps", "?tail=no"} {
		req := httptest.NewRequest("GET", "/api/sessions/session-1/background-tasks/bg-1"+query, nil)
		req.SetPathValue("task_id", "bg-1")
		out := httptest.NewRecorder()
		h.ServeHTTP(out, req)
		if out.Code != 422 {
			t.Fatalf("%s: %d", query, out.Code)
		}
	}
}
