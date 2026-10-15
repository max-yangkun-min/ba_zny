package execution

import (
	"context"

	"reflect"
	"testing"
)

func TestSandboxWritesTagsWithFileBytes(t *testing.T) {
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
	if err := s.WriteFile(context.Background(), "/workspace/report.md", []byte("report"), "财务", "AI 生成"); err != nil {
		t.Fatal(err)
	}
	params := recorder.params
	if params["path"] != "/workspace/report.md" || string(recorder.content) != "report" || params["agent_access"] != true || !reflect.DeepEqual(params["tags"], []any{"财务", "AI 生成"}) {
		t.Fatalf("tagged write=%v", params)
	}
	if err := s.WriteFile(context.Background(), "/workspace/report.md", []byte("edit")); err != nil {
		t.Fatal(err)
	}
	if _, exists := recorder.params["tags"]; exists {
		t.Fatalf("Edit must leave tags unchanged: %v", params)
	}
}
