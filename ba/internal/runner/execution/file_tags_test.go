package execution

import (
	"context"

	"github.com/blade-hq/blade-agent/daemonrpc"
	"reflect"
	"testing"
)

func TestBSSRuntimeWritesTagsWithFileBytes(t *testing.T) {
	ok := true
	recorder := &fileWriteRecorder{}
	binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
		reply := recorder.reply(t, request["method"].(string), request["params"].(map[string]any))
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: reply}}
	})
	client, err := DialBSSRuntime(context.Background(), binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if err := writeRuntimeFixtureFile(context.Background(), client, daemonrpc.BeginFileWriteParams{Path: "/workspace/report.md", AgentAccess: true, Tags: []string{"财务", "AI 生成"}}, []byte("report")); err != nil {
		t.Fatal(err)
	}
	params := recorder.params
	if params["path"] != "/workspace/report.md" || string(recorder.content) != "report" || params["agent_access"] != true || !reflect.DeepEqual(params["tags"], []any{"财务", "AI 生成"}) {
		t.Fatalf("tagged write=%v", params)
	}
	if err := writeRuntimeFixtureFile(context.Background(), client, daemonrpc.BeginFileWriteParams{Path: "/workspace/report.md", AgentAccess: true}, []byte("edit")); err != nil {
		t.Fatal(err)
	}
	if _, exists := recorder.params["tags"]; exists {
		t.Fatalf("Edit must leave tags unchanged: %v", params)
	}
}
