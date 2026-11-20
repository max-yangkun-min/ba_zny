package compaction

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestAutoCompactionUsageBaselineChronology(t *testing.T) {
	for _, tc := range []struct {
		name             string
		rewrite          string
		postRewriteUsage int
		wantCompaction   bool
	}{
		{name: "unchanged baseline", wantCompaction: true},
		{name: "compaction retains older response", rewrite: "compaction"},
		{name: "new high usage after compaction", rewrite: "compaction", postRewriteUsage: 60000, wantCompaction: true},
		{name: "new low usage after compaction", rewrite: "compaction", postRewriteUsage: 30},
		{name: "archive invalidates older response", rewrite: "tool_result_archive"},
		{name: "new high usage after archive", rewrite: "tool_result_archive", postRewriteUsage: 60000, wantCompaction: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			workspace := t.TempDir()
			for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
				if err := os.MkdirAll(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			parent := ""
			appendEntry := func(entry sessions.Entry) {
				t.Helper()
				entry.ParentID, entry.LoopName = parent, "root"
				if _, err := writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
				parent = entry.ID
			}
			appendMessage := func(id, role, content string, usage int) {
				t.Helper()
				message := map[string]any{"role": role, "content": content}
				if usage > 0 {
					message["_usage"] = map[string]int{"prompt_tokens": usage}
				}
				raw, err := json.Marshal(message)
				if err != nil {
					t.Fatal(err)
				}
				appendEntry(sessions.Entry{Kind: "message", ID: id, Message: raw})
			}
			appendMessage("u1", "user", "old task", 0)
			appendMessage("a1", "assistant", "old result", 30)
			appendMessage("u2", "user", "retained task", 0)
			appendMessage("a2", "assistant", "retained result", 60000)
			if tc.rewrite != "" {
				entry := sessions.Entry{Kind: tc.rewrite, ID: "rewrite"}
				if tc.rewrite == "compaction" {
					entry.Message = json.RawMessage(`{"role":"user","content":"<compaction-summary>Old task complete.</compaction-summary>"}`)
					entry.Extra = map[string]json.RawMessage{"data": json.RawMessage(`{"summary_range":{"start_entry_id":"u1","end_entry_id":"a1"}}`)}
				} else {
					entry.Extra = map[string]json.RawMessage{"data": json.RawMessage(`{"archived_tool_calls":[]}`)}
				}
				appendEntry(entry)
			}
			appendMessage("u3", "user", "resume task", 0)
			if tc.postRewriteUsage > 0 {
				appendMessage("a3", "assistant", "new result", tc.postRewriteUsage)
				appendMessage("u4", "user", "continue task", 0)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			history.ActiveBranch = parent
			active := history.ActiveBranchEntries()
			visible := sessions.VisibleContextEntries(active)
			var conversation []item
			for _, entry := range visible {
				var message map[string]any
				if json.Unmarshal(entry.Message, &message) == nil && message["role"] != nil {
					conversation = append(conversation, item{entry: entry, message: message})
				}
			}
			if tc.rewrite == "compaction" && (len(visible) < 4 || visible[0].ID != "rewrite" || visible[1].ID != "u2" || visible[2].ID != "a2") {
				t.Fatalf("summary must retain the older response after it: %+v", visible)
			}
			wantBefore := roughTokensWithVision(conversation, false)
			if wantBefore >= 24576 {
				t.Fatalf("small visible context must be below the auto threshold: %d", wantBefore)
			}
			if tc.rewrite == "" || tc.postRewriteUsage > 0 {
				baseline := 60000
				if tc.postRewriteUsage > 0 {
					baseline = tc.postRewriteUsage
				}
				wantBefore = max(wantBefore, baseline+roughTokensWithVision(conversation[len(conversation)-1:], false))
			}
			if got := tokensWithUsageBaseline(conversation, active, roughTokensWithVision(conversation, false), func(later []item) int { return roughTokensWithVision(later, false) }); got != wantBefore {
				t.Fatalf("chronological estimate=%d, want %d", got, wantBefore)
			}
			model := &summaryModel{}
			spec := serverapi.RunSpec{CompactionRatio: 0.75, Provider: serverapi.Provider{Model: "test", ContextWindow: 32768}}
			tip, runErr := Run(ctx, workspace, "s1", parent, "auto", spec, serverapi.Credential{}, model, writer, runner.Redis{})
			after, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if !tc.wantCompaction {
				if !errors.Is(runErr, ErrSkipped) || tip != "" || model.calls != 0 || len(after.Entries) != len(history.Entries) {
					t.Fatalf("rewrite must prevent stale-usage compaction: tip=%q calls=%d err=%v entries=%d, want %d", tip, model.calls, runErr, len(after.Entries), len(history.Entries))
				}
				return
			}
			if runErr != nil || tip == "" || model.calls != 1 || len(after.Entries) != len(history.Entries)+2 {
				t.Fatalf("valid high usage must trigger compaction: tip=%q calls=%d err=%v entries=%d", tip, model.calls, runErr, len(after.Entries))
			}
			var data struct {
				TokensBefore int `json:"tokens_before"`
			}
			if err := json.Unmarshal(after.Entries[len(after.Entries)-1].Extra["data"], &data); err != nil || data.TokensBefore != wantBefore {
				t.Fatalf("valid provider baseline was not preserved: tokens_before=%d want=%d err=%v", data.TokensBefore, wantBefore, err)
			}
		})
	}
}
