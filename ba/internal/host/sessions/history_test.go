package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestReadRetainsUnknownFieldsAndSkipsBadLines(t *testing.T) {
	input := "\n {\"kind\":\"message\",\"id\":\"a\",\"message\":{\"role\":\"user\"},\"future\":{\"x\":1}} \nnot-json\n{\"kind\":\"session_header\",\"id\":\"h\"}\n"
	entries, err := ReadFrom(strings.NewReader(input))
	if err != nil || len(entries) != 2 {
		t.Fatalf("entries=%d err=%v", len(entries), err)
	}
	b, err := json.Marshal(entries[0])
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]any
	json.Unmarshal(b, &got)
	json.Unmarshal([]byte(`{"future":{"x":1},"id":"a","kind":"message","message":{"role":"user"}}`), &want)
	if !reflectJSON(got, want) {
		t.Fatalf("round trip changed entry: %s", b)
	}
}

func TestReadPreservesNullKnownFields(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","parent_id":null,"model":null,"intent":""}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(entries[0])
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]any
	json.Unmarshal(b, &got)
	json.Unmarshal([]byte(`{"intent":"","kind":"message","model":null,"parent_id":null}`), &want)
	if !reflectJSON(got, want) {
		t.Fatalf("null fields lost: %s", b)
	}
}

func TestReadPreservesNullEntryIDs(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["a",null]}` + "\n"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries=%d err=%v", len(entries), err)
	}
	if !reflect.DeepEqual(entries[0].EntryIDs, []string{"a"}) {
		t.Fatalf("valid entry_ids not retained: %#v", entries[0].EntryIDs)
	}
	b, err := json.Marshal(entries[0])
	if err != nil || !bytes.Contains(b, []byte(`["a",null]`)) {
		t.Fatalf("round trip=%s err=%v", b, err)
	}
}

func TestReadPreservesValidMixedEntryIDs(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["a",null,"b"]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"a", "b"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
	b, err := json.Marshal(entries[0])
	if err != nil || !bytes.Contains(b, []byte(`"entry_ids":["a",null,"b"]`)) {
		t.Fatalf("marshaled=%s err=%v", b, err)
	}
}

func TestReadPreservesValidIDsAroundNonFinite(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["a",NaN,"b"]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"a", "b"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
	entries[0].EntryIDs = []string{"c"}
	b, err := json.Marshal(entries[0])
	if err != nil || !bytes.Contains(b, []byte(`"entry_ids":["c"]`)) || bytes.Contains(b, []byte(`NaN`)) {
		t.Fatalf("marshaled=%s err=%v", b, err)
	}
}

func TestReadKeepsLiteralConstantLikeID(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["NaN",NaN]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"NaN"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
}

func TestReadEntryIDsOnlyTopLevelStrings(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["a",{"id":"b"},["c"],NaN]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"a"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
}

func TestReadDoesNotExtractIDsFromNonArray(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":{"victim":NaN}}` + "\n"))
	if err != nil || len(entries) != 1 || entries[0].EntryIDs != nil {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
	if _, err := json.Marshal(entries[0]); err != nil {
		t.Fatalf("marshal err=%v", err)
	}
}

func TestReadMixedEntryIDsWithHugeNumber(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":["a",1e999,"b"]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"a", "b"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
}

func TestReadNestedNonFiniteEntryIDIsSerializable(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":[{"future":NaN},"a"]}` + "\n"))
	if err != nil || len(entries) != 1 || !reflect.DeepEqual(entries[0].EntryIDs, []string{"a"}) {
		t.Fatalf("entry_ids=%#v err=%v", entries[0].EntryIDs, err)
	}
	if _, err := json.Marshal(entries[0]); err != nil {
		t.Fatalf("marshal err=%v", err)
	}
}

func TestReadRejectsNormalizedNonObjectArray(t *testing.T) {
	if _, err := ReadFrom(strings.NewReader(`[NaN]` + "\n")); err == nil {
		t.Fatal("array accepted")
	}
}

func TestReadAcceptsPythonNonFiniteConstants(t *testing.T) {
	input := `{"kind":"message","future":{"nan":NaN,"positive":Infinity,"negative":-Infinity}}` + "\n"
	entries, err := ReadFrom(strings.NewReader(input))
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries=%d err=%v", len(entries), err)
	}
	b, err := json.Marshal(entries[0])
	if err != nil || !bytes.Contains(b, []byte(`"nan":"NaN"`)) || !bytes.Contains(b, []byte(`"positive":"Infinity"`)) || !bytes.Contains(b, []byte(`"negative":"-Infinity"`)) {
		t.Fatalf("round trip=%s err=%v", b, err)
	}
}

func TestReadPreservesNonFiniteMessageRaw(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","message":{"value":NaN}}` + "\n"))
	if err != nil || len(entries) != 1 || !bytes.Contains(entries[0].Message, []byte(`NaN`)) {
		t.Fatalf("message=%s entries=%d err=%v", entries[0].Message, len(entries), err)
	}
}

func TestReadNonFiniteEntryIDsStayRaw(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"mark_deprecated","entry_ids":[NaN]}` + "\n"))
	if err != nil || len(entries) != 1 || entries[0].EntryIDs != nil || !bytes.Contains(entries[0].Extra["entry_ids"], []byte(`NaN`)) {
		t.Fatalf("entry_ids=%#v extra=%s err=%v", entries[0].EntryIDs, entries[0].Extra["entry_ids"], err)
	}
}

func TestReadNonFiniteStringFieldsStayRaw(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","parent_id":NaN}` + "\n"))
	if err != nil || len(entries) != 1 || entries[0].ParentID != "" || !bytes.Equal(entries[0].Extra["parent_id"], []byte(`NaN`)) {
		t.Fatalf("parent_id=%q extra=%s err=%v", entries[0].ParentID, entries[0].Extra["parent_id"], err)
	}
}

func TestMarshalHonorsEditedNonFiniteMessage(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","message":{"value":NaN}}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	entries[0].Message = json.RawMessage(`{"value":1}`)
	b, err := json.Marshal(entries[0])
	if err != nil || !bytes.Contains(b, []byte(`"value":1`)) || bytes.Contains(b, []byte(`NaN`)) {
		t.Fatalf("marshaled=%s err=%v", b, err)
	}
}

func TestMarshalRejectsNonFiniteIDs(t *testing.T) {
	for _, input := range []string{
		`{"kind":"message","id":NaN}`,
		`{"kind":"message","parent_id":NaN}`,
		`{"kind":"rewind","target_id":Infinity}`,
		`{"kind":"mark_deprecated","entry_ids":[NaN]}`,
	} {
		entries, err := ReadFrom(strings.NewReader(input + "\n"))
		if err != nil || len(entries) != 1 {
			t.Fatalf("input=%s entries=%d err=%v", input, len(entries), err)
		}
		if _, err := json.Marshal(entries[0]); !errors.Is(err, ErrNonFinite) {
			t.Fatalf("input=%s marshal err=%v", input, err)
		}
	}
}

func TestReadNonFiniteNormalizationDoesNotTouchStrings(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","text":"NaN"}` + "\n"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries=%d err=%v", len(entries), err)
	}
}

func TestReadRejectsNonFiniteObjectKey(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{NaN:1}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("invalid object key was accepted: %d entries", len(entries))
	}
}

func TestReadRejectsTopLevelNonFinite(t *testing.T) {
	for _, token := range []string{"NaN", "Infinity", "-Infinity"} {
		if _, err := ReadFrom(strings.NewReader(token + "\n")); !errors.Is(err, ErrNonFinite) {
			t.Fatalf("token=%s err=%v", token, err)
		}
	}
}

func TestMarshalNilRemovesMessage(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"kind":"message","message":null}` + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	entries[0].Message = nil
	b, err := json.Marshal(entries[0])
	if err != nil || bytes.Contains(b, []byte(`"message":`)) {
		t.Fatalf("marshaled=%s err=%v", b, err)
	}
}

func TestReadSkipsNonFinitePrefixGarbage(t *testing.T) {
	entries, err := ReadFrom(strings.NewReader(`{"future":NaNxyz}` + "\n{" + `"kind":"message"}` + "\n"))
	if err != nil || len(entries) != 1 || entries[0].Kind != "message" {
		t.Fatalf("entries=%#v err=%v", entries, err)
	}
}

func TestReadSkipsMalformedNonFiniteLines(t *testing.T) {
	input := `{"future":[NaN,]}` + "\n" + `{"kind":"message"}` + "\n"
	entries, err := ReadFrom(strings.NewReader(input))
	if err != nil || len(entries) != 1 || entries[0].Kind != "message" {
		t.Fatalf("entries=%#v err=%v", entries, err)
	}
}

func TestReadRejectsInvalidUTF8AndNonObject(t *testing.T) {
	if _, err := ReadFrom(bytes.NewReader([]byte{'{', '}', '\n', 0xff})); err == nil {
		t.Fatal("invalid UTF-8 accepted")
	}
	if _, err := ReadFrom(strings.NewReader("[]\n")); err == nil {
		t.Fatal("non-object accepted")
	}
}

func TestSafePath(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := SafePath(root, "history/session.jsonl")
	if err != nil || got != filepath.Join(root, "history/session.jsonl") {
		t.Fatalf("got=%q err=%v", got, err)
	}
	for _, path := range []string{"../secret", "/tmp/secret", "history/../.."} {
		if _, err := SafePath(root, path); !errors.Is(err, ErrPathOutsideRoot) {
			t.Errorf("%q err=%v", path, err)
		}
	}
	if err := os.Symlink(filepath.Join(root, "history"), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := SafePath(root, "link/session.jsonl"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("symlink err=%v", err)
	}
}

func TestReadSafe(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, []byte(`{"kind":"session_header"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	entries, err := ReadSafe(root, "session.jsonl")
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries=%d err=%v", len(entries), err)
	}
}

func TestReadHistoryMaterializesToolResultsAndSubagents(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "tool-results", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "subagents"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "tool-results", "r.txt"), []byte("large output"), 0o600)
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"role":"tool","content":"__FILE__:r.txt"}}
`), 0o600)
	os.WriteFile(filepath.Join(root, "subagents", "agent-child.jsonl"), []byte(`{"kind":"message","id":"c","message":{"role":"user","content":"child"}}
`), 0o600)
	h, err := ReadHistory(root)
	if err != nil || len(h.Entries) != 1 || len(h.Subagents["child"]) != 1 {
		t.Fatalf("history=%+v err=%v", h, err)
	}
	var msg map[string]any
	if err := json.Unmarshal(h.Entries[0].Message, &msg); err != nil || msg["content"] != "large output" {
		t.Fatalf("message=%s err=%v", h.Entries[0].Message, err)
	}
}

func TestReadHistoryReusesRootAndMaterializesChild(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "subagents"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tool-results", "r.txt"), []byte("child output"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "subagents", "agent-child.jsonl"), []byte(`{"kind":"message","id":"c","message":{"role":"tool","content":"__FILE__:r.txt"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	entries := []Entry{{Kind: "message", ID: "root", Message: json.RawMessage(`{"role":"user","content":"root"}`)}}
	open := func(relative string) (*os.File, error) {
		if relative == "session.jsonl" {
			t.Fatal("cached root was read again")
		}
		return os.Open(filepath.Join(root, relative))
	}
	history, err := readHistoryWithOpenersWithOptions(open, func() ([]string, error) { return []string{"agent-child.jsonl"}, nil }, true, &entries)
	if err != nil || len(history.Entries) != 1 || history.Entries[0].ID != "root" || len(history.Subagents["child"]) != 1 {
		t.Fatalf("history=%+v error=%v", history, err)
	}
	var message map[string]any
	if err := json.Unmarshal(history.Subagents["child"][0].Message, &message); err != nil || message["content"] != "child output" {
		t.Fatalf("message=%v error=%v", message, err)
	}
}

func TestReadRootHistoryAtIgnoresUnreadableSubagent(t *testing.T) {
	workspace := t.TempDir()
	historyRoot := filepath.Join(workspace, "session-1", ".blade", "history")
	if err := os.MkdirAll(filepath.Join(workspace, "session-1", "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(historyRoot, "subagents"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), []byte(`{"kind":"message","id":"root"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyRoot, "subagents", "agent-broken.jsonl"), []byte{0xff}, 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := ReadRootHistoryAt(workspace, "session-1")
	if err != nil || len(root.Entries) != 1 || root.Entries[0].ID != "root" {
		t.Fatalf("root=%+v err=%v", root, err)
	}
	if len(root.Subagents) != 0 {
		t.Fatalf("root read unexpectedly loaded children: %#v", root.Subagents)
	}
	if _, err := ReadHistoryAt(workspace, "session-1"); err == nil {
		t.Fatal("full history read unexpectedly ignored malformed child")
	}
}

func TestReadHistoryMissingToolResultKeepsPlaceholder(t *testing.T) {
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"content":"__FILE__:missing.txt"}}
`), 0o600)
	h, err := ReadHistory(root)
	if err != nil || string(h.Entries[0].Message) != `{"content":"__FILE__:missing.txt"}` {
		t.Fatalf("entries=%s err=%v", h.Entries[0].Message, err)
	}
}

func TestReadHistoryRejectsToolResultSymlink(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "tool-results"), 0o755)
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"content":"__FILE__:r.txt"}}
`), 0o600)
	if err := os.Symlink("/etc/passwd", filepath.Join(root, "tool-results", "r.txt")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := ReadHistory(root); !errors.Is(err, ErrSymlink) {
		t.Fatalf("err=%v", err)
	}
}

func TestReadHistoryNormalizesToolResultNewlines(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "tool-results"), 0o755)
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"content":"__FILE__:r.txt"}}
`), 0o600)
	os.WriteFile(filepath.Join(root, "tool-results", "r.txt"), []byte("a\r\nb\rc"), 0o600)
	h, err := ReadHistory(root)
	if err != nil || !bytes.Contains(h.Entries[0].Message, []byte(`"a\nb\nc"`)) {
		t.Fatalf("message=%s err=%v", h.Entries[0].Message, err)
	}
}

func TestReadHistoryResolvesRefWithNonFiniteMessageField(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "tool-results"), 0o755)
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"content":"__FILE__:r.txt","future":NaN}}
`), 0o600)
	os.WriteFile(filepath.Join(root, "tool-results", "r.txt"), []byte("resolved"), 0o600)
	h, err := ReadHistory(root)
	if err != nil || !bytes.Contains(h.Entries[0].Message, []byte(`"content":"resolved"`)) || !bytes.Contains(h.Entries[0].Message, []byte(`"future":NaN`)) {
		t.Fatalf("message=%s err=%v", h.Entries[0].Message, err)
	}
	if _, err := json.Marshal(h.Entries[0]); err != nil {
		t.Fatalf("marshal materialized entry: %v", err)
	}
}

func TestReadHistoryUsesLastDuplicateContentField(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "tool-results"), 0o755)
	os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"content":"old","content":"__FILE__:r.txt"}}
`), 0o600)
	os.WriteFile(filepath.Join(root, "tool-results", "r.txt"), []byte("resolved"), 0o600)
	h, err := ReadHistory(root)
	if err != nil || !bytes.Contains(h.Entries[0].Message, []byte(`"content":"resolved"`)) {
		t.Fatalf("message=%s err=%v", h.Entries[0].Message, err)
	}
}

func TestHistoryStatSignature(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	if got, err := HistoryStatSignature(path); err != nil || got != "missing" {
		t.Fatalf("missing=%q", got)
	}
	if err := os.WriteFile(path, []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	want := fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixNano())
	if got, err := HistoryStatSignature(path); err != nil || got != want {
		t.Fatalf("signature=%q want=%q", got, want)
	}
}

func TestReadLegacySanitizedFixtures(t *testing.T) {
	root, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	fixtureDir := filepath.Join(root, "..", "..", "..", "..", "host", "tests", "fixtures", "prompt_context_legacy", "histories")
	files, err := filepath.Glob(filepath.Join(fixtureDir, "*.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 5 {
		t.Fatalf("expected legacy fixtures, found %d in %s", len(files), fixtureDir)
	}
	for _, path := range files {
		entries, err := Read(path)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if len(entries) == 0 {
			t.Errorf("%s is empty", path)
		}
	}
}

func reflectJSON(a, b map[string]any) bool {
	aj, _ := json.Marshal(a)
	bj, _ := json.Marshal(b)
	return string(aj) == string(bj)
}

func TestConsoleSelectionDoesNotChangeConversationBranch(t *testing.T) {
	root := t.TempDir()
	data := `{"kind":"message","id":"u","message":{"role":"user","content":"hello"}}
{"kind":"message","id":"a","parent_id":"u","message":{"role":"assistant","content":"hi"}}
{"kind":"console_selection","id":"metadata","data":{"model":"chosen"}}
`
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	h, err := ReadHistory(root)
	if err != nil {
		t.Fatal(err)
	}
	if h.ActiveBranch != "a" || *h.ActiveBranchTip() != "a" {
		t.Fatalf("metadata changed branch: %+v", h)
	}
	entries := h.ActiveBranchEntries()
	if len(entries) != 3 || entries[0].ID != "u" || entries[1].ID != "a" {
		t.Fatalf("lost conversation: %+v", entries)
	}
	if checkpointEntry(h.Entries[2], CheckpointAny) {
		t.Fatal("metadata became a checkpoint")
	}
}

func TestDisplayAndProjectionMatchLegacyDuplicateAndAliasFields(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "s1", ".blade", "history")
	for _, path := range []string{dir, filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	data := `{"Kind":"message","kind":"mark_deprecated","ID":"alias","Log_Seq":0,"entry_ids":["a"]}
{"kind":"turn_timing","kind":"message","id":"ignored","id":"a","log_seq":0,"log_seq":2}
{"kind":"run_end","kind":"run_start","Kind":"ignored","run_spec":{"start_reason":"user"},"run_spec":{"start_reason":"manual-compaction","tools":["frozen"]},"Run_Spec":{"start_reason":"user"}}
`
	if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	full, err := ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(full.Entries) != 3 {
		t.Fatalf("legacy history: %v %v", full.Entries, err)
	}
	display, err := ReadRootDisplayHistoryAt(ctx, workspace, "s1")
	for i := range full.Entries[:2] {
		full.Entries[i].physicalLine = 0 // The display reader does not track physical lines.
	}
	if err != nil || !reflect.DeepEqual(display.Entries, full.Entries[:2]) ||
		display.Entries[0].Kind != "mark_deprecated" || display.Entries[1].ID != "a" {
		t.Fatalf("display history: %v %v", display.Entries, err)
	}
	projected, _, _, _, err := ReadRootProjectionEntriesAfterAt(ctx, workspace, "s1", 0, 0, "")
	if err != nil || len(projected) != 3 {
		t.Fatalf("projection history: %v %v", projected, err)
	}
	run := projected[2]
	if string(run.Extra["run_spec"]) != `{"start_reason":"manual-compaction"}` ||
		string(run.Extra["Run_Spec"]) != string(full.Entries[2].Extra["Run_Spec"]) ||
		BusinessRunStatus(run) != BusinessRunStatus(full.Entries[2]) {
		t.Fatalf("projection controls: %v", run.Extra)
	}
}
