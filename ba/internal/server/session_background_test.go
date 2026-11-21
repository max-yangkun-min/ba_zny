package server

import (
	"context"
	"encoding/json"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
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

type backgroundBSSFixture struct {
	bsspb.UnimplementedExecServiceServer
	T *testing.T
}

func (f backgroundBSSFixture) RunCommand(ctx context.Context, req *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if req.GetContainerId() != "bound-instance" || len(md.Get("authorization")) != 1 ||
		md.Get("authorization")[0] != "Bearer fixture-token" {
		f.T.Errorf("background command escaped its authenticated sandbox binding: %+v", req)
	}
	if strings.Contains(req.GetCommand(), "/proc/") {
		return nil, status.Error(codes.Unavailable, "isolated fixture disconnect")
	}
	if !strings.Contains(req.GetCommand(), "'bg-test' 'nonce'") {
		f.T.Errorf("remote file read did not bind the nonce: %v", req.GetCommand())
	}
	return &bsspb.RunCommandResponse{
		DaemonAvailable: true,
		Output:          `{"meta.json":"{\"id\":\"bg-test\",\"run_nonce\":\"nonce\"}","pgid":"123"}`,
	}, nil
}

func TestBackgroundRemoteObservationUsesBoundBSSInstance(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	service := grpc.NewServer()
	bsspb.RegisterExecServiceServer(service, backgroundBSSFixture{T: t})
	go func() { _ = service.Serve(listener) }()
	t.Cleanup(service.Stop)
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "")
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	t.Setenv("BLADE_SERVICE_SANDBOX_PANEL_URL", "http://127.0.0.1:1")
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "fixture-token")
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE oauth_accounts(user_id TEXT,provider TEXT,provider_user_id TEXT);
		INSERT INTO oauth_accounts VALUES ('alice','casdoor','alice-subject')`); err != nil {
		t.Fatal(err)
	}
	h, _ := backgroundTestHandler(t)
	h.command = func(user string, task *runner.BackgroundTask) runner.BackgroundCommand {
		return backgroundBSSCommand(db, false, user, task)
	}
	task := runner.BackgroundTask{
		SessionID: "session-1", UserID: "alice", TaskID: "bg-test", RunNonce: "nonce",
		HostRoot: filepath.Join(t.TempDir(), "missing"), ContainerRoot: "/root/background",
		SandboxID: "bound-instance",
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	observed, _, err := h.observe(ctx, task)
	if err != nil || observed.Status != "running" {
		t.Fatalf("unreachable BSS probe incorrectly settled the command: %+v %v", observed, err)
	}
	task.Generation = 2
	if _, _, err := h.observe(ctx, task); err == nil || !strings.Contains(err.Error(), "binding has changed") {
		t.Fatalf("replaced route was allowed to observe the old command: %v", err)
	}
	if err := runner.RegisterBackgroundTask(h.versions.workspace, task); err != nil {
		t.Fatal(err)
	}
	list, err := h.addRemoteTasks(ctx, backgroundRequest{SessionID: task.SessionID, UserID: task.UserID}, nil)
	if err != nil || len(list) != 1 || list[0]["status"] != "running" {
		t.Fatalf("unreachable command disappeared: %+v %v", list, err)
	}
}
