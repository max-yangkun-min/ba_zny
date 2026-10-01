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

func TestSandboxPlanningWriteUsesExistingConfinedRPC(t *testing.T) {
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
	if err := s.WriteWorkspaceFile(context.Background(), "/workspace/PLAN.yaml", "/workspace", []byte("plan"), "AI 生成"); err != nil {
		t.Fatal(err)
	}
	if params["path"] != "/workspace/PLAN.yaml" || params["root"] != "/workspace" || params["agent_access"] != false || params["content_base64"] != "cGxhbg==" || !reflect.DeepEqual(params["tags"], []any{"AI 生成"}) {
		t.Fatalf("confined write=%v", params)
	}
	if err := s.WriteWorkspaceFile(context.Background(), "PLAN.yaml", "", []byte("plan")); err == nil {
		t.Fatal("missing workspace root accepted")
	}
}

func TestDesktopPlanningWriteUsesExistingConfinedRPC(t *testing.T) {
	var params map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		if call["method"] != "write_file" {
			t.Errorf("method=%v", call["method"])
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
	if err := d.WriteWorkspaceFile(context.Background(), `C:\work\PLAN.yaml`, `C:\work`, []byte("plan"), "ignored-native-tag"); err != nil {
		t.Fatal(err)
	}
	if params["path"] != `C:\work\PLAN.yaml` || params["root"] != `C:\work` || params["agent_access"] != false || params["content_base64"] != "cGxhbg==" || params["tags"] != nil {
		t.Fatalf("native confined write=%v", params)
	}
	if err := d.WriteWorkspaceFile(context.Background(), "PLAN.yaml", " ", []byte("plan")); err == nil {
		t.Fatal("missing workspace root accepted")
	}
}
