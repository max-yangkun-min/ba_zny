package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func seedCheckpointCommitHistory(t *testing.T, writes runner.HistoryWrites) (string, []byte) {
	t.Helper()
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	for _, entry := range []sessions.Entry{
		{Kind: "message", ID: "target", Message: json.RawMessage(`{"role":"user","content":"keep"}`)},
		{Kind: "message", ID: "later", ParentID: "target", Message: json.RawMessage(`{"role":"assistant","content":"remove"}`)},
	} {
		if _, err := writer.Append(context.Background(), entry); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(writes.Workspace, "s1", ".blade", "history", "session.jsonl")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return path, raw
}

func checkpointMaintenanceInput(t *testing.T, in any) (string, json.RawMessage) {
	t.Helper()
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var request struct {
		SessionID string          `json:"session_id"`
		Operation string          `json:"operation"`
		Cleanup   json.RawMessage `json:"cleanup"`
	}
	if err := json.Unmarshal(raw, &request); err != nil {
		t.Fatal(err)
	}
	if request.SessionID != "s1" {
		t.Fatalf("callback session = %q", request.SessionID)
	}
	return request.Operation, request.Cleanup
}

func assertCheckpointWriterHeld(t *testing.T, workspace string, before os.FileInfo) {
	t.Helper()
	guard, err := sessions.TryHistoryGuard(workspace, "s1")
	if guard != nil {
		guard.Close()
	}
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		t.Fatalf("checkpoint callback is outside the writer lock: %v", err)
	}
	after, err := os.Stat(filepath.Join(workspace, "s1", ".blade", "history", ".session.jsonl.lock"))
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("checkpoint callback changed the writer lock inode: %v", err)
	}
}

func TestRunnerCheckpointTruncateFailureSkipsFileCleanup(t *testing.T) {
	c, writes := finalizationFixture(t)
	historyPath, before := seedCheckpointCommitHistory(t, writes)
	// These stand in for the retained callback's file snapshots: only the
	// finalize operation may prune later or replace the target snapshot.
	snapshots := map[string]string{"target": "original target", "later": "original later"}
	var operations []string
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		operation, _ := checkpointMaintenanceInput(t, in)
		operations = append(operations, operation)
		switch operation {
		case "checkpoint":
			// A nonempty directory forces the actual TruncateTo temporary-file
			// cleanup to fail before replacing session.jsonl, without a test hook.
			blocked := filepath.Join(filepath.Dir(historyPath), ".session.jsonl.truncate.tmp")
			if err := os.Mkdir(blocked, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(blocked, "keep"), []byte("occupied"), 0600); err != nil {
				t.Fatal(err)
			}
			return json.Unmarshal([]byte(`{"linear":true,"target_id":"target","result":{"id":"target","branch_tip":"target"},"cleanup":{"prune_keys":["later"],"resnapshot":true,"tip":"target"}}`), out)
		case "checkpoint-finalize":
			delete(snapshots, "later")
			snapshots["target"] = "replacement target"
			return json.Unmarshal([]byte(`{"ok":true}`), out)
		default:
			t.Fatalf("unexpected callback operation %q", operation)
			return nil
		}
	})
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, query)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/checkpoint", strings.NewReader(`{"session_id":"s1","checkpoint_id":"target","linear":true}`)))
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("truncate I/O failure: %d %s", response.Code, response.Body.String())
	}
	if !reflect.DeepEqual(operations, []string{"checkpoint"}) {
		t.Fatalf("failed truncate ran cleanup: %v", operations)
	}
	after, err := os.ReadFile(historyPath)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("failed truncate changed history: %q, %v", after, err)
	}
	if !reflect.DeepEqual(snapshots, map[string]string{"target": "original target", "later": "original later"}) {
		t.Fatalf("failed truncate changed file snapshots: %v", snapshots)
	}
}

func TestRunnerCheckpointFinalizesAfterHistoryCommit(t *testing.T) {
	for _, tc := range []struct {
		name        string
		linear      bool
		cleanupFail bool
		cleanupNack bool
	}{
		{name: "truncate", linear: true},
		{name: "append"},
		{name: "truncate_cleanup_failure", linear: true, cleanupFail: true},
		{name: "append_cleanup_failure", cleanupFail: true},
		{name: "truncate_cleanup_rejected", linear: true, cleanupFail: true, cleanupNack: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			historyPath, before := seedCheckpointCommitHistory(t, writes)
			lockInfo, err := os.Stat(filepath.Join(filepath.Dir(historyPath), ".session.jsonl.lock"))
			if err != nil {
				t.Fatal(err)
			}
			cleanup := map[string]any{"prune_keys": []any{"later"}, "resnapshot": true, "tip": "target"}
			originalResult := map[string]any{"id": "target", "position": "turn_end", "branch_tip": "target", "mode": "conversation", "linear": tc.linear, "files_restored": false, "content": "original content"}
			prepared := map[string]any{"linear": tc.linear, "target_id": "target", "result": originalResult, "cleanup": cleanup}
			if !tc.linear {
				prepared["record"] = map[string]any{"kind": "rewind_marker", "target_id": "target"}
			}
			var operations []string
			var committed []byte
			const privateFailure = "permission denied at /private/checkpoints/secret-snapshot"
			query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
				operation, cleanupRaw := checkpointMaintenanceInput(t, in)
				operations = append(operations, operation)
				assertCheckpointWriterHeld(t, c.Workspace, lockInfo)
				raw, err := os.ReadFile(historyPath)
				if err != nil {
					t.Fatal(err)
				}
				switch operation {
				case "checkpoint":
					if !bytes.Equal(before, raw) {
						t.Fatal("history changed before checkpoint preparation")
					}
					payload, err := json.Marshal(prepared)
					if err != nil {
						t.Fatal(err)
					}
					return json.Unmarshal(payload, out)
				case "checkpoint-finalize":
					if !reflect.DeepEqual(operations, []string{"checkpoint", "checkpoint-finalize"}) {
						t.Fatalf("checkpoint callback order = %v", operations)
					}
					if bytes.Equal(before, raw) {
						t.Fatal("file cleanup ran before history committed")
					}
					committed = bytes.Clone(raw)
					history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
					if err != nil {
						t.Fatal(err)
					}
					if history.ActiveBranch != "target" {
						t.Fatalf("file cleanup saw uncommitted branch: %q", history.ActiveBranch)
					}
					last := history.Entries[len(history.Entries)-1]
					if tc.linear {
						if len(history.Entries) != 2 || last.Kind != "truncate" || last.TargetID != "target" {
							t.Fatalf("file cleanup saw uncommitted truncate: %+v", history.Entries)
						}
					} else if len(history.Entries) != 3 || history.Entries[1].ID != "later" || last.Kind != "rewind_marker" || last.TargetID != "target" {
						t.Fatalf("file cleanup saw uncommitted append: %+v", history.Entries)
					}
					var gotCleanup map[string]any
					if err := json.Unmarshal(cleanupRaw, &gotCleanup); err != nil || !reflect.DeepEqual(gotCleanup, cleanup) {
						t.Fatalf("finalize cleanup = %s, err = %v", cleanupRaw, err)
					}
					if tc.cleanupNack {
						return json.Unmarshal([]byte(`{"ok":false}`), out)
					}
					if tc.cleanupFail {
						return errors.New(privateFailure)
					}
					return json.Unmarshal([]byte(`{"ok":true}`), out)
				default:
					t.Fatalf("unexpected callback operation %q", operation)
					return nil
				}
			})
			mux := http.NewServeMux()
			RegisterRunnerHistoryHandlers(mux, writes, c, query)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/checkpoint", strings.NewReader(`{"session_id":"s1","checkpoint_id":"target"}`)))
			if response.Code != http.StatusOK {
				t.Fatalf("committed checkpoint: %d %s", response.Code, response.Body.String())
			}
			if !reflect.DeepEqual(operations, []string{"checkpoint", "checkpoint-finalize"}) {
				t.Fatalf("checkpoint callbacks = %v", operations)
			}
			after, err := os.ReadFile(historyPath)
			if err != nil || !bytes.Equal(after, committed) {
				t.Fatalf("cleanup changed committed history: %q, %v", after, err)
			}
			var result map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			for key, want := range originalResult {
				if !reflect.DeepEqual(result[key], want) {
					t.Errorf("checkpoint result[%q] = %#v, want %#v", key, result[key], want)
				}
			}
			if tc.cleanupFail {
				if result["history_committed"] != true || result["file_checkpoint_cleanup_failed"] != true {
					t.Fatalf("cleanup failure does not disclose committed history: %s", response.Body.String())
				}
				warning, _ := result["warning"].(string)
				if strings.TrimSpace(warning) == "" || strings.Contains(response.Body.String(), privateFailure) || strings.Contains(response.Body.String(), "/private/") {
					t.Fatalf("cleanup failure lacks a safe warning: %s", response.Body.String())
				}
			} else if result["file_checkpoint_cleanup_failed"] == true {
				t.Fatalf("successful cleanup reported failure: %s", response.Body.String())
			}
			guard, err := sessions.TryHistoryGuard(c.Workspace, "s1")
			if err != nil {
				t.Fatalf("checkpoint handler retained writer after response: %v", err)
			}
			guard.Close()
		})
	}
}
