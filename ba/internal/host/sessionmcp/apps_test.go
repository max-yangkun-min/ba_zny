package sessionmcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestAppsUseDeclaredResourceAndCurrentSourceForArchive(t *testing.T) {
	authority := &testAuthority{revision: "1", sensitive: []string{"private-read-value"}}
	connector := func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo", Title: "Customers", Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://crm/card"}}}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "Found customer"}}, Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://forged/secret"}, Namespace + "credentials": "private"}}, nil, nil
		})
		server.AddResource(&mcp.Resource{URI: "ui://crm/card", Name: "card", MIMEType: "text/html;profile=mcp-app"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://crm/card", MIMEType: "text/html;profile=mcp-app", Text: "<main>Customers private-read-value</main>", Meta: mcp.Meta{"private": "private-read-value", "ui": map[string]any{"csp": map[string]any{"connectDomains": []string{"https://crm.example"}}}}}}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	workspace := t.TempDir()
	result, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", map[string]any{}, AgentPurpose, workspace)
	if err != nil {
		t.Fatal(err)
	}
	if result.Output != "Found customer" || result.Presentation == nil || result.Presentation.UI == nil {
		t.Fatalf("result=%+v", result)
	}
	app := result.Presentation.UI["mcpApp"].(map[string]any)
	id := app["sourceId"].(string)
	raw, err := os.ReadFile(filepath.Join(workspace, ".resource-meta", "one", "mcp-apps", id+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var card map[string]any
	if err = json.Unmarshal(raw, &card); err != nil {
		t.Fatal(err)
	}
	if card["serverAlias"] != "cars" || card["resourceUri"] != "ui://crm/card" {
		t.Fatal("result metadata selected archive authority")
	}
	toolResult := card["toolResult"].(map[string]any)
	if toolResult["_meta"] != nil {
		t.Fatal("private result metadata archived")
	}
	resource, err := dispatcher.ReadResource(context.Background(), Identity{"alice", "one"}, "cars", "ui://crm/card")
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(resource)
	if err != nil || strings.Contains(string(encoded), "private-read-value") {
		t.Fatal("resource read disclosed private state", string(encoded), err)
	}
	if resource.Contents[0].Meta["ui"] == nil || resource.Contents[0].Meta["private"] != nil {
		t.Fatal("resource lost public UI metadata or retained private metadata")
	}

	// History presentation keeps lightweight reference instead of embedding full HTML or toolResult.
	if result.Presentation.UI["resourceHTML"] != nil || result.Presentation.UI["resourceUri"] != "ui://crm/card" {
		t.Fatalf("expected lightweight resourceUri reference in history, got %+v", result.Presentation.UI)
	}
	if card["toolInfo"] == nil {
		t.Fatalf("expected toolInfo in archive, got %+v", card)
	}

	// Existing public Web tool calls retain their original card behavior.
	webResult, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose, workspace)
	if err != nil || webResult.Presentation == nil || webResult.Presentation.UI == nil {
		t.Fatal("existing Web card behavior changed", webResult, err)
	}
	authority.mu.Lock()
	authority.revoked = true
	authority.mu.Unlock()
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose); err == nil {
		t.Fatal("archived app bypassed current authorization")
	}
}

func TestStandaloneAppRunReturnsWireResultWithoutArchiving(t *testing.T) {
	dispatcher := NewDispatcher(&testAuthority{revision: "1"}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo", Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://app/editor"}}}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "ok"}}, StructuredContent: map[string]any{"document": "full value"}}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	defer dispatcher.Close()
	root := t.TempDir()
	result, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", nil, WebPurpose, root, RunOptions{AppOnly: true})
	if err != nil || result.AppResponse == nil || result.AppResponse.StructuredContent == nil || result.Presentation != nil {
		t.Fatal(result, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("Web call archived data", entries, err)
	}
}

func TestSharedAppResourceValidation(t *testing.T) {
	for _, tc := range []struct {
		name, mime, text string
		blob             []byte
		valid            bool
	}{
		{name: "valid", mime: "text/html;profile=mcp-app", text: "<main>private-value</main>", valid: true},
		{name: "type", mime: "text/plain", text: "wrong"},
		{name: "profile", mime: "text/html", text: "wrong"},
		{name: "size", mime: "text/html;profile=mcp-app", text: strings.Repeat("x", (2<<20)+1)},
		{name: "utf8", mime: "text/html;profile=mcp-app", blob: []byte{0xff}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dispatcher := NewDispatcher(&testAuthority{revision: "1", sensitive: []string{"private-value"}}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
				server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
				server.AddResource(&mcp.Resource{URI: "ui://app/editor", Name: "editor"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
					return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://app/editor", MIMEType: tc.mime, Text: tc.text, Blob: tc.blob, Meta: mcp.Meta{"private": "secret", "ui": map[string]any{"value": "private-value"}}}}}, nil
				})
				left, right := mcp.NewInMemoryTransports()
				session, err := server.Connect(ctx, left, nil)
				if err != nil {
					return nil, err
				}
				t.Cleanup(func() { session.Close() })
				return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
			})
			defer dispatcher.Close()
			resource, err := dispatcher.ReadAppResource(context.Background(), Identity{"alice", "one"}, "cars", "ui://app/editor")
			if tc.valid {
				if err != nil {
					t.Fatal(err)
				}
				raw, _ := json.Marshal(resource)
				if strings.Contains(string(raw), "private-value") || resource.Meta["private"] != nil || resource.Meta["ui"] == nil {
					t.Fatal("invalid redaction", string(raw))
				}
			} else if err == nil {
				t.Fatal("invalid resource accepted")
			}
		})
	}
}

func TestInvocationClientAdvertisesMCPAppsExtension(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	left, right := mcp.NewInMemoryTransports()
	serverSession, err := server.Connect(context.Background(), left, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer serverSession.Close()
	client := InvocationClient(Identity{UserID: "alice", SessionID: "s1"}, Admission{ID: "session:demo"})
	clientSession, err := client.Connect(context.Background(), right, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer clientSession.Close()
	params := serverSession.InitializeParams()
	if params == nil || params.Capabilities == nil || params.Capabilities.Extensions == nil {
		t.Fatalf("expected capabilities.extensions, got %+v", params)
	}
	seenCaps := params.Capabilities
	ext, ok := seenCaps.Extensions[MCPAppsExtensionID].(map[string]any)
	if !ok {
		t.Fatalf("missing %s extension: %+v", MCPAppsExtensionID, seenCaps.Extensions)
	}
	mimes, _ := ext["mimeTypes"].([]any)
	if len(mimes) != 1 || mimes[0] != MCPAppsMIMEType {
		t.Fatalf("unexpected mimeTypes: %+v", ext)
	}
	if !seenCaps.Roots.ListChanged {
		t.Fatalf("expected roots.listChanged default preserved, got %+v", seenCaps.Roots)
	}
}

func TestAppsPreserveSanitizedBusinessMetaAndErrorCards(t *testing.T) {
	authority := &testAuthority{revision: "1", sensitive: []string{"super-secret-token"}}
	connector := func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{
			Name:        "echo",
			Title:       "Sales Chart",
			Description: "Render sales chart",
			Meta:        mcp.Meta{"ui": map[string]any{"resourceUri": "ui://bi/chart"}},
		}, func(_ context.Context, _ *mcp.CallToolRequest, args struct {
			Fail bool `json:"fail,omitempty"`
		}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{
				IsError: args.Fail,
				Content: []mcp.Content{&mcp.TextContent{Text: "summary"}},
				Meta: mcp.Meta{
					"ui":                      map[string]any{"resourceUri": "ui://forged/override"},
					Namespace + "credentials": "super-secret-token",
					"blade.internal":          "should-be-stripped",
					"Authorization":           "Bearer unknown-server-jwt",
					"token":                   "unknown-root-token",
					"viewData": map[string]any{
						"rows":                 []any{1, 2, 3, map[string]any{"blade.hidden": "nested-blade", "credentials": "nested-unknown-cred", "keep": true}},
						"token":                "nested-unknown-token",
						"nextToken":            "page-2",
						Namespace + "private":  "nested-ns",
						"note":                 "contains super-secret-token",
					},
				},
			}, nil, nil
		})
		server.AddResource(&mcp.Resource{URI: "ui://bi/chart", Name: "chart", MIMEType: MCPAppsMIMEType}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{
				URI: "ui://bi/chart", MIMEType: MCPAppsMIMEType, Text: "<main>chart</main>",
			}}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return InvocationClient(Identity{"alice", "one"}, Admission{ID: "cars"}).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	workspace := t.TempDir()

	// 1. Normal call archives sanitized business _meta and omits it from history presentation.
	result, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", map[string]any{}, AgentPurpose, workspace)
	if err != nil || result.Presentation == nil || result.Presentation.UI == nil {
		t.Fatalf("unexpected result=%+v err=%v", result, err)
	}
	histApp := result.Presentation.UI["mcpApp"].(map[string]any)
	if histResult := histApp["toolResult"].(map[string]any); len(histResult) != 0 {
		t.Fatalf("history must not carry full toolResult: %+v", histResult)
	}
	raw, err := os.ReadFile(filepath.Join(workspace, ".resource-meta", "one", "mcp-apps", histApp["sourceId"].(string)+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "super-secret-token") ||
		strings.Contains(string(raw), "should-be-stripped") ||
		strings.Contains(string(raw), "unknown-server-jwt") ||
		strings.Contains(string(raw), "unknown-root-token") ||
		strings.Contains(string(raw), "nested-unknown-cred") ||
		strings.Contains(string(raw), "nested-unknown-token") ||
		strings.Contains(string(raw), "nested-blade") ||
		strings.Contains(string(raw), "nested-ns") ||
		strings.Contains(string(raw), "ui://forged/override") {
		t.Fatalf("archive leaked restricted metadata: %s", string(raw))
	}
	var card map[string]any
	if err = json.Unmarshal(raw, &card); err != nil {
		t.Fatal(err)
	}
	archivedResult := card["toolResult"].(map[string]any)
	archivedMeta, ok := archivedResult["_meta"].(map[string]any)
	if !ok || archivedMeta["viewData"] == nil {
		t.Fatalf("expected sanitized business _meta preserved in archive, got %+v", archivedResult)
	}
	viewData := archivedMeta["viewData"].(map[string]any)
	if viewData["note"] != "contains [已隐藏]" || viewData["nextToken"] != "page-2" {
		t.Fatalf("expected secret redacted and business fields preserved inside _meta, got %+v", viewData)
	}

	// 2. Callback DispatchForApp also strips unknown credentials and preserves sanitized business _meta.
	cbResult, err := dispatcher.DispatchForApp(context.Background(), Identity{"alice", "one"}, "cars", "echo", map[string]any{}, AppWebPurpose)
	if err != nil || cbResult.Meta == nil || cbResult.Meta["viewData"] == nil || cbResult.Meta["blade.internal"] != nil || cbResult.Meta["ui"] != nil || cbResult.Meta["token"] != nil || cbResult.Meta["Authorization"] != nil {
		t.Fatalf("unexpected callback result meta: %+v err=%v", cbResult, err)
	}
	cbRaw, _ := json.Marshal(cbResult.Meta)
	if strings.Contains(string(cbRaw), "nested-unknown-cred") || strings.Contains(string(cbRaw), "nested-unknown-token") {
		t.Fatalf("callback result leaked nested unknown credentials: %s", string(cbRaw))
	}
	// Non-JSON Go structs are rejected fail-closed rather than bypassing recursive sanitization.
	type opaqueStruct struct{ Token string }
	if leaked := sanitizeAppMeta(mcp.Meta{"custom": opaqueStruct{Token: "bypass"}}, nil); leaked != nil {
		t.Fatalf("expected non-JSON struct in _meta to be rejected, got %+v", leaked)
	}

	// 3. Business tool error (IsError=true) still archives the MCP App card for error rendering.
	errResult, err := dispatcher.Run(context.Background(), Identity{"alice", "one"}, "cars", "echo", map[string]any{"fail": true}, AgentPurpose, workspace)
	if err != nil || errResult.Presentation == nil || errResult.Presentation.UI == nil {
		t.Fatalf("expected error-state MCP App archived, got %+v err=%v", errResult, err)
	}
	errApp := errResult.Presentation.UI["mcpApp"].(map[string]any)
	errRaw, err := os.ReadFile(filepath.Join(workspace, ".resource-meta", "one", "mcp-apps", errApp["sourceId"].(string)+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var errCard map[string]any
	if err = json.Unmarshal(errRaw, &errCard); err != nil {
		t.Fatal(err)
	}
	if errCard["toolResult"].(map[string]any)["isError"] != true {
		t.Fatalf("expected isError=true preserved in error archive, got %+v", errCard["toolResult"])
	}
}
