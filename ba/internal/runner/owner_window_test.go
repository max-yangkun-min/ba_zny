package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestAppendEndReadsFromRunStart(t *testing.T) {
	ctx := context.Background()
	workspace, root := historyFixture(t)
	path := filepath.Join(root, "session.jsonl")
	// The legacy complete line passes writer repair, but a full Entries read
	// rejects its invalid UTF-8. The current run's outcome needs no old rows.
	if err := os.WriteFile(path, []byte("{\"kind\":\"message\",\"id\":\"old\",\"message\":{\"content\":\"\xff\"}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	handle := &RunHandle{writer: w, runID: "current", runStart: w.JournalEnd()}
	start, err := sessions.RunStartEntry("current", json.RawMessage(`{"mode":"executing","model":"current"}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.AppendBatch(ctx, []sessions.Entry{start, {
		Kind: "message", ID: "reply", ParentID: "old", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","content":"the current answer"}`),
	}}); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := handle.appendEnd(cancelled, sessions.RunOutcome{Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	records, err := w.EntriesSince(ctx, handle.runStart)
	if err != nil || len(records) != 3 ||
		string(records[2].Extra["output"]) != `"the current answer"` || records[2].Model != "current" {
		t.Fatalf("unexpected run outcome: %+v, %v", records, err)
	}
	if _, err := w.Entries(); err == nil {
		t.Fatal("full history should reject the pre-run legacy record")
	}
}
