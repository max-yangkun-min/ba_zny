package sessions

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestReadAnswerHistoryStreamsLargeMessagesAndPreservesBranch(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	file, err := os.Create(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	content := strings.Repeat("x", (1<<20)+1)
	parent := ""
	for i := range 24 {
		id := fmt.Sprintf("m%d", i)
		if _, err := fmt.Fprintf(file, "{\"kind\":\"message\",\"id\":%q,\"parent_id\":%q,\"message\":{\"content\":%q}}\n", id, parent, content); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	if _, err := file.WriteString(`
bad line
{"kind":"truncate","import_boundary":true}
{"kind":"ask_user_answer","id":"a","parent_id":"m23","loop_name":"child","data":{"tool_call_id":"q","answer":"yes"},"run_id":"r","resume_on_restart":true}
{"kind":"run_start","run_id":"r","run_spec":{"branch_tip":"a"}}
{"kind":"compaction","id":"sibling","parent_id":"m23","activate_branch":false}
{"kind":"rewind_marker","target_id":"a"}
{"kind":"message","id":"incomplete"}`); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := ReadAnswerHistory(context.Background(), workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if history.ActiveBranch != "a" || ImportBoundaryLogSeq(history) != 27 {
		t.Fatalf("branch=%s import boundary=%d", history.ActiveBranch, ImportBoundaryLogSeq(history))
	}
	active := history.ActiveBranchEntries()
	var ids []string
	for _, entry := range active {
		if len(entry.Message) != 0 {
			t.Fatal("streaming recovery retained a message payload")
		}
		ids = append(ids, entry.ID)
	}
	if len(ids) != 25 || !reflect.DeepEqual(ids[22:], []string{"m22", "m23", "a"}) ||
		active[24].LogSeq != 28 || string(active[24].Extra["run_id"]) != `"r"` {
		t.Fatalf("active IDs=%v", ids)
	}
}
