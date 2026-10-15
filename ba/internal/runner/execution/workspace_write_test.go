package execution

import (
	"context"

	"reflect"
	"testing"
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
