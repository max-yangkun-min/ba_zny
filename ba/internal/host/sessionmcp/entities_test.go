package sessionmcp

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type entityAuthority struct{ revoked bool }

func (a *entityAuthority) List(context.Context, Identity) ([]Entry, error) {
	return []Entry{{ID: "plugin:directory/main", Entities: true}}, nil
}
func (a *entityAuthority) Admit(_ context.Context, _ Identity, source string, _ Purpose) (Admission, error) {
	if a.revoked {
		return Admission{}, domainError("已停用")
	}
	return Admission{ID: source, Plugin: "directory", Server: "main", Digest: "v1", Mentions: &EntityTool{"main", "search"}, Context: &EntityTool{"main", "read"}}, nil
}
func (*entityAuthority) Expire(context.Context, Identity, Admission) error { return nil }

func TestEntityCallsRequirePackageDeclarationAndFreshItemPermission(t *testing.T) {
	authority := &entityAuthority{}
	calls := 0
	connector := func(ctx context.Context, id Identity, admitted Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "entities", Version: "1"}, nil)
		for _, name := range []string{"search", "read", "not_declared"} {
			server.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object"}}, func(_ context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
				calls++
				var args map[string]any
				_ = json.Unmarshal(request.Params.Arguments, &args)
				if request.Params.Name == "read" {
					return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "forbidden"}}}, nil
				}
				return &mcp.CallToolResult{StructuredContent: map[string]any{"items": []map[string]any{{"id": "one", "label": "张晓明"}}}, Content: []mcp.Content{&mcp.TextContent{Text: "ok"}}}, nil
			})
		}
		a, b := mcp.NewInMemoryTransports()
		if _, err := server.Connect(ctx, a, nil); err != nil {
			return nil, err
		}
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, b, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	id := Identity{"alice", "session"}
	candidates, err := dispatcher.Mentions(context.Background(), id, "张", "")
	if err != nil || len(candidates.Items) != 1 || candidates.Items[0].Plugin != "directory" {
		t.Fatalf("candidates=%+v err=%v", candidates, err)
	}
	if _, err := dispatcher.AdmitAndDispatch(context.Background(), id, "plugin:directory/main", "not_declared", map[string]any{}, EntityPurpose); err == nil {
		t.Fatal("undeclared automatic call accepted")
	}
	if calls != 1 {
		t.Fatalf("calls=%d", calls)
	}
	snapshot, err := dispatcher.EntityContext(context.Background(), id, []EntityRef{{"plugin", "directory", "main", "forged", "display label"}})
	if err != nil || !strings.Contains(snapshot["content"].(string), "读取失败") {
		t.Fatalf("snapshot=%v err=%v", snapshot, err)
	}
	authority.revoked = true
	snapshot, err = dispatcher.EntityContext(context.Background(), id, []EntityRef{{"plugin", "directory", "main", "one", "label"}})
	if err != nil || !strings.Contains(snapshot["content"].(string), "读取失败") {
		t.Fatalf("revoked=%v err=%v", snapshot, err)
	}
	callsBefore := calls
	candidates, err = dispatcher.Mentions(context.Background(), id, "张", "")
	if err != nil || len(candidates.Items) != 0 || len(candidates.Errors) != 1 || calls != callsBefore {
		t.Fatalf("revoked candidate request: %+v %v calls=%d", candidates, err, calls)
	}
	empty, err := dispatcher.EntityContext(context.Background(), id, nil)
	if err != nil || empty["content"] != "" {
		t.Fatalf("empty=%v err=%v", empty, err)
	}
}

func TestAccountPublicationWorksBeforeFirstSessionAndRejectsForeignCache(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','company'),('bob','company')`, `CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT,PRIMARY KEY(org_id,owner_id,plugin_id))`} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	root := filepath.Join(workspace, "users", "alice", ".blade", "plugin-cache", "plugins", "directory", "first")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{"plugin.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"directory","extensions":{"cn.com.bladeai.agent":{"mentions":{"server":"main","tool":"search"},"context":{"server":"main","tool":"read"}}}}`, "mcp.json": `{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"main":{"type":"streamable-http","url":"https://example.com/mcp"}}}`} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	store := &Store{DB: db, Workspace: workspace, Config: fixedConfig{}}
	ctx := context.Background()
	if err := store.PublishInstalled(ctx, "user:alice", []InstalledPackage{{"directory", "first"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.PublishPackage(ctx, "user:alice", "directory", "first", root); err != nil {
		t.Fatal(err)
	}
	entries, err := store.List(ctx, Identity{"alice", "user:alice"})
	if err != nil || len(entries) != 1 || !entries[0].Entities {
		t.Fatalf("entries=%v err=%v", entries, err)
	}
	manifest, err := os.ReadFile(filepath.Join(root, "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	manifest = bytes.ReplaceAll(manifest, []byte(`,"context":{"server":"main","tool":"read"}`), nil)
	if err := os.WriteFile(filepath.Join(root, "plugin.json"), manifest, 0600); err != nil {
		t.Fatal(err)
	}
	store = &Store{DB: db, Workspace: workspace, Config: fixedConfig{}}
	entries, err = store.List(ctx, Identity{"alice", "user:alice"})
	if err != nil || len(entries) != 1 || entries[0].Entities {
		t.Fatalf("unreadable candidates advertised: entries=%v err=%v", entries, err)
	}
	if _, err := store.Admit(ctx, Identity{"bob", "user:bob"}, "plugin:directory/main", EntityPurpose); err == nil {
		t.Fatal("cross-account source admitted")
	}
	if err := store.PublishPackage(ctx, "user:bob", "directory", "first", root); err == nil {
		t.Fatal("cross-account cache published")
	}
}

type observeHTTPStream struct{ deadline chan bool }

func (o *observeHTTPStream) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet {
		_, bounded := r.Context().Deadline()
		select {
		case o.deadline <- bounded:
		default:
		}
	}
	return http.DefaultTransport.RoundTrip(r)
}
func TestPooledHTTPBackgroundStreamHasNoCallDeadline(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "entities", Version: "1"}, nil)
	remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
	defer remote.Close()
	transport := &observeHTTPStream{deadline: make(chan bool, 1)}
	setup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	session, err := connectInvocationHTTP(setup, remote.URL, transport, InvocationClient(Identity{"alice", "session"}, Admission{}))
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	select {
	case bounded := <-transport.deadline:
		if bounded {
			t.Fatal("pool background stream expires with the HTTP call timeout")
		}
	case <-setup.Done():
		t.Fatal("background stream did not start")
	}
	for range 5 {
		if _, err := session.ListTools(setup, &mcp.ListToolsParams{}); err != nil {
			t.Fatal(err)
		}
	}
}
