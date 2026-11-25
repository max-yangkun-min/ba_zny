package sessions

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestModelWindowColdReadOnlyScansTail(t *testing.T) {
	ctx := context.Background()
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	buf := bufio.NewWriter(f)
	tip := ""
	for i := 0; i < 4096; i++ {
		id := fmt.Sprintf("message-%d", i)
		body := strings.Repeat("x", 1024)
		if i == 4095 {
			// A complete long last line must be repaired without a token limit.
			body = strings.Repeat("x", 4<<20+17)
		}
		line, _ := json.Marshal(Entry{Kind: "message", ID: id, ParentID: tip, Message: marshalNoEscape(map[string]string{"role": "user", "content": body})})
		if _, err := buf.Write(line); err != nil {
			t.Fatal(err)
		}
		if i < 4095 {
			if err := buf.WriteByte('\n'); err != nil {
				t.Fatal(err)
			}
		}
		tip = id
	}
	if err := buf.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	if _, err := w.Append(ctx, Entry{Kind: "message", ID: "end", ParentID: tip, Message: json.RawMessage(`{"role":"assistant","content":"before cut"}`)}); err != nil {
		t.Fatal(err)
	}
	compaction, err := w.Append(ctx, Entry{Kind: "compaction", ID: "compact", ParentID: "end",
		Message: json.RawMessage(`{"role":"user","content":"summary"}`),
		Extra:   map[string]json.RawMessage{"data": json.RawMessage(`{"summary_range":{"start_entry_id":"message-0","end_entry_id":"end"}}`)}})
	if err != nil || compaction.LogSeq != 4098 || w.entriesLoaded || len(w.entries) != 0 {
		t.Fatalf("compaction append loaded history or failed: seq=%d loaded=%v err=%v", compaction.LogSeq, w.entriesLoaded, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	w, err = openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	start := w.JournalEnd()
	written, err := w.AppendBatch(ctx, []Entry{
		{Kind: "run_start"},
		{Kind: "message", ID: "tail", ParentID: "compact", Message: json.RawMessage(`{"role":"assistant","content":"new answer"}`)},
	})
	if err != nil || len(written) != 2 {
		t.Fatal(written, err)
	}
	window, tip, err := w.ReadModelWindow(ctx)
	if err != nil || tip != "tail" || len(window) != 4 {
		t.Fatalf("unexpected window: %d entries, tip=%q, err=%v", len(window), tip, err)
	}
	perRun, err := w.EntriesSince(ctx, start)
	if err != nil || len(perRun) != 2 || perRun[1].ID != "tail" || w.entriesLoaded || len(w.entries) != 0 {
		t.Fatalf("journal range loaded history or failed: %d entries, loaded=%v, err=%v", len(perRun), w.entriesLoaded, err)
	}

	raw, err := os.ReadFile(filepath.Join(root, windowCheckpointName))
	if err != nil {
		t.Fatal(err)
	}
	var checkpoint windowCheckpoint
	if err := json.Unmarshal(raw, &checkpoint); err != nil {
		t.Fatal(err)
	}
	f, err = w.openJournalRange(checkpoint.Offset, checkpoint.Identity)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, _, err := extendWindow(ctx, checkpoint, w.windowIDs, io.LimitReader(f, w.offset-checkpoint.Offset)); err != nil {
		t.Fatal(err)
	}
	position, err := f.Seek(0, io.SeekCurrent)
	if err != nil || position != w.offset {
		t.Fatalf("tail reader did not stop at the journal boundary: %d, %v", position, err)
	}
	tailBytes := position - checkpoint.Offset
	if tailBytes >= 1024 || w.offset <= 8<<20 {
		t.Fatalf("want a sub-KiB read from an over-8-MiB journal, got %d of %d bytes", tailBytes, w.offset)
	}
	t.Logf("cold model-window journal read: %d of %d bytes (plus %d checkpoint bytes)", tailBytes, w.offset, len(raw))
}
