package sessions

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
)

func TestControlRecordsRoundTripWithoutAdvancingBranch(t *testing.T) {
	root := writerTestRoot(t)
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	spec := json.RawMessage(`{"model":"test"}`)
	records := make([]Entry, 0, 6)
	for _, makeRecord := range []func() (Entry, error){
		func() (Entry, error) { return RunStartEntry("r1", spec) },
		func() (Entry, error) {
			return StepEntry("step_start", StepBoundary{RunID: "r1", StepIndex: 0, TurnLimit: 10, TurnID: "t1", BranchTip: "m1"})
		},
		func() (Entry, error) {
			return LoopEntry("loop_started", LoopBoundary{RunID: "r1", LoopName: "child", ParentLoopName: "root", Spec: json.RawMessage(`{"system_prompt":"p","tools":["Read"],"remaining_turns":5}`)})
		},
		func() (Entry, error) {
			return LoopEntry("loop_ended", LoopBoundary{RunID: "r1", LoopName: "child", ParentLoopName: "root"})
		},
		func() (Entry, error) {
			return StepEntry("step_end", StepBoundary{RunID: "r1", StepIndex: 0, TurnLimit: 10, TurnID: "t1", BranchTip: "m1"})
		},
		func() (Entry, error) {
			return RunEndEntry("r1", RunOutcome{Status: "completed", FinishReason: "stop", StructuredResult: json.RawMessage(`{"ok":true}`)})
		},
	} {
		entry, e := makeRecord()
		if e != nil {
			t.Fatal(e)
		}
		records = append(records, entry)
	}
	for _, entry := range records {
		if _, err = w.Append(context.Background(), entry); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	entries, err := Read(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != len(records) {
		t.Fatalf("record count %d", len(entries))
	}
	for i, entry := range entries {
		if entry.Kind != records[i].Kind || entry.LogSeq != uint64(i+1) {
			t.Fatalf("record %d: %+v", i, entry)
		}
	}
	history, err := ReadRootHistory(root)
	if err != nil {
		t.Fatal(err)
	}
	if history.ActiveBranch != "" {
		t.Fatalf("control record advanced conversation branch: %s", history.ActiveBranch)
	}
}
