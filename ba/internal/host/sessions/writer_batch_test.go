package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestAppendBatchCommitsOrderedRecordsBeforePublishing(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	calls := 0
	writer, err := OpenWriter(workspace, "s1", nil, func(_ context.Context, entries []Entry) error {
		calls++
		durable, err := ReadRootMetadataAt(workspace, "s1")
		if err != nil || len(durable.Entries) != 2 {
			t.Fatalf("published before persistence: %+v %v", durable, err)
		}
		if entries[0].LogSeq != 1 || entries[1].LogSeq != 2 {
			t.Fatal(entries)
		}
		return errors.New("redis unavailable")
	})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	written, err := writer.AppendBatch(context.Background(), []Entry{
		{Kind: "context", ID: "ctx", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"context"}`)},
		{Kind: "message", ID: "user", ParentID: "ctx", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"input"}`)},
	})
	if err != nil || len(written) != 2 || calls != 1 {
		t.Fatalf("%+v %v calls=%d", written, err, calls)
	}
	history, err := writer.History()
	if err != nil || history.ActiveBranch != "user" || len(history.Entries) != 2 {
		t.Fatalf("%+v %v", history, err)
	}
	written[0].Message[0] = 'x'
	cached, err := writer.Entries()
	if err != nil || !json.Valid(cached[0].Message) {
		t.Fatal("caller mutated raw cache", err)
	}
}
func TestInvalidBatchLeavesNoPartialInputOrSequenceGap(t *testing.T) {
	writer, err := openTestWriter(writerTestRoot(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	_, err = writer.AppendBatch(context.Background(), []Entry{{Kind: "context", ID: "ctx"}, {Kind: "message", ID: "user", Message: json.RawMessage(`invalid`)}})
	if err == nil {
		t.Fatal("invalid batch accepted")
	}
	next, err := writer.Append(context.Background(), Entry{Kind: "message", ID: "next"})
	if err != nil || next.LogSeq != 1 {
		t.Fatalf("failed batch changed sequence: %+v %v", next, err)
	}
	history, err := writer.Entries()
	if err != nil || len(history) != 1 || history[0].ID != "next" {
		t.Fatalf("partial input persisted: %+v %v", history, err)
	}
}

func TestEntryDecodeOwnsRawFieldsAndKeepsOriginalMessageSpelling(t *testing.T) {
	source := []byte(`{"kind":"message","id":"u","message":{"role":"user","content":"before"},"extension":{"value":"before"}}`)
	var entry Entry
	if err := json.Unmarshal(source, &entry); err != nil {
		t.Fatal(err)
	}
	originalMessage := string(entry.Message)
	originalExtension := string(entry.Extra["extension"])
	for i := range source {
		source[i] = 'x'
	}
	if string(entry.Message) != originalMessage || string(entry.Extra["extension"]) != originalExtension {
		t.Fatal("decoder retained the caller's input buffer")
	}
	clone := CloneEntries([]Entry{entry})[0]
	entry.Message[0] = ' '
	entry.Extra["extension"][0] = ' '
	if string(entry.rawKnown["message"]) != originalMessage || string(clone.Message) != originalMessage || string(clone.Extra["extension"]) != originalExtension {
		t.Fatal("raw spelling or detached snapshot aliased mutable fields")
	}
}
