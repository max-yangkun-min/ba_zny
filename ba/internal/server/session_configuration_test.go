package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestConfigurationUpdateOwnsWriterWithoutChangingHistory(t *testing.T) {
	c, writes := finalizationFixture(t)
	initial, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = initial.Append(context.Background(), sessions.Entry{Kind: "session_header", ID: "header"}); err != nil {
		t.Fatal(err)
	}
	initial.Close()
	path := filepath.Join(c.Workspace, "s1", ".blade", "history", "session.jsonl")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		if guard, err := sessions.TryHistoryGuard(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
			if guard != nil {
				guard.Close()
			}
			t.Fatalf("configuration callback has no exclusive writer: %v", err)
		}
		return json.Unmarshal([]byte(`{"result":{"version":"pa-v2","revision":1}}`), out)
	})
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, query)
	request := func() *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/history/configuration",
			bytes.NewBufferString(`{"session_id":"s1","user_id":"alice","configuration":{"version":"pa-v2"}}`)))
		return response
	}
	response := request()
	if response.Code != 200 {
		t.Fatalf("update: %d %s", response.Code, response.Body.String())
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("configuration rewrote history: %v", err)
	}
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if response = request(); response.Code != 409 {
		t.Fatalf("busy writer: %d", response.Code)
	}
	start, _ := sessions.RunStartEntry("run", json.RawMessage(`{"message":"old configuration"}`))
	if _, err = writer.Append(context.Background(), start); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if response = request(); response.Code != 409 {
		t.Fatalf("open business run: %d", response.Code)
	}
}

func TestConfigurationCallbackFailurePreservesStatus(t *testing.T) {
	for _, tc := range []struct {
		name, body, detail string
		status             int
	}{
		{name: "forbidden", status: 403},
		{name: "conflict", status: 409},
		{name: "unrecognized validation detail", status: 422, body: `{"detail":{"code":"other","user_message":"/private/workspace"}}`},
		{name: "missing MCP tools", status: 422,
			body:   `{"detail":{"code":"mcp_configured_tools_missing","source_id":"pa","missing_tools":["report.fetch","send_file"],"missing_count":3,"user_message":"Bearer private-token"}}`,
			detail: "MCP 来源「pa」缺少 3 个已配置工具（report.fetch、send_file），请核对工具名单后重新提交。"},
		{name: "redacted MCP identifiers", status: 422,
			body:   `{"detail":{"code":"mcp_configured_tools_missing","source_id":"[redacted]","missing_tools":[],"missing_count":1}}`,
			detail: "MCP 来源缺少 1 个已配置工具，请核对工具名单后重新提交。"},
		{name: "known code with only free text", status: 422,
			body: `{"detail":{"code":"mcp_configured_tools_missing","user_message":"Bearer private-token"}}`},
		{name: "MCP URL as tool name", status: 422,
			body: `{"detail":{"code":"mcp_configured_tools_missing","source_id":"pa","missing_tools":["https://example.test/mcp?token=private-token"],"missing_count":1}}`},
		{name: "MCP URL as source ID", status: 422,
			body: `{"detail":{"code":"mcp_configured_tools_missing","source_id":"https://example.test/private-token","missing_tools":["report.fetch"],"missing_count":1}}`},
		{name: "upstream discovery failed", status: 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			query := maintenanceQueryFunc(func(context.Context, any, any) error {
				return &serverapi.StatusError{Code: tc.status, Body: tc.body}
			})
			mux := http.NewServeMux()
			RegisterRunnerHistoryHandlers(mux, writes, c, query)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/history/configuration", bytes.NewBufferString(`{"session_id":"s1"}`)))
			if response.Code != tc.status {
				t.Fatalf("status=%d, expected=%d, body=%s", response.Code, tc.status, response.Body.String())
			}
			body := decodeSessionHandlerJSON(t, response)
			if tc.detail == "" {
				if body["detail"] != nil || body["error"] != runnerHistoryErrorMessage(tc.status) {
					t.Fatalf("unexpected fallback response: %v", body)
				}
			} else if body["detail"] != tc.detail {
				t.Fatalf("detail=%q, expected=%q", body["detail"], tc.detail)
			}
		})
	}
}

func TestConfigurationThinkingMatchesAllSessionProjections(t *testing.T) {
	workspace := t.TempDir()
	history := filepath.Join(workspace, "owned", ".blade", "history", "session.jsonl")
	if err := os.MkdirAll(filepath.Dir(history), 0700); err != nil {
		t.Fatal(err)
	}
	before := []byte(`{"kind":"session_header","enable_thinking":true}` + "\n")
	if err := os.WriteFile(history, before, 0600); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspace, ".resource-meta", "owned")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	db := sessionHandlerDB(t)
	handler := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), workspace)
	search := NewSearchHandler(db, nil, workspace)
	for _, test := range []struct {
		name, metadata string
		want           any
	}{
		{"header-default", `{}`, true},
		{"disabled", `{"enable_thinking":false}`, false},
		{"auto", `{"enable_thinking":null}`, nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(root, "session-configuration.json"), []byte(test.metadata), 0600); err != nil {
				t.Fatal(err)
			}
			detail := httptest.NewRecorder()
			handler.ServeHTTP(detail, httptest.NewRequest(http.MethodGet, "/api/sessions/owned", nil))
			if detail.Code != http.StatusOK {
				t.Fatalf("detail=%s", detail.Body.String())
			}
			if got := decodeSessionHandlerJSON(t, detail)["enable_thinking"]; got != test.want {
				t.Fatalf("detail thinking=%v, want %v", got, test.want)
			}
			list := httptest.NewRecorder()
			handler.ServeHTTP(list, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
			if list.Code != http.StatusOK {
				t.Fatalf("list=%s", list.Body.String())
			}
			item := decodeSessionHandlerJSON(t, list)["items"].([]any)[0].(map[string]any)
			// GET /api/sessions stays SQL-only and never reads per-session files from disk.
			if item["enable_thinking"] != nil {
				t.Fatalf("list thinking=%v, want nil", item["enable_thinking"])
			}
			session, err := handler.reader.Get(context.Background(), "owned")
			if err != nil {
				t.Fatal(err)
			}
			projected, err := search.searchConfigurationPayload(context.Background(), session.ID)
			if err != nil {
				t.Fatal(err)
			}
			if projected["enable_thinking"] != test.want {
				t.Fatalf("search thinking=%v, want %v", projected["enable_thinking"], test.want)
			}
			after, err := os.ReadFile(history)
			if err != nil || !bytes.Equal(before, after) {
				t.Fatalf("history changed: %s (%v)", after, err)
			}
		})
	}
}
