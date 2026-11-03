package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestFileOpenerTokenScopeAndExpiry(t *testing.T) {
	now := time.Unix(1000, 0)
	id := sessionmcp.Identity{UserID: "alice", SessionID: "one"}
	value := fileOpenerToken{User: id.UserID, Session: id.SessionID, Plugin: "demo", Server: "proof", Opener: "proofread", Path: "合同.docx", Exp: now.Add(time.Hour).Unix()}
	token := signFileOpener("secret", value)
	got, err := verifyFileOpener("secret", token, id, now)
	if err != nil || got != value {
		t.Fatal(got, err)
	}
	for _, tc := range []struct {
		name, key, token string
		id               sessionmcp.Identity
		now              time.Time
	}{
		{"wrong-key", "wrong", token, id, now}, {"tampered", "secret", token + "x", id, now}, {"user", "secret", token, sessionmcp.Identity{UserID: "bob", SessionID: "one"}, now}, {"session", "secret", token, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, now}, {"expired", "secret", token, id, now.Add(time.Hour)}, {"empty-key", "", token, id, now},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := verifyFileOpener(tc.key, tc.token, tc.id, tc.now)
			if err == nil {
				t.Fatal("accepted invalid token")
			}
			if errors.Is(err, errFileOpenerTokenExpired) != (tc.name == "expired") {
				t.Fatal("expiry must be distinct from invalid authorization", err)
			}
		})
	}
}

type openerTestAuthority struct{}

func (openerTestAuthority) List(context.Context, sessionmcp.Identity) ([]sessionmcp.Entry, error) {
	return nil, nil
}
func (openerTestAuthority) Admit(_ context.Context, _ sessionmcp.Identity, source string, _ sessionmcp.Purpose) (sessionmcp.Admission, error) {
	if source != "plugin:demo/proof" {
		return sessionmcp.Admission{}, errors.New("来源无效")
	}
	return sessionmcp.Admission{ID: source, Plugin: "demo", Server: "proof", Sensitive: []string{"private-value"}}, nil
}
func (openerTestAuthority) Expire(context.Context, sessionmcp.Identity, sessionmcp.Admission) error {
	return nil
}

// Exercise real MCP transport, grants and workspace writes through both HTTP
// handlers. Account/package discovery is the only replaced boundary.
func TestFileOpenerOpenReadSaveAndConflict(t *testing.T) {
	service, root := testPluginFiles(t)
	id := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	target := filepath.Join(root, id.SessionID, "contract.txt")
	var mode, competing string
	calls := 0
	var received map[string]any
	connector := func(ctx context.Context, _ sessionmcp.Identity, _ sessionmcp.Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		schema := map[string]any{"type": "object", "additionalProperties": true}
		server.AddTool(&mcp.Tool{Name: "edit", InputSchema: schema, Meta: mcp.Meta{"ui": map[string]any{"visibility": []any{"app"}, "resourceUri": "ui://proof/editor"}}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			calls++
			received, _ = req.Params.Meta[sessionmcp.Namespace+"files"].(map[string]any)
			if competing != "" {
				if err := os.WriteFile(target, []byte(competing), 0600); err != nil {
					t.Error(err)
				}
			}
			if mode == "save" {
				write, _ := received["write"].(map[string]any)
				if w := useGrant(service, write, "write", "edited"); w.Code != 200 {
					t.Error(w.Code, w.Body.String())
				}
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ok private-value"}}}, nil
		})
		server.AddTool(&mcp.Tool{Name: "model-only", InputSchema: schema, Meta: mcp.Meta{"ui": map[string]any{"visibility": []any{"model"}}}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			t.Error("model-only tool called")
			return &mcp.CallToolResult{}, nil
		})
		server.AddResource(&mcp.Resource{URI: "ui://proof/editor", Name: "editor"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://proof/editor", MIMEType: "text/html;profile=mcp-app", Text: "<main>private-value</main>", Meta: mcp.Meta{"ui": map[string]any{"csp": map[string]any{}}}}}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := sessionmcp.NewDispatcher(openerTestAuthority{}, connector)
	defer dispatcher.Close()
	dispatcher.Files = service
	enabled := true
	h := &fileOpenerHandler{
		Key: "secret", Dispatcher: dispatcher, Resolve: service.Resolve,
		Identity: func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return id.UserID, nil, nil },
		Owner: func(_ context.Context, sid string) (sessionmcp.Identity, error) {
			if sid != id.SessionID {
				return sessionmcp.Identity{}, errors.New("wrong session")
			}
			return id, nil
		},
		Opener: func(context.Context, sessionmcp.Identity, string, string) (sessionmcp.FileOpener, error) {
			if !enabled {
				return sessionmcp.FileOpener{}, sessionmcp.ErrPluginNotEnabled
			}
			return sessionmcp.FileOpener{ID: "proofread", Label: "公文校对", Extensions: []string{".txt"}, Server: "proof", Resource: "ui://proof/editor"}, nil
		},
	}
	requestSession := id.SessionID
	request := func(operation string, input map[string]any) (*httptest.ResponseRecorder, map[string]any) {
		t.Helper()
		data, _ := json.Marshal(input)
		r := httptest.NewRequest("POST", "/api/sessions/"+requestSession+"/file-openers:"+operation, strings.NewReader(string(data)))
		r.SetPathValue("session_id", requestSession)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err, w.Body.String())
		}
		return w, out
	}
	input := map[string]any{"plugin": "demo", "opener": "proofread", "path": "contract.txt"}
	requestSession = "bob-one"
	if w, _ := request("open", input); w.Code != 403 {
		t.Fatal("unowned session accepted", w.Code)
	}
	requestSession = id.SessionID
	enabled = false
	if w, out := request("open", input); w.Code != 409 || out["error"] != "插件未在本对话启用" {
		t.Fatal(w.Code, out)
	}
	enabled = true
	for _, bad := range []string{"../other.txt", "/etc/passwd", "contract.docx"} {
		if w, _ := request("open", map[string]any{"plugin": "demo", "opener": "proofread", "path": bad}); w.Code != 400 {
			t.Fatal(bad, w.Code)
		}
	}
	w, opened := request("open", input)
	if w.Code != 200 || strings.Contains(opened["html"].(string), "private-value") || !reflect.DeepEqual(opened["appToolNames"], []any{"edit"}) {
		t.Fatal(w.Code, opened)
	}
	revision := opened["file"].(map[string]any)["revision"]
	call := map[string]any{"token": opened["token"], "request_id": "r1", "name": "edit", "arguments": map[string]any{"path": "other-user/secret.txt"}, "file": "read"}
	validToken := call["token"]
	expired := fileOpenerToken{User: id.UserID, Session: id.SessionID, Plugin: "demo", Server: "proof", Opener: "proofread", Path: "contract.txt", Exp: time.Now().Add(-time.Minute).Unix()}
	call["token"] = signFileOpener(h.Key, expired)
	if w, out := request("call", call); w.Code != 403 || out["code"] != "file_opener_token_expired" || calls != 0 {
		t.Fatal("expired token dispatched or not identifiable", w.Code, out, calls)
	}
	call["token"] = "invalid"
	if w, out := request("call", call); w.Code != 403 || out["code"] != nil || calls != 0 {
		t.Fatal("invalid token reported as expiry", w.Code, out, calls)
	}
	call["token"] = validToken
	w, out := request("call", call)
	if w.Code != 200 || strings.Contains(w.Body.String(), "private-value") {
		t.Fatal(w.Code, out)
	}
	if out["file"].(map[string]any)["revision"] != revision {
		t.Fatal("read baseline differs from open", out)
	}
	reads := received["read"].([]any)
	if len(reads) != 1 || reads[0].(map[string]any)["path"] != "contract.txt" {
		t.Fatal(received)
	}
	delete(call, "file")
	if w, _ := request("call", call); w.Code != 200 || received != nil {
		t.Fatal(w.Code, received)
	}
	call["name"] = "model-only"
	if w, _ := request("call", call); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if calls != 2 {
		t.Fatal("invisible tool invoked", calls)
	}
	call["name"], call["file"], call["base_revision"] = "edit", "save", revision
	mode = "save"
	w, out = request("call", call)
	if w.Code != 200 || out["file"].(map[string]any)["revision"] == revision {
		t.Fatal(w.Code, out)
	}
	data, _ := os.ReadFile(target)
	if string(data) != "edited" {
		t.Fatal(string(data))
	}
	outputs, _ := os.ReadDir(filepath.Join(root, id.SessionID, "plugin-output"))
	if len(outputs) != 0 {
		t.Fatal("successful output retained", outputs)
	}
	call["base_revision"] = out["file"].(map[string]any)["revision"]
	competing = "agent change"
	w, out = request("call", call)
	if w.Code != 409 || out["error"] != "文件在打开后被修改，请重新加载" {
		t.Fatal(w.Code, out)
	}
	output := out["output_path"].(string)
	data, err := os.ReadFile(filepath.Join(root, id.SessionID, output))
	if err != nil || string(data) != "edited" {
		t.Fatal("conflict output lost", err)
	}
	data, _ = os.ReadFile(target)
	if string(data) != "agent change" {
		t.Fatal("concurrent changes overwritten")
	}
	if _, err := os.Stat(filepath.Join(root, ".resource-meta")); !os.IsNotExist(err) {
		t.Fatal("App call archived a card", err)
	}
}

func TestOpenerSaveRejectsInvalidBaseRevision(t *testing.T) {
	token := fileOpenerToken{Path: "dir/contract.txt"}
	for _, revision := range []string{"", "xyz", strings.Repeat("a", 31), strings.Repeat("a", 34)} {
		if _, err := openerFileRequest(token, "save", revision); err == nil {
			t.Fatal("invalid revision", revision)
		}
	}
	files, err := openerFileRequest(token, "save", strings.Repeat("a", 32))
	if err != nil || files.Write != "contract.txt" || len(files.Read) != 0 {
		t.Fatal(files, err)
	}
	if _, err := openerFileRequest(token, "unknown", ""); err == nil {
		t.Fatal("invalid mode")
	}
}
