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

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "modernc.org/sqlite"
)

type mentionConfig struct{}

func (mentionConfig) Load(context.Context, string, string, string, string) (sessionmcp.Configuration, error) {
	return sessionmcp.Configuration{Status: "ready"}, nil
}
func (mentionConfig) Expire(context.Context, string, string, string, int64) error { return nil }

func TestPluginMentionsFollowConversationSelection(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE session_runtime(session_id TEXT,runtime_type TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`INSERT INTO users VALUES('alice','company'),('bob','company')`,
		`INSERT INTO sessions VALUES('enabled','alice','["directory"]'),('disabled','alice','[]'),('foreign','bob','["directory"]')`,
		`INSERT INTO session_runtime VALUES('enabled','sandbox'),('disabled','sandbox')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	for name, data := range map[string]string{
		"plugin.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"directory","extensions":{"cn.com.bladeai.agent":{"mentions":{"server":"main","tool":"search"},"context":{"server":"main","tool":"read"}}}}`,
		"mcp.json":    `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"main":{"type":"streamable-http","url":"https://example.com/mcp"}}}`,
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO plugin_installation VALUES('company','alice','directory','v1',?)`, root); err != nil {
		t.Fatal(err)
	}
	store := &sessionmcp.Store{DB: db, Workspace: t.TempDir(), Config: mentionConfig{}}
	calls := 0
	dispatcher := sessionmcp.NewDispatcher(store, func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "directory", Version: "1"}, nil)
		server.AddTool(&mcp.Tool{Name: "search", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			calls++
			return &mcp.CallToolResult{StructuredContent: map[string]any{"items": []map[string]string{{"id": "one", "label": "张晓明"}}}}, nil
		})
		a, b := mcp.NewInMemoryTransports()
		if _, err := server.Connect(ctx, a, nil); err != nil {
			return nil, err
		}
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, b, nil)
	})
	defer dispatcher.Close()
	handler := &pluginDispatchHandler{DB: db, Store: store, Dispatcher: dispatcher, Identity: func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "alice", nil, nil }}
	for _, tc := range []struct {
		name, session, selection string
		items, status            int
	}{
		{"new omitted", "", "", 0, 200},
		{"new disabled", "", `,"plugin_selection":[]`, 0, 200},
		{"new enabled", "", `,"plugin_selection":["directory"]`, 1, 200},
		{"new uninstalled", "", `,"plugin_selection":["foreign-plugin"]`, 0, 200},
		{"session disabled ignores draft", "disabled", `,"plugin_selection":["directory"]`, 0, 200},
		{"session enabled ignores empty draft", "enabled", `,"plugin_selection":[]`, 1, 200},
		{"foreign session", "foreign", `,"plugin_selection":["directory"]`, 0, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := calls
			req := httptest.NewRequest("POST", "/mentions", strings.NewReader(`{"arguments":{"query":"张"}`+tc.selection+`}`))
			req.SetPathValue("operation", "mentions")
			req.SetPathValue("session_id", tc.session)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, req)
			if response.Code != tc.status {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			if tc.status == 200 {
				var result sessionmcp.EntityCandidates
				if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
					t.Fatal(err)
				}
				if len(result.Items) != tc.items {
					t.Fatalf("result=%+v", result)
				}
			}
			if calls-before != tc.items {
				t.Fatalf("search calls=%d want=%d", calls-before, tc.items)
			}
		})
	}
}
