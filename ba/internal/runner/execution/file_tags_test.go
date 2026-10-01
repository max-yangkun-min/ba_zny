package execution

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestSandboxWritesTagsWithFileBytes(t *testing.T) {
	ok := true
	var params map[string]any
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		if request["method"] != "write_file" || request["token"] != "sandbox-secret" {
			t.Errorf("unexpected request=%v", request)
		}
		params = request["params"].(map[string]any)
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(`{"written":true}`)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	s := &sandbox{client: client}
	if err := s.WriteFile(context.Background(), "/workspace/report.md", []byte("report"), "财务", "AI 生成"); err != nil {
		t.Fatal(err)
	}
	if params["path"] != "/workspace/report.md" || params["content_base64"] != "cmVwb3J0" || params["agent_access"] != true || !reflect.DeepEqual(params["tags"], []any{"财务", "AI 生成"}) {
		t.Fatalf("tagged write=%v", params)
	}
	if err := s.WriteFile(context.Background(), "/workspace/report.md", []byte("edit")); err != nil {
		t.Fatal(err)
	}
	if _, exists := params["tags"]; exists {
		t.Fatalf("Edit must leave tags unchanged: %v", params)
	}
}

func TestDesktopWriteNeverRequestsTags(t *testing.T) {
	var params map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		params = call["params"].(map[string]any)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"ok":true,"result":{"written":true}}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
	if err := d.WriteFile(context.Background(), `C:\report.md`, []byte("report"), "财务"); err != nil {
		t.Fatal(err)
	}
	if _, exists := params["tags"]; exists || params["path"] != `C:\report.md` {
		t.Fatalf("native write contract changed: %v", params)
	}
}
