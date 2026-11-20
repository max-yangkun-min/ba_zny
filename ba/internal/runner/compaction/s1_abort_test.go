package compaction

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type s1SummaryAction func(context.Context) (llm.Message, error)

func (f s1SummaryAction) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	return f(ctx)
}

func s1ArchiveFixture(t *testing.T) (string, *sessions.Writer, string, serverapi.RunSpec) {
	t.Helper()
	workspace := t.TempDir()
	for _, dir := range []string{".blade/history", "workspace"} {
		if err := os.MkdirAll(filepath.Join(workspace, "s1", dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = writer.Close() })
	parent := ""
	for i, message := range []map[string]any{
		{"role": "user", "content": strings.Repeat("old task ", 50000)},
		{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call", "function": map[string]any{"name": "RunSkillTool", "arguments": "{}"}}}},
		{"role": "tool", "tool_call_id": "call", "content": strings.Repeat("archive body ", 2000), "_skill_origin": map[string]any{"tool_name": "report"}},
		{"role": "user", "content": "current task"},
	} {
		raw, _ := json.Marshal(message)
		id := string(rune('a' + i))
		if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: 128000}, ArtifactsDir: filepath.Join(workspace, "artifacts"), ArtifactsDisplay: "/artifacts"}
	return workspace, writer, parent, spec
}

func TestS1CompactionCancellationBeforeCommitRollsBack(t *testing.T) {
	for _, stage := range []string{"summary-error", "summary-returned"} {
		t.Run(stage, func(t *testing.T) {
			workspace, writer, parent, spec := s1ArchiveFixture(t)
			statePath := failureStatePath(workspace, "s1")
			before := []byte(`{"consecutive_failures":2,"last_failure_at":"earlier"}`)
			if err := os.WriteFile(statePath, before, 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			model := s1SummaryAction(func(context.Context) (llm.Message, error) {
				temps, _ := filepath.Glob(filepath.Join(spec.ArtifactsDir, ".tmp-*"))
				if len(temps) != 1 {
					t.Fatalf("archive not prepared before summary: %v", temps)
				}
				cancel()
				if stage == "summary-error" {
					return llm.Message{}, context.Canceled
				}
				return llm.Message{Content: "summary completed while stop arrived"}, nil
			})
			tip, err := Run(ctx, workspace, "s1", parent, "manual", spec, serverapi.Credential{}, model, writer, runner.Redis{})
			if !errors.Is(err, context.Canceled) || tip != "" {
				t.Fatalf("cancel committed summary: tip=%s err=%v", tip, err)
			}
			entries, _ := writer.Entries()
			for _, entry := range entries {
				if entry.Kind == "compaction" && len(entry.Message) > 0 {
					t.Fatal("cancel created selectable summary")
				}
			}
			files, _ := os.ReadDir(spec.ArtifactsDir)
			if len(files) != 0 {
				t.Fatalf("archive leak after cancel: %v", files)
			}
			after, err := os.ReadFile(statePath)
			if err != nil || string(after) != string(before) {
				t.Fatalf("cancel changed failure counter: %s %v", after, err)
			}
		})
	}
}

func TestS1InlineArchiveFailureNeverCreatesSuccessBranch(t *testing.T) {
	for _, stage := range []string{"cancel", "commit-error", "append-error"} {
		t.Run(stage, func(t *testing.T) {
			workspace, writer, parent, spec := s1ArchiveFixture(t)
			message := map[string]any{"role": "tool", "tool_call_id": "call", "content": strings.Repeat("result", 3000)}
			plan, _, err := prepareArchive(workspace, "s1", spec, []item{{entry: sessions.Entry{ID: "result", Kind: "message"}, message: message}}, "cmp-known", true)
			if err != nil {
				t.Fatal(err)
			}
			before, _ := writer.Entries()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var sink Writer = writer
			if stage == "cancel" {
				cancel()
			}
			if stage == "append-error" {
				sink = rejectingCompactionWriter{}
			}
			if stage == "commit-error" {
				if err := os.WriteFile(plan.finalDir, []byte("block rename"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			_, err = commitInlineArchive(ctx, parent, "cmp-known", "manual", time.Now().UTC().Format(time.RFC3339Nano), time.Now(), 10000, 200, plan, sink, failureStatePath(workspace, "s1"))
			if err == nil {
				t.Fatal("failed/cancelled archive committed")
			}
			after, _ := writer.Entries()
			if len(after) != len(before) {
				t.Fatalf("failure appended a success branch: %d != %d", len(after), len(before))
			}
			temps, _ := filepath.Glob(filepath.Join(spec.ArtifactsDir, ".tmp-*"))
			if len(temps) != 0 {
				t.Fatalf("temporary archive leak: %v", temps)
			}
			if stage != "commit-error" {
				if _, err := os.Stat(plan.finalDir); !os.IsNotExist(err) {
					t.Fatalf("failed archive still exists: %v", err)
				}
			}
		})
	}
}

func TestS1ArchiveCommitFailureNeverPublishesSuccess(t *testing.T) {
	workspace, writer, parent, spec := s1ArchiveFixture(t)
	model := s1SummaryAction(func(context.Context) (llm.Message, error) {
		dirs, err := os.ReadDir(spec.ArtifactsDir)
		if err != nil {
			t.Fatal(err)
		}
		blocked := false
		for _, dir := range dirs {
			if strings.HasPrefix(dir.Name(), ".tmp-") {
				id := strings.TrimPrefix(dir.Name(), ".tmp-")[:32]
				if err := os.WriteFile(filepath.Join(spec.ArtifactsDir, id), []byte("rename blocked"), 0600); err != nil {
					t.Fatal(err)
				}
				blocked = true
			}
		}
		if !blocked {
			t.Fatal("summary had no prepared archive")
		}
		return llm.Message{Content: "summary"}, nil
	})
	tip, err := Run(context.Background(), workspace, "s1", parent, "manual", spec, serverapi.Credential{}, model, writer, runner.Redis{})
	if err == nil || tip != "" {
		t.Fatalf("commit failure produced successful tip=%q err=%v", tip, err)
	}
	entries, _ := writer.Entries()
	failures := 0
	for _, entry := range entries {
		if entry.Kind == "compaction" {
			if len(entry.Message) > 0 {
				t.Fatal("commit failure created a selectable success branch")
			}
			var data map[string]any
			_ = json.Unmarshal(entry.Extra["data"], &data)
			if data["status"] == "streaming" {
				continue
			}
			if data["status"] != "failed" {
				t.Fatalf("failure outcome=%v", data)
			}
			failures++
		}
	}
	if failures != 1 {
		t.Fatalf("terminal failures=%d", failures)
	}
	temps, _ := filepath.Glob(filepath.Join(spec.ArtifactsDir, ".tmp-*"))
	if len(temps) != 0 {
		t.Fatalf("temporary archive leak: %v", temps)
	}
}
