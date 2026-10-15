package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"google.golang.org/grpc"
)

type platformTestLifecycleServer struct {
	bsspb.UnimplementedLifecycleServiceServer
}

func TestRunnerPlatformRouterReachesPythonWithoutPublicDevFallback(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/owned/background-tasks" || r.Header.Get("Authorization") != "Bearer run-token" {
			t.Errorf("unexpected retained request: %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`[{"id":"bg-audit","status":"succeeded"}]`))
	}))
	defer python.Close()
	table := cloneRoutes(routes)
	public := httptest.NewRecorder()
	routerWithSessionAdmission(table, nil, false).ServeHTTP(public, httptest.NewRequest("GET", "/api/sessions/owned/background-tasks", nil))
	if public.Code != 404 {
		t.Fatalf("public listener unexpectedly enabled Python fallback: %d", public.Code)
	}
	private, err := newRunnerPlatformRouter(table, python.URL, false)
	if err != nil {
		t.Fatal(err)
	}
	identity := func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "u1", nil, nil }
	bridge := platformAPIHandler(private, identity, func(*http.Request, string, string) bool { return true })
	input := platformtools.NewRequest("GET", "/api/sessions/owned/background-tasks", nil, nil)
	input.SessionID, input.UserID, input.Token = "owned", "u1", "run-token"
	raw, _ := json.Marshal(input)
	response := httptest.NewRecorder()
	bridge.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/platform-api", strings.NewReader(string(raw))))
	var out platformtools.APIResponse
	if json.Unmarshal(response.Body.Bytes(), &out) != nil || out.Status != 200 || !strings.Contains(string(out.Body), "bg-audit") {
		t.Fatalf("retained API was not reached: %s", response.Body.String())
	}
}

func (platformTestLifecycleServer) EnsureRunning(context.Context, *bsspb.EnsureRunningRequest) (*bsspb.EnsureRunningResponse, error) {
	return &bsspb.EnsureRunningResponse{ContainerId: "bss-test-sandbox"}, nil
}

func TestPlatformRunnerUsesBSSForHistoryTools(t *testing.T) {
	database := sessionHandlerDB(t)
	identity := func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		if r.Header.Get("Authorization") != "Bearer run-token" {
			return "", nil, fmt.Errorf("bad token")
		}
		return "u1", nil, nil
	}
	owner := func(_ *http.Request, sid, uid string) bool {
		var actual string
		return database.QueryRow("SELECT user_id FROM sessions WHERE id=?", sid).Scan(&actual) == nil && actual == uid
	}
	handler := NewSessionHandler(database, sessionHandlerAuth(t, "u1"))
	gateway := httptest.NewServer(runnerServiceAuth(make([]byte, 32), platformAPIHandler(handler, identity, owner)))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	// Runner startup resolves the sandbox through BSS. This history-only test
	// does not execute commands or require Docker access.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	grpcServer := grpc.NewServer()
	bsspb.RegisterLifecycleServiceServer(grpcServer, platformTestLifecycleServer{})
	go func() { _ = grpcServer.Serve(listener) }()
	t.Cleanup(func() {
		grpcServer.Stop()
		_ = listener.Close()
	})
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "test-bss-token")
	spec := serverapi.RunSpec{SessionID: "owned", UserID: "u1", Mode: "executing", RuntimeType: "sandbox", CWD: "/root/work", WorkspaceRoot: "/root/work", SandboxServiceSpec: &serverapi.SandboxServiceSpec{UserID: "u1"}}
	tool, err := tools.New(context.Background(), spec, serverapi.Credential{}, map[string]string{"BLADE_API_TOKEN": "run-token"}, api, make([]byte, 32), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer tool.Close()
	for _, scope := range []string{"root", "agent:one"} {
		result := tool.Call(context.Background(), scope, "lazy:run", "list", map[string]any{"tool": "platform:history/list", "arguments": map[string]any{}})
		if result.IsError || !strings.Contains(result.Output, "owned title") || strings.Contains(result.Output, "private title") {
			t.Fatalf("%s result=%+v", scope, result)
		}
	}
	// Credential identity and current-session owner checks both fail closed.
	for _, lookup := range []serverapi.Lookup{{SessionID: "private", UserID: "u1"}, {SessionID: "owned", UserID: "u2"}} {
		_, err := api.PlatformAPI(context.Background(), lookup, "run-token", platformtools.NewRequest("GET", "/api/sessions", nil, nil))
		if err == nil {
			t.Fatal("owner mismatch admitted")
		}
	}
	if _, err := api.PlatformAPI(context.Background(), serverapi.Lookup{SessionID: "owned", UserID: "u1"}, "another-token", platformtools.NewRequest("GET", "/api/sessions", nil, nil)); err == nil {
		t.Fatal("credential mismatch admitted")
	}
	if _, err := api.PlatformAPI(context.Background(), serverapi.Lookup{SessionID: "owned", UserID: "u1"}, "run-token", platformtools.NewRequest("POST", "/api/sessions/owned/rewind", nil, nil)); err == nil {
		t.Fatal("arbitrary endpoint admitted")
	}
	// Internal endpoint is unreachable without service authentication.
	response, err := http.Post(gateway.URL+"/api/internal/runner/platform-api", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode == 200 {
		t.Fatal("unsigned call admitted")
	}
}

func TestPlatformBridgePreservesBusinessErrorsAndBoundsOutput(t *testing.T) {
	id := func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", nil, nil
	}
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   int
	}{{"denied", 403, `{"detail":"Access denied"}`, 403}, {"too-large", 200, strings.Repeat("x", (2<<20)+1), 502}, {"non-json", 200, "<html>wrong route</html>", 502}} {
		t.Run(tc.name, func(t *testing.T) {
			handler := platformAPIHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer secret" {
					t.Error("credential missing")
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}), id, func(*http.Request, string, string) bool { return true })
			input := platformtools.NewRequest("GET", "/api/memories", nil, nil)
			input.SessionID, input.UserID, input.Token = "s1", "alice", "secret"
			raw, _ := json.Marshal(input)
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest("POST", "/api/internal/runner/platform-api", strings.NewReader(string(raw))))
			if tc.name == "too-large" {
				if w.Code != 502 {
					t.Fatal(w.Code)
				}
				return
			}
			var output platformtools.APIResponse
			if json.Unmarshal(w.Body.Bytes(), &output) != nil || output.Status != tc.want {
				t.Fatalf("response=%s", w.Body.String())
			}
		})
	}
}
