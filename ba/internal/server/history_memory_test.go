package server

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

// The request-local decode reuse must not let a builder mutate another view,
// nor let a viewer's context redaction change a later owner projection.
func TestSnapshotDecodedViewsKeepIndependentOwnership(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"context","id":"c1","log_seq":1,"message":{"role":"user","content":"owner-only secret"},"source":{"kind":"role","key":"role"},"data":{"contribution_name":"role","order":10,"action":"published","revision":"rev1","display":{"title":"Role"}}}
{"kind":"message","id":"a1","parent_id":"c1","log_seq":2,"message":{"role":"assistant","content":[{"type":"text","text":"answer"}],"tool_calls":[{"id":"call","type":"function","function":{"name":"Read","arguments":"{}"}}]}}
`)
	snapshot, err := NewFileHistoryLoader(root).Load(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	store, err := newSnapshotProjectionStore(snapshot, true)
	if err != nil {
		t.Fatal(err)
	}
	primary, err := store.Entries(nil)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(store.AllEntries())
	primary[0]["message"].(map[string]any)["content"] = "changed"
	primary[1]["message"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"] = "changed"
	after, _ := json.Marshal(store.AllEntries())
	if !bytes.Equal(before, after) {
		t.Fatal("selected branch mutation reached the complete history")
	}
	projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	for _, owner := range []bool{true, false, true} {
		turns, err := projector.ProjectHistorySnapshot(context.Background(), snapshot, owner)
		if err != nil {
			t.Fatal(err)
		}
		wire, _ := json.Marshal(turns)
		if bytes.Contains(wire, []byte("owner-only secret")) != owner {
			t.Fatalf("context isolation changed for owner=%v: %s", owner, wire)
		}
	}
}

// Scope caches now hold replay envelopes instead of raw bodies. Retaining an
// already delivered batch must remain safe when the reducer fills a tool result
// and when a second scope builds its own view of the same durable log.
func TestRunnerReplayRetainedBatchSurvivesToolAppendAndScopes(t *testing.T) {
	root, path := replayFile(t, `{"kind":"context","id":"c1","log_seq":1,"message":{"role":"user","content":"owner-only secret"},"source":{"kind":"role","key":"role"},"data":{"contribution_name":"role","order":10,"action":"published","revision":"rev1","display":{"title":"Role"}}}
{"kind":"message","id":"a1","parent_id":"c1","log_seq":2,"message":{"role":"assistant","content":"read","tool_calls":[{"id":"call","type":"function","function":{"name":"Read","arguments":"{}"}}]}}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1", IncludeContext: true}
	retained, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(retained)
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString(`{"kind":"message","id":"t1","parent_id":"a1","log_seq":3,"message":{"role":"tool","tool_call_id":"call","content":"result"}}` + "\n")
	file.Close()
	if err != nil {
		t.Fatal(err)
	}
	updated, err := reader.Read(context.Background(), 2)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(updated)
	if len(turns) != 1 || len(turns[0].ToolCalls) != 1 || turns[0].ToolCalls[0].Result != "result" {
		t.Fatalf("append lost tool result: %#v", turns)
	}
	reader.IncludeContext = false
	viewer, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	wire, _ := json.Marshal(viewer)
	if bytes.Contains(wire, []byte("owner-only secret")) {
		t.Fatal("viewer received private context")
	}
	reader.StatusOnly = true
	status, err := reader.Read(context.Background(), 0)
	if err != nil || len(status) != 3 || len(replayTurns(status)) != 0 || status[2]["log_seq"] != uint64(3) {
		t.Fatalf("status cursor changed: %v, %v", status, err)
	}
	after, _ := json.Marshal(retained)
	if !bytes.Equal(before, after) {
		t.Fatal("append or another scope mutated an already delivered batch")
	}
}
