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

func TestSandboxPlanningWritePreservesConfinedParams(t *testing.T) {
	ok := true
	recorder := &fileWriteRecorder{}
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		if request["token"] != "sandbox-secret" {
			t.Errorf("unexpected request=%v", request)
		}
		reply := recorder.reply(t, request["method"].(string), request["params"].(map[string]any))
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: reply}}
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
	params := recorder.params
	if params["path"] != "/workspace/PLAN.yaml" || params["root"] != "/workspace" || params["agent_access"] != false || string(recorder.content) != "plan" || !reflect.DeepEqual(params["tags"], []any{"AI 生成"}) {
		t.Fatalf("confined write=%v", params)
	}
	if err := s.WriteWorkspaceFile(context.Background(), "PLAN.yaml", "", []byte("plan")); err == nil {
		t.Fatal("missing workspace root accepted")
	}
}

func TestDesktopPlanningWritePreservesConfinedParams(t *testing.T) {
	recorder := &fileWriteRecorder{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		reply := recorder.reply(t, call["method"].(string), call["params"].(map[string]any))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"ok":true,"result":` + string(reply) + `}}`))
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
	params := recorder.params
	if params["path"] != `C:\work\PLAN.yaml` || params["root"] != `C:\work` || params["agent_access"] != false || string(recorder.content) != "plan" || params["tags"] != nil {
		t.Fatalf("native confined write=%v", params)
	}
	if err := d.WriteWorkspaceFile(context.Background(), "PLAN.yaml", " ", []byte("plan")); err == nil {
		t.Fatal("missing workspace root accepted")
	}
}
