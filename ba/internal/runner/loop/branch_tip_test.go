package loop

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type branchTipModel struct{ calls int }

func (m *branchTipModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

// GetRunSpec reads before StartClaim drains. Default tips follow the drained
// branch; explicit tips preserve the selection only while its node exists.
func TestRunUsesBranchTipAfterDrainingQueuedWrites(t *testing.T) {
	for _, reason := range []string{"user", "manual-compaction"} {
		for _, test := range []struct {
			name, command, tip, wantTip string
			stopped                     bool
		}{
			{name: "default_append", command: "append", wantTip: "m3"},
			{name: "explicit_ancestor_append", command: "append", tip: "user-1", wantTip: "user-1"},
			{name: "explicit_sibling_append", command: "append", tip: "sibling", wantTip: "sibling"},
			{name: "default_truncate", command: "truncate", wantTip: "user-1"},
			{name: "explicit_retained_truncate", command: "truncate", tip: "user-1", wantTip: "user-1"},
			{name: "explicit_removed_truncate", command: "truncate", tip: "m2", wantTip: "user-1", stopped: true},
			{name: "explicit_removed_sibling_truncate", command: "truncate", tip: "sibling", wantTip: "user-1", stopped: true},
			{name: "default_rewind_marker", command: "marker", wantTip: "user-1"},
			{name: "explicit_inactive_rewind_marker", command: "marker", tip: "m2", wantTip: "m2"},
			{name: "default_empty_truncate", command: "empty"},
			{name: "explicit_missing", tip: "missing", wantTip: "m2", stopped: true},
		} {
			t.Run(reason+"/"+test.name, func(t *testing.T) {
				ctx := context.Background()
				engine, queue, workspace, _ := childRunFixture(t, false)
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				inactive := false
				for _, entry := range []sessions.Entry{
					{ID: "m2", Kind: "message", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"old"}`)},
					{ID: "sibling", Kind: "message", ParentID: "user-1", LoopName: "root", ActivateBranch: &inactive,
						Message: json.RawMessage(`{"role":"assistant","content":"sibling"}`)},
				} {
					if _, err := writer.Append(ctx, entry); err != nil {
						writer.Close()
						t.Fatal(err)
					}
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				if test.command != "" {
					kind, write := "Truncate", runner.HistoryWrite{TargetID: "user-1"}
					tip := "m2"
					switch test.command {
					case "append":
						kind, write = "AppendRecord", runner.HistoryWrite{BranchTip: &tip, Record: sessions.Entry{
							ID: "m3", Kind: "message", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"queued"}`)}}
					case "marker":
						kind, write = "AppendRecord", runner.HistoryWrite{BranchTip: &tip,
							Record: sessions.Entry{Kind: "rewind_marker", TargetID: "user-1"}}
					case "empty":
						write.TargetID = ""
					}
					payload, _ := json.Marshal(write)
					if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "cmd-1", Kind: kind, Payload: payload}); err != nil {
						t.Fatal(err)
					}
				}
				input := &runner.ChatInput{StartReason: reason, BranchTip: test.tip}
				if reason == "user" {
					input.Message = json.RawMessage(`"new request"`)
				}
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start", Input: input})
				spec := engine.Server.(childServer).spec
				spec.BranchTip = "m2"
				if test.tip != "" {
					spec.BranchTip = test.tip
				}
				spec.CompactionRatio = 0.75
				spec.Raw, _ = json.Marshal(map[string]string{"session_id": "s1", "user_id": "alice", "branch_tip": spec.BranchTip, "start_reason": reason})
				engine.Server = fakeServer{spec: spec}
				model := &branchTipModel{}
				engine.Model = model
				openedTools := 0
				engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					openedTools++
					return changeTool{}, nil
				}
				runErr := engine.Run(ctx, claim)
				if test.stopped {
					if runErr == nil || !strings.Contains(runErr.Error(), "branch tip") {
						t.Errorf("missing explicit tip was not rejected: %v", runErr)
					}
					if model.calls != 0 || openedTools != 0 {
						t.Errorf("stale run executed: model=%d tools=%d", model.calls, openedTools)
					}
				} else if runErr != nil {
					t.Fatal(runErr)
				}
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				started, advanced, ended := false, false, false
				for _, entry := range history.Entries {
					if entry.Kind == "run_start" {
						started = true
						continue
					}
					if !started {
						continue
					}
					if test.stopped && entry.Kind != "run_end" {
						t.Errorf("stale run polluted history: %+v", entry)
					}
					if !advanced && (entry.Kind == "message" || entry.Kind == "compaction") {
						advanced = true
						if entry.ParentID != test.wantTip {
							t.Errorf("new %s parent=%q, want %q", entry.Kind, entry.ParentID, test.wantTip)
						}
					}
					if entry.Kind == "run_end" {
						ended = true
						if test.stopped && string(entry.Extra["status"]) != `"interrupted"` {
							t.Errorf("stale run was not interrupted: %+v", entry)
						}
						if reason == "manual-compaction" && string(entry.Extra["compaction_run"]) != "true" {
							t.Error("manual compaction changed business run status")
						}
					}
				}
				if !started || !ended || advanced == test.stopped {
					t.Errorf("unexpected run records: started=%v advanced=%v ended=%v", started, advanced, ended)
				}
				if test.stopped && history.ActiveBranch != test.wantTip {
					t.Errorf("stale run changed active branch: got %q, want %q", history.ActiveBranch, test.wantTip)
				}
				if owner, err := queue.LeaseOwner(ctx, "s1"); err != nil || owner != "" {
					t.Fatalf("run did not release lease: owner=%q err=%v", owner, err)
				}
				writer, err = sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
