package tools

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSandboxDispatcherAndLocalToolsDoNotPrepareExecution(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("unexpected sandbox request: %s", r.URL.Path)
		w.WriteHeader(503)
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	dispatcher, err := New(context.Background(), serverapi.RunSpec{SessionID: "s1", UserID: "alice", RuntimeType: "sandbox", SandboxServiceSpec: &serverapi.SandboxServiceSpec{UserID: "alice"}}, serverapi.Credential{}, nil, api, nil, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dispatcher.(interface{ Close() error }).Close()
	result := dispatcher.Call(context.Background(), "root", "RenderHtml", "render", map[string]any{"html": "<p>hello</p>"})
	if result.IsError {
		t.Fatalf("local tool failed: %+v", result)
	}
}
