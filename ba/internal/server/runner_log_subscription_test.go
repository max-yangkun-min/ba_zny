package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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

func TestDisplayHistoryPreservesRunRecoveryData(t *testing.T) {
	var entry sessions.Entry
	if err := json.Unmarshal([]byte(`{"kind":"run_start","run_id":"r1","run_spec":{"start_reason":"manual-compaction","model":{"name":"test"}}}`), &entry); err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(entry)
	view := displayHistoryEntry(entry)
	view.Extra["run_id"] = json.RawMessage(`"changed"`)
	after, _ := json.Marshal(entry)
	if string(before) != string(after) || sessions.BusinessRunStatus(entry) != "" {
		t.Fatal("display conversion changed the recovery or manual-compaction state")
	}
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
	if notifications != 2 {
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
// must not lose or duplicate snapshots: each one stays on the record that
// produced it.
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
	first := replayTurns(records[:1])
	if len(first) != 1 || first[0].TurnID != "u1" {
		t.Fatalf("first record snapshots=%v", first)
	}
	resumed, err := reader.Read(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	remaining := replayTurns(resumed)
	if len(remaining) != 1 || remaining[0].TurnID != "a1" {
		t.Fatalf("cursor retry snapshots=%v", remaining)
	}
	repeated, err := reader.Read(context.Background(), 3)
	if err != nil || len(repeated) != 0 {
		t.Fatalf("cursor after delivery replayed=%v err=%v", repeated, err)
	}
}

// A full replay must not concentrate every turn snapshot in one log record;
// the public edge rejects a turn:events frame over its message limit.
func TestRunnerLogReplayDistributesSnapshots(t *testing.T) {
	var data string
	seq := 0
	for i := 1; i <= 40; i++ {
		seq++
		data += fmt.Sprintf(`{"kind":"run_start","log_seq":%d,"run_id":"r%d","run_spec":{}}`+"\n", seq, i)
		parent := ""
		if i > 1 {
			parent = fmt.Sprintf("a%d", i-1)
		}
		seq++
		data += fmt.Sprintf(`{"kind":"message","id":"u%d","parent_id":"%s","log_seq":%d,"loop_name":"root","message":{"role":"user","content":"question %d"}}`+"\n", i, parent, seq, i)
		seq++
		data += fmt.Sprintf(`{"kind":"message","id":"a%d","parent_id":"u%d","log_seq":%d,"loop_name":"root","message":{"role":"assistant","content":"answer %d"}}`+"\n", i, i, seq, i)
		seq++
		data += fmt.Sprintf(`{"kind":"run_end","log_seq":%d,"run_id":"r%d","status":"completed"}`+"\n", seq, i)
	}
	root, _ := replayFile(t, data)
	records, err := (&RunnerLogReader{Workspace: root, SessionID: "s1"}).Read(context.Background(), 0)
	if err != nil || len(records) != 160 {
		t.Fatalf("records=%d err=%v", len(records), err)
	}
	for _, record := range records {
		if got := len(replayTurns([]map[string]any{record})); got > 1 {
			t.Fatalf("record %v holds %d snapshots", record["log_seq"], got)
		}
	}
	if got := len(replayTurns(records)); got != 80 {
		t.Fatalf("snapshots=%d, want 80", got)
	}
}

func TestRunnerTemporaryProgressAndPersistedAssistantFence(t *testing.T) {
	root, path := replayFile(t, `{"kind":"run_start","log_seq":1,"run_id":"r1","timestamp":"2026-11-26T10:00:00Z","run_spec":{}}
{"kind":"step_start","log_seq":2,"run_id":"r1","turn_id":"turn1","step_index":0}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	if _, err := reader.Read(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"compaction:start", "compaction:error", "compaction:abort", "bg:started", "workflow:log", "workflow:step"} {
		events, err := reader.ProjectTemporary(map[string]any{"session_id": "s1", "kind": kind, "payload": map[string]any{"content": "progress"}})
		if err != nil || len(events) != 1 || events[0]["type"] != kind {
			t.Fatalf("kind=%s events=%v err=%v", kind, events, err)
		}
	}
	delta := map[string]any{"session_id": "s1", "kind": "llm_delta", "step_log_seq": float64(2), "start_step": true, "payload": map[string]any{"content": "partial"}}
	live, err := reader.ProjectTemporary(delta)
	if err != nil || len(live) != 2 {
		t.Fatalf("events=%v err=%v", live, err)
	}
	payload := live[0]["payload"].(map[string]any)
	if payload["chat_run_id"] != "r1" || payload["run_started_at"] != "2026-11-26T10:00:00Z" {
		t.Fatalf("root timing missing from first overlay: %v", payload)
	}
	liveTurnID := payload["turn_id"]
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = file.WriteString(`{"kind":"message","log_seq":3,"input_run_id":"r1","id":"turn1","loop_name":"root","message":{"role":"assistant","content":"complete"}}
`)
	_ = file.Close()
	durable, err := reader.Read(context.Background(), 2)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(durable)
	if len(turns) != 1 || turns[0].TurnID != liveTurnID {
		t.Fatalf("live ID=%v durable=%v", liveTurnID, turns)
	}
	if events, err := reader.ProjectTemporary(delta); err != nil || len(events) != 0 {
		t.Fatalf("persisted turn received stale delta: %v err=%v", events, err)
	}
}

func TestRunnerStatusReaderKeepsCursorsWithoutTurns(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"run_start","log_seq":1,"run_id":"r1","run_spec":{}}
{"kind":"message","log_seq":2,"id":"a1","message":{"role":"assistant","content":"answer"}}
{"kind":"run_end","log_seq":3,"run_id":"r1","status":"completed"}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1", StatusOnly: true, IncludeContext: true}
	records, err := reader.Read(context.Background(), 0)
	if err != nil || len(records) != 3 {
		t.Fatalf("records=%v err=%v", records, err)
	}
	if len(replayTurns(records)) != 0 {
		t.Fatal("status read projected display turns")
	}
	if len(records[1]["events"].([]map[string]any)) != 0 {
		t.Fatal("message cursor should carry empty events")
	}
	start := records[0]["events"].([]map[string]any)
	end := records[2]["events"].([]map[string]any)
	if start[len(start)-1]["type"] != "chat:start" || end[len(end)-1]["type"] != "chat:end" {
		t.Fatal("missing controls")
	}
}

func BenchmarkRunnerLongLogIdleRead(b *testing.B) {
	root := b.TempDir()
	path := filepath.Join(root, "s1", ".blade", "history", "session.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "s1", "workspace"), 0700); err != nil {
		b.Fatal(err)
	}
	var data []byte
	for i := 1; i <= 2000; i++ {
		encoded, _ := json.Marshal(map[string]any{"kind": "message", "log_seq": i, "id": fmt.Sprintf("m%d", i), "message": map[string]any{"role": "user", "content": "unchanged history"}})
		data = append(data, encoded...)
		data = append(data, '\n')
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		b.Fatal(err)
	}
	reader := RunnerLogReader{Workspace: root, SessionID: "s1", StatusOnly: true}
	if _, err := reader.Read(context.Background(), 0); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if records, err := reader.Read(context.Background(), 2000); err != nil || len(records) != 0 {
			b.Fatalf("records=%v err=%v", records, err)
		}
	}
}

func TestReplayPlaybackUsesDurableIdentityAndRejectsLateOverlays(t *testing.T) {
	root, path := replayFile(t, "")
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	if _, err := reader.Read(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	event := map[string]any{"session_id": "s1", "kind": "replay:playback", "start_turn": true, "payload": map[string]any{
		"type": "llm:content:delta", "after_run_log_seq": float64(0), "payload": map[string]any{"turn_id": "replay1", "loop_name": "root", "playback_id": "play1", "content": "part"}}}
	live, err := reader.ProjectTemporary(event)
	if err != nil || len(live) != 2 || live[0]["type"] != "loop:turn" {
		t.Fatalf("live=%v err=%v", live, err)
	}
	if err := os.WriteFile(path, []byte(`{"kind":"message","id":"replay1","log_seq":1,"message":{"role":"assistant","content":"complete"}}
`), 0600); err != nil {
		t.Fatal(err)
	}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(records)
	if len(turns) != 1 || turns[0].TurnID != live[0]["payload"].(map[string]any)["turn_id"] {
		t.Fatalf("live=%v turns=%v", live, turns)
	}
	if late, err := reader.ProjectTemporary(event); err != nil || len(late) != 0 {
		t.Fatalf("late overlay=%v err=%v", late, err)
	}
	wire := event["payload"].(map[string]any)
	wire["type"] = "replay:end"
	if end, err := reader.ProjectTemporary(event); err != nil || len(end) != 1 || end[0]["type"] != "replay:end" {
		t.Fatalf("end=%v err=%v", end, err)
	}
	file, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	_, _ = file.WriteString(`{"kind":"run_start","log_seq":2,"run_id":"real-run","run_spec":{}}
`)
	_ = file.Close()
	if _, err := reader.Read(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if end, err := reader.ProjectTemporary(event); err != nil || len(end) != 0 {
		t.Fatalf("old replay affected new run: %v %v", end, err)
	}
}

func TestRunnerStreamPresentationMatchesFixtureAndREST(t *testing.T) {
	fixturePath := "../runner/testdata/stream_presentation.json"
	data, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Deltas  []map[string]any `json:"deltas"`
		Wire    []map[string]any `json:"wire"`
		Message json.RawMessage  `json:"message"`
		Turn    map[string]any   `json:"turn"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root, path := replayFile(t, `{"kind":"step_start","log_seq":1,"run_id":"r1","turn_id":"turn1","step_index":0}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	if _, err := reader.Read(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	var wire []map[string]any
	for index, delta := range fixture.Deltas {
		events, err := reader.ProjectTemporary(map[string]any{"session_id": "s1", "kind": "llm_delta", "step_log_seq": float64(1), "delta_seq": float64(index + 1), "start_step": index == 0, "payload": delta})
		if err != nil {
			t.Fatal(err)
		}
		wire = append(wire, events...)
	}
	if !reflect.DeepEqual(wire, fixture.Wire) {
		t.Fatalf("temporary R5 wire=%v expected=%v", wire, fixture.Wire)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	record, err := json.Marshal(sessions.Entry{Kind: "message", LogSeq: 2, ID: "turn1", LoopName: "root", Message: fixture.Message})
	if err == nil {
		_, err = file.Write(append(record, '\n'))
	}
	file.Close()
	if err != nil {
		t.Fatal(err)
	}
	records, err := reader.Read(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(records)
	if len(turns) != 1 {
		t.Fatalf("durable turns=%v", turns)
	}
	turn := turns[0]
	sameWire := func(left, right any) bool {
		leftJSON, _ := json.Marshal(left)
		rightJSON, _ := json.Marshal(right)
		return string(leftJSON) == string(rightJSON)
	}
	history, err := sessions.ReadRootHistoryAt(root, "s1")
	if err != nil {
		t.Fatal(err)
	}
	projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	rest, err := projector.ProjectHistorySnapshot(context.Background(), snapshotFromEntries(history.Entries), false)
	if err != nil || !sameWire(rest, turns) {
		t.Fatalf("R5/REST mismatch: error=%v REST=%+v R5=%+v", err, rest, turns)
	}
	encoded, err := json.Marshal(turn)
	if err != nil {
		t.Fatal(err)
	}
	var actual map[string]any
	if err = json.Unmarshal(encoded, &actual); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("BLADE_UPDATE_STREAM_PRESENTATION") == "1" {
		var shared map[string]any
		if err := json.Unmarshal(data, &shared); err != nil {
			t.Fatal(err)
		}
		shared["turn"] = actual
		data, _ = json.MarshalIndent(shared, "", "  ")
		if err := os.WriteFile(fixturePath, append(data, '\n'), 0600); err != nil {
			t.Fatal(err)
		}
	} else if !reflect.DeepEqual(actual, fixture.Turn) {
		t.Fatalf("shared SDK snapshot differs from actual Go REST/R5 output: %s", encoded)
	}
	for _, delta := range fixture.Deltas {
		events, err := reader.ProjectTemporary(map[string]any{"session_id": "s1", "kind": "llm_delta", "step_log_seq": float64(1), "payload": delta})
		if err != nil || len(events) != 0 {
			t.Fatalf("late overlay replaced authoritative snapshot: events=%v error=%v", events, err)
		}
	}
}

func TestRunnerFileNotificationFollowsToolSnapshot(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"message","id":"a1","log_seq":1,"loop_name":"root","message":{"role":"assistant","content":"write","tool_calls":[{"id":"call","type":"function","function":{"name":"Write","arguments":"{}"}}]}}
{"kind":"message","id":"t1","parent_id":"a1","log_seq":2,"loop_name":"root","message":{"role":"tool","tool_call_id":"call","name":"Write","content":"written","_workspace_changed":true,"_changed_paths":["docs/file.txt"]}}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	seenSnapshot, seenNotification := false, false
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] == "turn:snapshot" {
				turn := event["payload"].(map[string]any)["turn"].(projections.TurnProjection)
				seenSnapshot = len(turn.ToolCalls) == 1 && turn.ToolCalls[0].Result == "written"
			}
			if event["type"] != "log:notification" {
				continue
			}
			notification := event["payload"].(map[string]any)["event"].(map[string]any)
			if notification["type"] == "workspace:changed" {
				payload := notification["payload"].(map[string]any)
				if !seenSnapshot || seenNotification || payload["tool_call_id"] != "call" || payload["function"].(map[string]any)["name"] != "Write" || !reflect.DeepEqual(payload["paths"], []any{"docs/file.txt"}) || payload["workspace_change"] != nil {
					t.Fatalf("invalid file notification ordering/shape: snapshot=%v payload=%v", seenSnapshot, payload)
				}
				seenNotification = true
			}
		}
	}
	if !seenNotification {
		t.Fatal("file mutation did not refresh the client")
	}
}

// A tool result mutates the assistant turn created by an earlier record. A new
// reader resuming between the two must still receive the updated snapshot,
// otherwise the stream disagrees with REST history.
func TestRunnerLogFreshResumeKeepsMutatedSnapshot(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"message","id":"a1","log_seq":1,"loop_name":"root","message":{"role":"assistant","content":"write","tool_calls":[{"id":"call","type":"function","function":{"name":"Write","arguments":"{}"}}]}}
{"kind":"message","id":"t1","parent_id":"a1","log_seq":2,"loop_name":"root","message":{"role":"tool","tool_call_id":"call","name":"Write","content":"written"}}
`)
	records, err := (&RunnerLogReader{Workspace: root, SessionID: "s1"}).Read(context.Background(), 1)
	if err != nil || len(records) != 1 || records[0]["log_seq"] != uint64(2) {
		t.Fatalf("records=%v err=%v", records, err)
	}
	turns := replayTurns(records)
	if len(turns) != 1 || turns[0].TurnID != "a1" || len(turns[0].ToolCalls) != 1 || turns[0].ToolCalls[0].Result != "written" {
		t.Fatalf("cursor lost the updated snapshot: %#v", turns)
	}
}

// The same rule applies to a live batch that holds both the turn and the tool
// result that changes it.
func TestRunnerLogLiveBatchKeepsSnapshotPastCursor(t *testing.T) {
	root, path := replayFile(t, `{"kind":"message","id":"u1","log_seq":1,"loop_name":"root","message":{"role":"user","content":"go"}}
`)
	reader := &RunnerLogReader{Workspace: root, SessionID: "s1"}
	if _, err := reader.Read(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = file.WriteString(`{"kind":"message","id":"a1","parent_id":"u1","log_seq":2,"loop_name":"root","message":{"role":"assistant","content":"write","tool_calls":[{"id":"call","type":"function","function":{"name":"Write","arguments":"{}"}}]}}
{"kind":"message","id":"t1","parent_id":"a1","log_seq":3,"loop_name":"root","message":{"role":"tool","tool_call_id":"call","name":"Write","content":"written"}}
`)
	_ = file.Close()
	records, err := reader.Read(context.Background(), 2)
	if err != nil || len(records) != 1 || records[0]["log_seq"] != uint64(3) {
		t.Fatalf("records=%v err=%v", records, err)
	}
	turns := replayTurns(records)
	if len(turns) != 1 || turns[0].TurnID != "a1" || len(turns[0].ToolCalls) != 1 || turns[0].ToolCalls[0].Result != "written" {
		t.Fatalf("live batch lost the updated snapshot: %#v", turns)
	}
}

func TestPreparationReplayRestoresThenClearsOnlyItsOwnRun(t *testing.T) {
	issue := sessions.PreparationIssue("request-one", "run-one", sessions.SandboxCapacityCode)
	raw, _ := json.Marshal(issue)
	data := fmt.Sprintf(`{"kind":"session_header","id":"s1","log_seq":1}
{"kind":"run_preparation","log_seq":2,"run_id":"run-one","client_request_id":"request-one","code":"sandbox_capacity_unavailable","preparation_error":%s}
`, raw)
	root, path := replayFile(t, data)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range records {
		for _, event := range r["events"].([]map[string]any) {
			if event["type"] == "chat:preparation" {
				found = true
			}
		}
	}
	if !found {
		t.Fatal("fresh replay lost preparation error")
	}
	history, _ := sessions.ReadRootMetadataAt(root, "s1")
	if cursor := historyClosedCursor(history.Entries); cursor != nil && cursor.AfterLogSeq >= 2 {
		t.Fatal("bootstrap skipped unresolved preparation")
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("{\"kind\":\"run_start\",\"log_seq\":3,\"run_id\":\"run-one\",\"run_spec\":{}}\n")
	_ = f.Close()
	if err != nil {
		t.Fatal(err)
	}
	records, err = reader.Read(context.Background(), 2)
	if err != nil {
		t.Fatal(err)
	}
	found = false
	for _, r := range records {
		for _, event := range r["events"].([]map[string]any) {
			if event["type"] == "chat:preparation" {
				p := event["payload"].(map[string]any)
				if p["run_id"] == "run-one" && p["preparation_error"] == nil {
					found = true
				}
			}
		}
	}
	if !found {
		t.Fatal("admission did not clear preparation error")
	}
}

func TestRunnerProjectionKeepsRunControlsWithoutFrozenSpec(t *testing.T) {
	large := strings.Repeat("frozen prompt and schema ", 8000)
	spec := fmt.Sprintf(`{"start_reason":"user","mode":"executing","model":"m","headless":true,"subagent":true,"tools":[%[1]q],"tool_specs":[%[1]q],"system_prompt":%[1]q}`, large)
	manual := strings.Replace(spec, `"start_reason":"user"`, `"start_reason":"manual-compaction"`, 1)
	root, _ := replayFile(t, fmt.Sprintf(`{"kind":"run_start","log_seq":1,"run_id":"r","run_spec":%s,"run_spec_fields":{"provider":"sidecar"}}
{"kind":"message","log_seq":2,"id":"u","message":{"role":"user","content":"hello"}}
{"kind":"run_end","log_seq":3,"run_id":"r","status":"completed"}
{"kind":"run_start","log_seq":4,"run_id":"c","run_spec":%s}
{"kind":"compaction","log_seq":5,"data":{"phase":"end","compaction_id":"c"}}
{"kind":"run_end","log_seq":6,"run_id":"c","status":"completed","compaction_run":true}
`, spec, manual))
	raw, err := sessions.ReadRootMetadataAt(root, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, statusOnly := range []bool{true, false} {
		ctx := context.Background()
		reader := RunnerLogReader{Workspace: root, SessionID: "s1", StatusOnly: statusOnly}
		if _, err := reader.Refresh(); err != nil {
			t.Fatal(err)
		}
		original := reader
		original.entries = raw.Entries
		for _, i := range []int{0, 3} {
			got := reader.entries[i]
			want := raw.Entries[i]
			if len(got.Extra["run_spec"]) > 256 || sessions.BusinessRunStatus(got) != sessions.BusinessRunStatus(want) ||
				sessions.IsCompactionRunControl(got) != sessions.IsCompactionRunControl(want) ||
				string(got.Extra["run_spec_fields"]) != string(want.Extra["run_spec_fields"]) {
				t.Fatalf("run controls at %d: %s", i, got.Extra["run_spec"])
			}
		}
		got, err := reader.ReadCached(ctx, 0)
		want, oldErr := original.ReadCached(ctx, 0)
		if err != nil || oldErr != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("statusOnly=%v frames differ: %v %v", statusOnly, err, oldErr)
		}
		if !reflect.DeepEqual(historyClosedCursor(reader.entries), historyClosedCursor(original.entries)) {
			t.Fatal("log cursor changed")
		}
		if !statusOnly {
			gotTurns := reader.projections[readerScope{}].reducer.Turns()
			wantTurns := original.projections[readerScope{}].reducer.Turns()
			if !reflect.DeepEqual(gotTurns, wantTurns) {
				t.Fatal("turn projection changed")
			}
		}
	}
}

func TestRunnerTerminalTimingDoesNotReplayRoundBodies(t *testing.T) {
	root, path := replayFile(t, `{"kind":"run_start","run_id":"r1","log_seq":1,"timestamp":"2026-11-26T01:00:00Z","run_spec":{}}
`)
	reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
	cursor := uint64(1)
	if _, err := reader.Read(t.Context(), 0); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	parent := ""
	for i := 0; i < 9; i++ {
		id := fmt.Sprintf("a%d", i)
		tool := fmt.Sprintf("tool%d", i)
		result := fmt.Sprintf("result%d", i)
		_, err = fmt.Fprintf(file, `{"kind":"message","id":%q,"parent_id":%q,"input_run_id":"r1","log_seq":%d,"message":{"role":"assistant","content":"call","tool_calls":[{"id":%q,"function":{"name":"Read","arguments":"{}"}}]}}`+"\n", id, parent, cursor+1, tool)
		if err != nil {
			t.Fatal(err)
		}
		_, err = fmt.Fprintf(file, `{"kind":"message","id":%q,"parent_id":%q,"log_seq":%d,"message":{"role":"tool","tool_call_id":%q,"content":%q}}`+"\n", result, id, cursor+2, tool, strings.Repeat("x", 1<<20))
		if err != nil {
			t.Fatal(err)
		}
		records, err := reader.Read(t.Context(), cursor)
		if err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(records)
		if err != nil || len(data) < 1<<20 || len(data) > 8<<20 {
			t.Fatalf("step %d: %d bytes, %v", i, len(data), err)
		}
		cursor += 2
		parent = result
	}
	// The final reply and terminal record can be read in the same poll.
	_, err = fmt.Fprintf(file, `{"kind":"message","id":"final","parent_id":%q,"input_run_id":"r1","log_seq":%d,"message":{"role":"assistant","content":"final result"}}`+"\n", parent, cursor+1)
	if err != nil {
		t.Fatal(err)
	}
	cursor++
	_, err = fmt.Fprintf(file, `{"kind":"run_end","log_seq":%d,"run_id":"r1","status":"completed","timestamp":"2026-11-26T01:00:08Z"}`+"\n", cursor+1)
	if err != nil {
		t.Fatal(err)
	}
	for _, source := range []*RunnerLogReader{&reader, {Workspace: root, SessionID: "s1"}} {
		records, err := source.Read(t.Context(), cursor)
		if err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(records)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("terminal record after %d: %d bytes", cursor, len(data))
		if len(records) != 1 || len(data) > 2048 || len(replayTurns(records)) != 0 || !strings.Contains(string(data), `"duration_ms":8000`) {
			t.Errorf("terminal record after %d: %d bytes, %d snapshots", cursor, len(data), len(replayTurns(records)))
		}
	}
}

func TestRunnerDiscardOnlyUnpersistedStep(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"step_start","log_seq":1,"turn_id":"steered","run_id":"r"}
{"kind":"step_end","log_seq":2,"turn_id":"steered","run_id":"r"}
{"kind":"step_start","log_seq":3,"turn_id":"kept","run_id":"r"}
{"kind":"message","log_seq":4,"id":"kept","message":{"role":"assistant","content":"done"}}
{"kind":"step_end","log_seq":5,"turn_id":"kept","run_id":"r"}
`)
	r := RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := r.Read(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	var removed []string
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] == "turn:discard" {
				removed = append(removed, event["payload"].(map[string]any)["turn_id"].(string))
			}
		}
	}
	if !reflect.DeepEqual(removed, []string{"steered"}) {
		t.Fatalf("discarded %v", removed)
	}
}

func TestNativeQuestionClosureUpdatesOriginalTurnLiveAndOnOlderPage(t *testing.T) {
	const paused = `{"kind":"run_start","log_seq":1,"run_id":"r1","run_spec":{}}
{"kind":"message","id":"u1","log_seq":2,"input_run_id":"r1","message":{"role":"user","content":"start"}}
{"kind":"message","id":"question","parent_id":"u1","log_seq":3,"message":{"role":"assistant","tool_calls":[{"id":"q","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}
{"kind":"message","id":"later","parent_id":"question","log_seq":4,"message":{"role":"assistant","content":"one more thing"}}
{"kind":"run_end","log_seq":5,"run_id":"r1","status":"waiting_for_input","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"q","arguments":{"questions":[{"question":"Continue?"}]}}}
`
	closures := []struct {
		name, record string
		want         projections.ToolCallStatus
	}{
		{"answer", `{"kind":"ask_user_answer","id":"answer","parent_id":"later","log_seq":6,"data":{"tool_call_id":"q","answer":"yes"}}`, projections.ToolDone},
		{"stop", `{"kind":"run_end","log_seq":6,"run_id":"r1","status":"interrupted"}`, projections.ToolCancelled},
		{"completed", `{"kind":"run_end","log_seq":6,"run_id":"r1","status":"completed"}`, projections.ToolDone},
		{"failed", `{"kind":"run_end","log_seq":6,"run_id":"r1","status":"failed"}`, projections.ToolDone},
		{"new-input", `{"kind":"run_start","log_seq":6,"run_id":"r2","run_spec":{"branch_tip":"later"}}
{"kind":"message","log_seq":7,"id":"u2","parent_id":"later","input_run_id":"r2","message":{"role":"user","content":"new input"}}
{"kind":"message","log_seq":8,"id":"a2","parent_id":"u2","message":{"role":"assistant","content":"new reply"}}`, projections.ToolDone},
	}
	for _, tc := range closures {
		t.Run(tc.name, func(t *testing.T) {
			root, path := replayFile(t, paused)
			reader := &RunnerLogReader{Workspace: root, SessionID: "s1"}
			assertQuestion := func(turns []projections.TurnProjection, want projections.ToolCallStatus) {
				t.Helper()
				for _, turn := range turns {
					if turn.TurnID == "question" && len(turn.ToolCalls) == 1 && turn.ToolCalls[0].Status == want {
						return
					}
				}
				t.Fatalf("original question missing status %q: %v", want, turns)
			}
			read := func(r *RunnerLogReader, after uint64, want projections.ToolCallStatus) {
				t.Helper()
				records, err := r.Read(t.Context(), after)
				if err != nil {
					t.Fatal(err)
				}
				assertQuestion(replayTurns(records), want)
			}
			read(reader, 0, projections.ToolAwaitingAnswer)
			f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			_, err = f.WriteString(tc.record + "\n")
			if closeErr := f.Close(); err != nil || closeErr != nil {
				t.Fatalf("append=%v close=%v", err, closeErr)
			}
			read(reader, 5, tc.want)
			read(&RunnerLogReader{Workspace: root, SessionID: "s1"}, 5, tc.want)

			fast, full, gateway := streamTurnsFixture(t, root)
			loader := NewFileHistoryLoader(root)
			loader.Projection = sessions.NewHistoryProjection(displayProjectionDB(t, "sqlite"))
			fast.loader = loader
			full.useStreamTurns(gateway)
			query := "?limit=10"
			if tc.name == "new-input" {
				query += "&before=u2"
			}
			for _, h := range []*HistoryHandler{fast, full} {
				response := readTurnsForTest(h, query, true)
				var page SessionTurnsPage
				if err := json.Unmarshal(response.Body.Bytes(), &page); response.Code != 200 || err != nil {
					t.Fatalf("page %d: %s (%v)", response.Code, response.Body, err)
				}
				assertQuestion(page.Turns, tc.want)
			}
		})
	}
}
