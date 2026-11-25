package sessionmcp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestDiscoverAndCallThroughGoConnector(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(_ context.Context, req *mcp.CallToolRequest, args struct {
		Text string `json:"text"`
	}) (*mcp.CallToolResult, any, error) {
		if req.Params.Meta[Namespace+"user"] != "alice" {
			t.Errorf("tool call metadata was lost: %+v", req.Params.Meta)
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: args.Text}}}, nil, nil
	})
	mcpHandler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer session-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mcpHandler.ServeHTTP(w, r)
	}))
	defer remote.Close()
	oldAllowlist := allowlistPath
	allowlistPath = filepath.Join(t.TempDir(), "allowlist.json")
	t.Cleanup(func() { allowlistPath = oldAllowlist })
	config, _ := json.Marshal(map[string]any{"targets": []any{map[string]any{"url": remote.URL, "addresses": []string{"127.0.0.1"}}}})
	if err := os.WriteFile(allowlistPath, config, 0o600); err != nil {
		t.Fatal(err)
	}
	handler := Handler()
	request := func(path string, input map[string]any) response {
		t.Helper()
		body, _ := json.Marshal(input)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s returned %d: %s", path, recorder.Code, recorder.Body.String())
		}
		var result response
		if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	source := map[string]any{"url": remote.URL, "bearer_token": "session-token"}
	discovered := request("/api/internal/session-mcp/discover", map[string]any{"source": source})
	if len(discovered.Tools) != 1 || discovered.Tools[0].Name != "echo" {
		t.Fatalf("unexpected tools: %+v", discovered.Tools)
	}
	authority := &httpTestAuthority{admitted: Admission{ID: "remote", Transport: "streamable-http", URL: remote.URL, BearerToken: "session-token"}}
	dispatcher := NewDispatcher(authority, HTTPConnector)
	defer dispatcher.Close()
	called, err := dispatcher.AdmitAndDispatch(context.Background(), Identity{"alice", "session"}, "remote", "echo", map[string]any{"text": "hello"}, AgentPurpose)
	if err != nil || called == nil || len(called.Content) != 1 {
		t.Fatalf("unexpected call: %v %+v", err, called)
	}
	server.RemoveTools("echo")
	empty := request("/api/internal/session-mcp/discover", map[string]any{"source": source})
	if empty.Tools == nil || len(empty.Tools) != 0 {
		t.Fatalf("expected an explicit empty catalog, got %+v", empty.Tools)
	}
}

func TestSlowSessionDeleteDoesNotDelayCompletedDiscovery(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{}, nil, nil
	})
	mcpHandler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	var deleteStarted atomic.Bool
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			deleteStarted.Store(true)
			<-r.Context().Done()
			return
		}
		mcpHandler.ServeHTTP(w, r)
	}))
	defer remote.Close()
	oldAllowlist := allowlistPath
	allowlistPath = filepath.Join(t.TempDir(), "allowlist.json")
	t.Cleanup(func() { allowlistPath = oldAllowlist })
	config, _ := json.Marshal(map[string]any{"targets": []any{map[string]any{"url": remote.URL, "addresses": []string{"127.0.0.1"}}}})
	if err := os.WriteFile(allowlistPath, config, 0o600); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"source": map[string]any{"url": remote.URL}})
	recorder := httptest.NewRecorder()
	start := time.Now()
	Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/internal/session-mcp/discover", bytes.NewReader(body)))
	if recorder.Code != http.StatusOK || !deleteStarted.Load() {
		t.Fatalf("discovery or session cleanup failed: %d, delete=%t", recorder.Code, deleteStarted.Load())
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("slow DELETE delayed a completed discovery for %s", elapsed)
	}
}

func TestPublicIPExcludesPrivateAndReservedTargets(t *testing.T) {
	for _, raw := range []string{"127.0.0.1", "10.0.0.1", "100.64.1.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "::1", "fc00::1", "2001:db8::1"} {
		if publicIP(netip.MustParseAddr(raw)) {
			t.Errorf("reserved address accepted: %s", raw)
		}
	}
	for _, raw := range []string{"1.1.1.1", "2606:4700:4700::1111"} {
		if !publicIP(netip.MustParseAddr(raw)) {
			t.Errorf("public address rejected: %s", raw)
		}
	}
}

func TestMcpErrorsKeepTheirCategory(t *testing.T) {
	for _, test := range []struct {
		err      error
		code     int64
		timedOut bool
	}{
		{err: &jsonrpc.Error{Code: -32602, Message: "private detail"}, code: -32602},
		{err: context.DeadlineExceeded, timedOut: true},
	} {
		recorder := httptest.NewRecorder()
		writeMcpError(recorder, test.err)
		var result response
		if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if result.TimedOut != test.timedOut || (test.code != 0 && (result.ErrorCode == nil || *result.ErrorCode != test.code)) {
			t.Errorf("error category lost: %+v", result)
		}
	}
}

type httpTestAuthority struct{ admitted Admission }

func (a *httpTestAuthority) List(context.Context, Identity) ([]Entry, error) {
	return []Entry{{ID: a.admitted.ID}}, nil
}
func (a *httpTestAuthority) Admit(context.Context, Identity, string, Purpose) (Admission, error) {
	return a.admitted, nil
}
func (a *httpTestAuthority) Expire(context.Context, Identity, Admission) error { return nil }
