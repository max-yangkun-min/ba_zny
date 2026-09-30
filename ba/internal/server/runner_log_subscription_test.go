package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func replayFile(t *testing.T, data string) (string, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "s1", ".blade", "history", "session.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return root, path
}

func replayTurns(records []map[string]any) []projections.TurnProjection {
	var result []projections.TurnProjection
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] == "turn:snapshot" {
				result = append(result, event["payload"].(map[string]any)["turn"].(projections.TurnProjection))
			}
		}
	}
	return result
}

func TestRunnerLogReplayMatchesRESTAndIsReadOnly(t *testing.T) {
	data := `{"kind":"run_start","log_seq":1,"run_id":"r1","run_spec":{}}
{"kind":"message","id":"u1","log_seq":2,"loop_name":"root","message":{"role":"user","content":"hello"}}
{"kind":"message","id":"a1","parent_id":"u1","log_seq":3,"loop_name":"root","message":{"role":"assistant","content":"done"}}
{"kind":"run_end","log_seq":4,"run_id":"r1","status":"completed"}
`
	root, path := replayFile(t, data)
	before, _ := os.Stat(path)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 || records[0]["log_seq"] != uint64(1) || records[3]["log_seq"] != uint64(4) {
		t.Fatalf("records=%v", records)
	}
	history, err := sessions.ReadRootHistoryAt(root, "s1")
	if err != nil {
		t.Fatal(err)
	}
	projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
	expected, err := projector.ProjectHistorySnapshot(context.Background(), snapshotFromEntries(history.Entries), false)
	if err != nil {
		t.Fatal(err)
	}
	gotJSON, _ := json.Marshal(replayTurns(records))
	expectedJSON, _ := json.Marshal(expected)
	if string(gotJSON) != string(expectedJSON) {
		t.Fatalf("replay=%s REST=%s", gotJSON, expectedJSON)
	}
	// Delivery retry must produce the same suffix even though the file offset advanced.
	retry, err := reader.Read(context.Background(), 0)
	if err != nil || !reflect.DeepEqual(retry, records) {
		t.Fatalf("retry=%v error=%v", retry, err)
	}
	empty, err := reader.Read(context.Background(), 4)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty=%v err=%v", empty, err)
	}
	after, _ := os.Stat(path)
	bytes, _ := os.ReadFile(path)
	if string(bytes) != data || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("read modified history")
	}
}

func TestRunnerLogReplayLegacyTailAndAtomicTruncate(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n{\"kind\":")
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil || len(records) != 1 || records[0]["log_seq"] != uint64(1) {
		t.Fatalf("records=%v err=%v", records, err)
	}
	// Truncate replaces the inode and skips deleted sequence numbers.
	replacement := path + ".new"
	data := "{\"kind\":\"message\",\"id\":\"u1\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n{\"kind\":\"truncate\",\"log_seq\":20,\"epoch\":1,\"previous_high_log_seq\":19}\n"
	if err := os.WriteFile(replacement, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
	records, err = reader.Read(context.Background(), 1)
	if err != nil || len(records) != 1 || records[0]["log_seq"] != uint64(20) || records[0]["epoch"] != float64(1) {
		t.Fatalf("records=%v err=%v", records, err)
	}
	reader.SessionID = "../escape"
	if _, err = reader.Read(context.Background(), 20); err == nil {
		t.Fatal("accepted traversal")
	}
}

func TestRunnerLogReplayNotificationAndCompactionControls(t *testing.T) {
	data := `{"kind":"message","id":"u1","log_seq":1,"message":{"role":"user","content":"plan"}}
{"kind":"plan_status","id":"plan1","parent_id":"u1","log_seq":2,"data":{"plan_yaml":"steps:\n  - label: Draft\n    status: done\n"}}
{"kind":"run_start","log_seq":3,"run_id":"compact","run_spec":{"start_reason":"manual-compaction"}}
{"kind":"run_end","log_seq":4,"run_id":"compact","status":"completed","compaction_run":true}
`
	root, _ := replayFile(t, data)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	notifications := 0
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] == "chat:start" || event["type"] == "chat:end" {
				t.Fatal("compaction changed chat status")
			}
			if event["type"] == "log:notification" {
				notifications++
			}
		}
	}
	if notifications != 1 {
		t.Fatalf("notifications=%d records=%v", notifications, records)
	}
	turns := replayTurns(records)
	for _, turn := range turns {
		if turn.TurnID == "u1" {
			t.Fatal("re-sent unchanged user turn")
		}
	}
}

// Catch-up must include child logs, as the REST /turns projection does.
func TestRunnerLogReplayIncludesSubagentTurns(t *testing.T) {
	root, path := replayFile(t, `{"kind":"message","id":"root","log_seq":1,"loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}
`)
	child := filepath.Join(filepath.Dir(path), "subagents", "agent-child.jsonl")
	if err := os.MkdirAll(filepath.Dir(child), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(child, []byte(`{"kind":"message","id":"child","loop_name":"agent:child","message":{"role":"assistant","content":"child result"}}
`), 0600); err != nil {
		t.Fatal(err)
	}
	records, err := (&RunnerLogReader{Workspace: root, SessionID: "s1"}).Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range replayTurns(records) {
		if turn.LoopID == "agent:child" {
			return
		}
	}
	t.Fatalf("child turn missing from catch-up: %#v", replayTurns(records))
}

// A retry after a partial delivery resumes from the last delivered cursor and
// must not lose the snapshots of records that were already acknowledged.
func TestRunnerLogReplayPartialDeliveryKeepsSnapshots(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"message","id":"u1","log_seq":1,"loop_name":"root","message":{"role":"user","content":"hello"}}
{"kind":"message","id":"a1","parent_id":"u1","log_seq":2,"loop_name":"root","message":{"role":"assistant","content":"done"}}
{"kind":"run_end","log_seq":3,"run_id":"r1","status":"completed"}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil || len(records) != 3 {
		t.Fatalf("records=%v err=%v", records, err)
	}
	// Only the first envelope was delivered before a failure.
	if got := len(replayTurns(records[:1])); got != 2 {
		t.Fatalf("first envelope snapshots=%d, want 2", got)
	}
}
