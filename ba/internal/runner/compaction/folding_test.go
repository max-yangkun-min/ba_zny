package compaction

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func foldingFixture(t *testing.T) (string, *sessions.Writer, func(map[string]any) string) {
	t.Helper()
	root := t.TempDir()
	for _, dir := range []string{".blade/history", "workspace"} {
		if err := os.MkdirAll(filepath.Join(root, "s1", dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	w, err := sessions.OpenWriter(root, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })
	parent, sequence := "", 0
	add := func(message map[string]any) string {
		sequence++
		raw, _ := json.Marshal(message)
		id := fmt.Sprintf("entry-%d", sequence)
		if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = id
		return id
	}
	return root, w, add
}

func foldingCall(id string) map[string]any {
	return map[string]any{"id": id, "type": "function", "function": map[string]any{"name": "Bash", "arguments": "{}"}}
}

func TestFoldSingleUserLongTaskPreservesRecentThreePairs(t *testing.T) {
	for _, oversized := range []bool{false, true} {
		t.Run(fmt.Sprintf("oversized_recent_%t", oversized), func(t *testing.T) {
			root, w, add := foldingFixture(t)
			add(map[string]any{"role": "user", "content": "finish the original task"})
			parent := ""
			for i := 0; i < 450; i++ {
				id := fmt.Sprint(i)
				add(map[string]any{"role": "assistant", "content": "", "tool_calls": []any{foldingCall(id)}})
				body := strings.Repeat("x", 6000)
				if oversized && i >= 447 {
					body = strings.Repeat("y", 500000)
				}
				parent = add(map[string]any{"role": "tool", "tool_call_id": id, "content": body})
			}
			model := &summaryModel{}
			spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "400k-only", ContextWindow: 400000}, ArtifactsDir: filepath.Join(root, "artifacts"), ArtifactsDisplay: "/root/artifacts"}
			if _, err := Run(context.Background(), root, "s1", parent, "auto", spec, serverapi.Credential{}, model, w, runner.Redis{}); err != nil {
				t.Fatal(err)
			}
			if model.calls != 0 {
				t.Fatalf("deterministic folding used %d model calls", model.calls)
			}
			history, _ := w.History()
			last := history.Entries[len(history.Entries)-1]
			var data struct {
				Calls []archivedCall `json:"archived_tool_calls"`
				After int            `json:"tokens_after"`
			}
			_ = json.Unmarshal(last.Extra["data"], &data)
			want := 447
			if oversized {
				want = 450
			}
			if len(data.Calls) != want || data.After >= 300000 {
				t.Fatalf("calls=%d want=%d after=%d", len(data.Calls), want, data.After)
			}
			for _, call := range data.Calls {
				if !strings.Contains(call.ReplacementContent, call.ArchivePath) {
					t.Fatal("original is not discoverable")
				}
				path := filepath.Join(spec.ArtifactsDir, filepath.Base(filepath.Dir(call.ArchivePath)), filepath.Base(call.ArchivePath))
				if raw, err := os.ReadFile(path); err != nil || !strings.Contains(string(raw), strings.Repeat("x", 100)) && !strings.Contains(string(raw), strings.Repeat("y", 100)) {
					t.Fatalf("original missing: %v", err)
				}
			}
			// The latest result is still raw in durable history, even after emergency folding.
			if !strings.Contains(string(history.Entries[len(history.Entries)-2].Message), strings.Repeat(map[bool]string{false: "x", true: "y"}[oversized], 100)) {
				t.Fatal("raw history changed")
			}
		})
	}
}

func TestRecentBoundaryPreservesParallelAndUnfinishedBatches(t *testing.T) {
	entries := []item{{message: map[string]any{"role": "user", "content": "task"}}}
	for _, ids := range [][]string{{"old"}, {"a", "b", "c"}, {"new"}} {
		var calls []any
		for _, id := range ids {
			calls = append(calls, foldingCall(id))
		}
		entries = append(entries, item{message: map[string]any{"role": "assistant", "tool_calls": calls}})
		for _, id := range ids {
			entries = append(entries, item{message: map[string]any{"role": "tool", "tool_call_id": id}})
		}
	}
	if got := recentToolBoundary(entries); got != 3 {
		t.Fatalf("split parallel batch: %d", got)
	}
	entries[2].message["tool_call_id"] = "unrelated"
	if got := recentToolBoundary(entries); got != 1 {
		t.Fatalf("unfinished batch not protected: %d", got)
	}
	entries[2].message["tool_call_id"] = "old"
	entries = append(entries, item{message: map[string]any{"role": "assistant", "tool_calls": []any{
		foldingCall("pending1"), foldingCall("pending2"), foldingCall("pending3"),
	}}})
	if got := recentToolBoundary(entries); got != 3 {
		t.Fatalf("unfinished calls displaced completed pairs: %d", got)
	}
}

type windowSummaryModel struct {
	calls, overflows int
	sawRuntime       bool
}

func (m *windowSummaryModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	raw, _ := json.Marshal(req.Messages)
	m.sawRuntime = m.sawRuntime || strings.Contains(string(raw), "RUNTIME_MARKER")
	if len(raw)*13/40 > 400000 {
		m.overflows++
		return llm.Message{}, llm.ErrContextLengthExceeded
	}
	return llm.Message{Role: "assistant", Content: "RUNTIME_MARKER: continue the original task", FinishReason: "stop"}, nil
}

func Test400KCompactionUsesRuntimeBodyAndSplitsWithoutOldModel(t *testing.T) {
	root, w, add := foldingFixture(t)
	add(map[string]any{"role": "user", "content": "short display", "_runtime_content": "RUNTIME_MARKER " + strings.Repeat("x", 2600000)})
	add(map[string]any{"role": "assistant", "content": "progress"})
	parent := add(map[string]any{"role": "user", "content": "continue"})
	m := &windowSummaryModel{}
	if _, err := Run(context.Background(), root, "s1", parent, "auto", serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "400k-only", ContextWindow: 400000}}, serverapi.Credential{}, m, w, runner.Redis{}); err != nil {
		t.Fatal(err)
	}
	if m.overflows == 0 || !m.sawRuntime {
		t.Fatalf("runtime lost: %+v", m)
	}
	h, _ := w.History()
	visible := sessions.VisibleContextEntries(h.ActiveBranchEntries())
	if len(visible) == 0 || visible[0].Kind != "compaction" || !strings.Contains(string(visible[0].Message), "RUNTIME_MARKER") {
		t.Fatal("runtime not handed off")
	}
}

func TestCompactionSummarizesStandaloneAnswers(t *testing.T) {
	for _, kind := range []string{"ask_user_answer", "tool_result"} {
		t.Run(kind, func(t *testing.T) {
			root, w, add := foldingFixture(t)
			add(map[string]any{"role": "user", "content": strings.Repeat("x", 1000000)})
			parent := add(map[string]any{"role": "assistant", "tool_calls": []any{foldingCall("question")}})
			data, _ := json.Marshal(map[string]any{"tool_call_id": "question", "answer": "ANSWER_MARKER", "content": "ANSWER_MARKER"})
			entry, err := w.Append(context.Background(), sessions.Entry{ID: "answer", Kind: kind, ParentID: parent, LoopName: "root", Extra: map[string]json.RawMessage{"data": data}})
			if err != nil {
				t.Fatal(err)
			}
			parent = entry.ID
			for i := 0; i < 3; i++ {
				id := fmt.Sprint(i)
				call, _ := json.Marshal(map[string]any{"role": "assistant", "tool_calls": []any{foldingCall(id)}})
				entry, err = w.Append(context.Background(), sessions.Entry{ID: "call-" + id, Kind: "message", ParentID: parent, LoopName: "root", Message: call})
				if err != nil {
					t.Fatal(err)
				}
				result, _ := json.Marshal(map[string]any{"role": "tool", "tool_call_id": id, "content": "recent"})
				entry, err = w.Append(context.Background(), sessions.Entry{ID: "result-" + id, Kind: "message", ParentID: entry.ID, LoopName: "root", Message: result})
				if err != nil {
					t.Fatal(err)
				}
				parent = entry.ID
			}
			model := &summaryModel{}
			if _, err := Run(context.Background(), root, "s1", parent, "auto", serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{ContextWindow: 400000}}, serverapi.Credential{}, model, w, runner.Redis{}); err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(model.request.Messages)
			if !strings.Contains(string(raw), "ANSWER_MARKER") {
				t.Fatal("standalone answer missing from summary input")
			}
		})
	}
}

func TestCompactionUsesFinalPlanAndOriginalPrePlanningHistory(t *testing.T) {
	root, w, add := foldingFixture(t)
	parent := add(map[string]any{"role": "user", "content": "OLD_HISTORY_MARKER " + strings.Repeat("x", 1000000)})
	oldID := parent
	appendEntry := func(entry sessions.Entry) {
		entry.ParentID, entry.LoopName = parent, "root"
		if _, err := w.Append(context.Background(), entry); err != nil {
			t.Fatal(err)
		}
		parent = entry.ID
	}
	message := func(text string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{"role": "user", "content": text})
		return raw
	}
	appendEntry(sessions.Entry{ID: "enter", Kind: "planning_enter"})
	appendEntry(sessions.Entry{ID: "draft", Kind: "message", Message: message("intermediate draft")})
	data, _ := json.Marshal(map[string]any{"summary_range": map[string]any{"start_entry_id": oldID, "end_entry_id": "draft"}})
	appendEntry(sessions.Entry{ID: "internal", Kind: "compaction", Message: message("INTERIM_PLANNING_SECRET"), Extra: map[string]json.RawMessage{"data": data}})
	appendEntry(sessions.Entry{ID: "exit", Kind: "planning_exit"})
	appendEntry(sessions.Entry{ID: "plan", Kind: "planning_summary", Message: message("FINAL_PLAN_MARKER")})
	appendEntry(sessions.Entry{ID: "current", Kind: "message", Message: message("continue")})
	model := &summaryModel{}
	if _, err := Run(context.Background(), root, "s1", parent, "auto", serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{ContextWindow: 400000}}, serverapi.Credential{}, model, w, runner.Redis{}); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(model.request.Messages)
	if !strings.Contains(string(raw), "OLD_HISTORY_MARKER") || strings.Contains(string(raw), "INTERIM_PLANNING_SECRET") {
		t.Fatal("planning/compaction order differs from normal requests")
	}
	history, _ := w.History()
	visible, _ := json.Marshal(sessions.FoldCompactionEntries(sessions.FoldPlanningEntries(history.ActiveBranchEntries())))
	if !strings.Contains(string(visible), "FINAL_PLAN_MARKER") {
		t.Fatal("final plan was not retained")
	}
}
