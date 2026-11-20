package sessions

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLockedImportConvertsRootAndChildAndPreservesHighWater(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	for i := 0; i < 10; i++ {
		if _, err := writer.Append(context.Background(), Entry{Kind: "console_selection"}); err != nil {
			t.Fatal(err)
		}
	}
	var picture bytes.Buffer
	if err := png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	raw := []byte(fmt.Sprintf(`{"kind":"message","id":"img","message":{"role":"tool","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,%s"}}]}}`+"\n", base64.StdEncoding.EncodeToString(picture.Bytes())))
	imported := append([]byte("\nnot-json\n"), raw...)
	imported = append(imported, []byte(`{"incomplete":`)...)
	receipt, err := writer.ImportHistory(context.Background(), imported, map[string][]byte{"agent-child.jsonl": raw})
	if err != nil {
		t.Fatal(err)
	}
	if receipt.LogSeq != 11 {
		t.Fatalf("high water reused: %+v", receipt)
	}
	for _, name := range []string{"session.jsonl", "subagents/agent-child.jsonl"} {
		data, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte("data:image")) || !bytes.Contains(data, []byte("/api/sessions/s1/media/")) {
			t.Fatalf("conversion missing: %s", data)
		}
	}
	data, _ := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if !bytes.HasPrefix(data, []byte("\nnot-json\n")) || bytes.Contains(data, []byte("incomplete")) {
		t.Fatalf("legacy lines/tail changed incorrectly: %s", data)
	}
	next, err := writer.Append(context.Background(), Entry{Kind: "console_selection"})
	if err != nil || next.LogSeq != 12 {
		t.Fatalf("next=%+v err=%v", next, err)
	}
	before, _ := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if _, err := ReadRootHistoryAt(workspace, "s1"); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if !bytes.Equal(before, after) {
		t.Fatal("read rewrote history")
	}
	if _, err := writer.ImportHistory(context.Background(), raw, map[string][]byte{"../escape.jsonl": raw}); err == nil {
		t.Fatal("invalid child accepted")
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	again, err := reopened.Append(context.Background(), Entry{Kind: "console_selection"})
	if err != nil || again.LogSeq != 13 {
		t.Fatalf("reopen=%+v err=%v", again, err)
	}
}

func TestModelImageFilterPreservesHistoryAndFutureImages(t *testing.T) {
	raw := `{"role":"tool","content":[{"type":"text","text":"识别结果"},{"type":"image_url","image_url":{"url":"/api/sessions/s1/media/image"}}]}`
	entries := []Entry{{Kind: "message", ID: "child", LoopName: "agent:1", Message: []byte(raw)}, {Kind: "message", ID: "root", LoopName: "root", Message: []byte(raw)}}
	filter, count := ChildImageFilter(entries)
	if count != 1 || len(filter.EntryIDs) != 1 || filter.EntryIDs[0] != "child" {
		t.Fatalf("filter=%+v count=%d", filter, count)
	}
	entries = append(entries, filter, Entry{Kind: "message", ID: "future", LoopName: "agent:1", Message: []byte(raw)})
	projected := FilterModelImages(entries)
	if !strings.Contains(string(projected[0].Message), "已移除 1") || strings.Contains(string(projected[0].Message), "image_url") {
		t.Fatalf("filtered=%s", projected[0].Message)
	}
	if string(entries[0].Message) != raw || string(projected[1].Message) != raw || string(projected[3].Message) != raw {
		t.Fatal("history/root/future image changed")
	}
	_, count = ChildImageFilter(entries)
	if count != 1 {
		t.Fatalf("must only filter future image on repeat: %d", count)
	}
}

func TestImportBoundarySurvivesTruncateAndOnlyLiveControlsCount(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "copy", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "copy", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := OpenWriter(workspace, "copy", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	archive := []byte("{\"kind\":\"session_header\",\"id\":\"source\",\"import_boundary\":true}\n" +
		"{\"kind\":\"message\",\"id\":\"input\",\"client_request_id\":\"request\",\"input_run_id\":\"old\",\"message\":{\"role\":\"user\",\"content\":\"imported\"}}\n" +
		"{\"kind\":\"truncate\",\"target_id\":\"input\",\"import_boundary\":true}\n" +
		"{\"kind\":\"run_start\",\"run_id\":\"old\",\"run_spec\":{}}\n")
	receipt, err := writer.ImportHistory(ctx, archive, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.TruncateTo(ctx, "input"); err != nil {
		t.Fatal(err)
	}
	history, err := ReadRootMetadataAt(workspace, "copy")
	if err != nil {
		t.Fatal(err)
	}
	if history.Entries[0].ID != "copy" || history.ActiveBranch != "input" {
		t.Fatalf("wrong header or branch: %+v", history)
	}
	count := 0
	for _, entry := range history.Entries {
		if isImportBoundary(entry) {
			count++
		}
		if _, ok := entry.Extra[importBoundaryKey]; ok && entry.LogSeq != receipt.LogSeq {
			t.Fatalf("foreign boundary retained: %+v", entry)
		}
	}
	if count != 1 || ImportBoundaryLogSeq(history) != receipt.LogSeq || ActiveBusinessRun(history) != nil || len(PendingQuestions(history)) != 0 {
		t.Fatalf("unexpected import boundary or live control: %+v", history)
	}
	evidence, err := ReadRequestEvidenceAt(workspace, "copy", "request")
	if err != nil || evidence.Status != "not_found" {
		t.Fatalf("imported request treated as live: %+v, %v", evidence, err)
	}
}
