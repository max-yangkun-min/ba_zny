package sessions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestFrozenRunFieldsShareContentAndResolveExactRun(t *testing.T) {
	root := writerTestRoot(t)
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	var first Entry
	var expected map[string]any
	for i := 0; i < 30; i++ {
		spec := map[string]any{
			"tools":         []any{map[string]any{"name": "Read", "description": strings.Repeat("schema", 2000)}},
			"system_prompt": strings.Repeat("prompt", 2000), "tool_names": map[string]string{"Read": "builtin:Read"},
			"tool_intent_only": map[string]bool{"builtin:Read": true},
			"provider":         map[string]any{"model": "test"}, "plan_progress_provider": nil,
			"branch_tip": "old-branch", "model": "frozen", "client_request_id": i,
			"unknown": map[string]any{"future": true},
		}
		raw, _ := json.Marshal(spec)
		record, _ := RunStartEntry("run", raw)
		entry, err := w.Append(context.Background(), record)
		if err != nil {
			t.Fatal(err)
		}
		var overlay map[string]any
		json.Unmarshal(entry.Extra["run_spec"], &overlay)
		if len(overlay) != len(spec)-len(frozenFieldNames) || overlay["model"] != "frozen" || overlay["tool_names"] == nil {
			t.Fatal("ordinary records expanded frozen fields or lost controls")
		}
		refs, err := decodeRunSpecFields(entry)
		if err != nil || refs.Version != 1 || len(refs.Fields) != 5 {
			t.Fatalf("unexpected frozen fields: %v %v", refs, err)
		}
		if i == 0 {
			first = entry
			json.Unmarshal(raw, &expected)
		}
	}
	blobs, _ := os.ReadDir(filepath.Join(root, "run-spec-fields"))
	if len(blobs) != 5 {
		t.Fatalf("30 identical field sets produced %d files", len(blobs))
	}
	log, _ := os.Stat(filepath.Join(root, "session.jsonl"))
	if log.Size() > 30*1500 {
		t.Fatalf("journal still grows with repeated configuration: %d bytes", log.Size())
	}
	full, err := ResolveRunSpec(filepath.Dir(filepath.Dir(filepath.Dir(root))), "s1", first)
	if err != nil {
		t.Fatal(err)
	}
	var actual map[string]any
	json.Unmarshal(full, &actual)
	if !reflect.DeepEqual(actual, expected) {
		t.Fatal("exact frozen run values changed")
	}
	legacy, _ := RunStartEntry("old", json.RawMessage(`{"tools":[],"system_prompt":"inline","provider":{"model":"old"},"unknown":1}`))
	full, err = resolveRunSpec(w.root, legacy)
	if err != nil || string(full) != string(legacy.Extra["run_spec"]) {
		t.Fatalf("legacy snapshot changed: %s %v", full, err)
	}
	refs, _ := decodeRunSpecFields(first)
	legacy.Extra["run_spec"] = json.RawMessage(`{"provider":{"model":"old"}}`)
	legacy.Extra[runSpecFieldsKey], _ = json.Marshal(runSpecFields{Version: 1, Fields: map[string]string{"system_prompt": refs.Fields["system_prompt"]}})
	if full, err := resolveRunSpec(w.root, legacy); err != nil || !bytes.Contains(full, []byte(`"provider":{"model":"old"}`)) {
		t.Fatalf("version 1 snapshot with inline provider did not resolve: %v", err)
	}
	path := filepath.Join(root, "run-spec-fields", refs.Fields["tools"]+".json")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, bytes.Replace(body, []byte("Read"), []byte("Edit"), 1), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, time.Now(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	repeatSpec, _ := json.Marshal(expected)
	repeat, _ := RunStartEntry("repeat", repeatSpec)
	if _, err := w.Append(t.Context(), repeat); err == nil {
		t.Fatal("new reference accepted a corrupt file with unchanged size and mtime")
	}
	if _, err := resolveRunSpec(w.root, first); err == nil {
		t.Fatal("corrupt frozen field silently restored")
	}
	if _, err := w.Entries(); err != nil {
		t.Fatalf("unrelated metadata reads must not hydrate corrupt fields: %v", err)
	}
}

func TestFrozenRunFieldsImportChecksAllBranchesAndChildren(t *testing.T) {
	root := writerTestRoot(t)
	w, _ := openTestWriter(root, nil)
	defer w.Close()
	raw := json.RawMessage(`{"tools":[],"tool_specs":[],"system_prompt":"frozen","branch_tip":"sibling"}`)
	entry, _ := RunStartEntry("r", raw)
	entry, err := w.Append(context.Background(), entry)
	if err != nil {
		t.Fatal(err)
	}
	log, _ := json.Marshal(entry)
	_, err = w.ImportHistory(context.Background(), append(log, '\n'), map[string][]byte{"agent-child.jsonl": append(log, '\n')})
	if err != nil {
		t.Fatal(err)
	}
	refs, _ := decodeRunSpecFields(entry)
	for _, digest := range refs.Fields {
		os.Remove(filepath.Join(root, "run-spec-fields", digest+".json"))
		break
	}
	if _, err := w.ImportHistory(context.Background(), []byte("{\"kind\":\"session_header\"}\n"),
		map[string][]byte{"agent-child.jsonl": append(log, '\n')}); err == nil {
		t.Fatal("import accepted a child with a missing frozen field")
	}
	entry.Extra["run_spec_fields"] = json.RawMessage(`{"version":1,"fields":{"tools":"../../other"}}`)
	if _, err := resolveRunSpec(w.root, entry); err == nil {
		t.Fatal("resolver accepted a path instead of a digest")
	}
}

func TestPrepareVersionRejectsChangesDespiteUnchangedTip(t *testing.T) {
	root := writerTestRoot(t)
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	path := filepath.Join(root, "session.jsonl")
	original := []byte("{\"kind\":\"run_start\",\"run_id\":\"before\"}\n")
	os.WriteFile(path, original, 0600)
	sum := sha256.Sum256(original)
	version := hex.EncodeToString(sum[:])
	if err := ValidatePrepareVersion(workspace, "s1", version); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	os.WriteFile(path, bytes.ReplaceAll(original, []byte("before"), []byte("after!")), 0600)
	os.Chtimes(path, info.ModTime(), info.ModTime())
	if err := ValidatePrepareVersion(workspace, "s1", version); !errors.Is(err, ErrHistoryChanged) {
		t.Fatalf("same-size rewrite should report a prepare conflict, got %v", err)
	}
	os.WriteFile(path, append(original, []byte("{\"kind\":\"rewind_marker\"}\n")...), 0600)
	if err := ValidatePrepareVersion(workspace, "s1", version); !errors.Is(err, ErrHistoryChanged) {
		t.Fatalf("idless control append should report a prepare conflict, got %v", err)
	}
}
