package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestModelWindowGolden(t *testing.T) {
	for _, fallback := range []string{"restore_deprecated", "rewind_marker", "mark_deprecated", "fork", "duplicate_id", "failed_compaction", "corrupt", "truncate", "import"} {
		t.Run(fallback, func(t *testing.T) {
			ctx := context.Background()
			workspace := t.TempDir()
			root := filepath.Join(workspace, "session", ".blade", "history")
			if err := os.MkdirAll(root, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(filepath.Join(workspace, "session", "workspace"), 0700); err != nil {
				t.Fatal(err)
			}
			w, err := sessions.OpenWriter(workspace, "session", nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { w.Close() })
			tip := ""
			write := func(kind, id string, message json.RawMessage, extra map[string]json.RawMessage) {
				t.Helper()
				_, err := w.AppendImages(ctx, sessions.Entry{Kind: kind, ID: id, ParentID: tip, LoopName: "root",
					Message: message, Extra: extra})
				if err != nil {
					t.Fatal(err)
				}
				if id != "" {
					tip = id
				}
			}
			data := func(value string) map[string]json.RawMessage {
				return map[string]json.RawMessage{"data": json.RawMessage(value)}
			}
			message := func(id, role, content string) {
				raw, _ := json.Marshal(map[string]string{"role": role, "content": content})
				write("message", id, raw, nil)
			}
			contextEntry := func(id, key, format, revision, full, reason string) {
				raw, _ := json.Marshal(map[string]string{"role": "user", "content": id})
				state, _ := json.Marshal(map[string]string{"update_format": format, "revision": revision,
					"full_content": full, "reason": reason, "action": "published"})
				source, _ := json.Marshal(map[string]string{"kind": "test", "key": key})
				write("context", id, raw, map[string]json.RawMessage{"data": state, "source": source})
			}
			compact := func(id, end string) {
				write("compaction", id, json.RawMessage(`{"role":"user","content":"summary"}`), data(
					`{"summary_range":{"start_entry_id":"start","end_entry_id":"`+end+`"}}`))
			}
			filter := func(id string) {
				t.Helper()
				if _, err := w.Append(ctx, sessions.Entry{Kind: "model_image_filter", EntryIDs: []string{id}}); err != nil {
					t.Fatal(err)
				}
			}
			golden := func(wantDiscarded bool) {
				t.Helper()
				window, tip, err := w.ReadModelWindow(ctx)
				if err != nil {
					t.Fatal(err)
				}
				full, err := w.History()
				if err != nil {
					t.Fatal(err)
				}
				got, err := json.Marshal(modelHistory(window))
				if err != nil {
					t.Fatal(err)
				}
				want, err := json.Marshal(modelHistory(full.ActiveBranchEntries()))
				if err != nil {
					t.Fatal(err)
				}
				if tip != full.ActiveBranch || !bytes.Equal(got, want) {
					t.Fatalf("window differs from full model history (bytes %d vs %d, tip %q vs %q)", len(got), len(want), tip, full.ActiveBranch)
				}
				hasDiscarded := slices.ContainsFunc(window, func(e sessions.Entry) bool { return e.ID == "discarded" })
				if hasDiscarded != wantDiscarded {
					t.Fatalf("discarded entry present=%v, want %v", hasDiscarded, wantDiscarded)
				}
			}

			message("start", "user", "old input")
			message("discarded", "assistant", "old reply")
			contextEntry("snapshot", "primary", "snapshot", "one", "original", "")
			contextEntry("diff", "primary", "diff", "two", "updated", "")
			message("cut1", "assistant", "first boundary")
			message("keep1", "user", "first retained input")
			contextEntry("retained-ctx", "secondary", "snapshot", "one", "secondary", "")
			write("tool_result_archive", "archive1", nil, data(`{"archived_tool_calls":[{"entry_id":"retained-ctx","replacement_content":"archived context"}]}`))
			filter("retained-ctx")
			compact("compact1", "cut1")
			golden(false)

			contextEntry("rehydrated", "primary", "snapshot", "two", "updated", "rehydrated")
			contextEntry("diff2", "primary", "diff", "three", "updated again", "")
			message("cut2", "assistant", "second boundary")
			message("keep2", "user", "second retained input")
			write("message", "call", json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"tool-id","type":"function","function":{"name":"tool","arguments":"{}"}}]}`), nil)
			result, _ := json.Marshal(map[string]string{"role": "tool", "tool_call_id": "tool-id", "content": strings.Repeat("large result ", 1024)})
			write("message", "result", result, nil)
			contextEntry("extra", "third", "snapshot", "one", "extra", "")
			if _, err := w.Append(ctx, sessions.Entry{Kind: "mark_deprecated", ID: "mark", ParentID: tip, EntryIDs: []string{"keep2"}}); err != nil {
				t.Fatal(err)
			}
			tip = "mark"
			write("tool_result_archive", "archive2", nil, data(`{"superseded_context_entry_ids":["extra"]}`))
			filter("result")
			compact("compact2", "cut2")
			checkpoint := filepath.Join(root, "window-checkpoint.json")
			raw, err := os.ReadFile(checkpoint)
			if err != nil || !bytes.Contains(raw, []byte("__FILE__:")) || bytes.Contains(raw, []byte("large result ")) {
				t.Fatalf("checkpoint did not preserve the external reference: %v", err)
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			w, err = sessions.OpenWriter(workspace, "session", nil)
			if err != nil {
				t.Fatal(err)
			}
			contextEntry("rehydrated2", "primary", "snapshot", "three", "updated again", "rehydrated")
			contextEntry("diff3", "primary", "diff", "four", "new value", "")
			filter("result")
			golden(false)
			write("tool_result_archive", "archive3", nil, data(`{"archived_tool_calls":[{"entry_id":"result","replacement_content":"replaced external result"}]}`))
			golden(false)

			switch fallback {
			case "restore_deprecated", "mark_deprecated":
				_, err = w.Append(ctx, sessions.Entry{Kind: fallback, ID: "change", ParentID: tip, EntryIDs: []string{"keep2"}})
			case "rewind_marker":
				_, err = w.Append(ctx, sessions.Entry{Kind: fallback, TargetID: "keep1"})
			case "fork":
				_, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "fork", ParentID: "keep1"})
			case "duplicate_id":
				// The duplicate still points at the current tip. It shadows a
				// summarized ancestor despite that apparently linear parent.
				message("discarded", "assistant", "reused ancestor ID")
			case "failed_compaction":
				before, readErr := os.ReadFile(checkpoint)
				if readErr != nil {
					t.Fatal(readErr)
				}
				write("compaction", "failed", json.RawMessage(`{"role":"user","content":"fallback"}`),
					data(`{"fallback_applied":true,"summary_range":{"start_entry_id":"start","end_entry_id":"cut2"}}`))
				after, readErr := os.ReadFile(checkpoint)
				if readErr != nil || !bytes.Equal(before, after) {
					t.Fatal("failed summary wrote a checkpoint", readErr)
				}
			case "corrupt":
				err = os.WriteFile(checkpoint, []byte(`{"version":1}`), 0600)
			case "truncate":
				_, err = w.TruncateWithCommand(ctx, "start", "")
			case "import":
				_, err = w.ImportHistory(ctx, []byte(`{"kind":"message","id":"imported","message":{"role":"user","content":"import"}}`+"\n"), nil)
			}
			if err != nil {
				t.Fatal(err)
			}
			if fallback == "truncate" || fallback == "import" {
				if _, err := os.Stat(checkpoint); !os.IsNotExist(err) {
					t.Fatalf("old checkpoint survived %s: %v", fallback, err)
				}
				golden(false)
			} else {
				golden(true)
			}
		})
	}
}
