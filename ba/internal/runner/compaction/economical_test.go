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

func TestEconomicalCompactsAheadOnlyAtIdleBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, preference string
		idle, want       bool
	}{
		{"default_idle", "default", true, false},
		{"economical_in_flight", "economical", false, false},
		{"economical_idle", "economical", true, true},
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
			for i, role := range []string{"user", "assistant", "user", "assistant"} {
				id := []string{"u1", "a1", "u2", "a2"}[i]
				message := map[string]any{"role": role, "content": "preserve this task and result"}
				if i == 3 {
					message["_usage"] = map[string]int{"prompt_tokens": 300000}
				}
				raw, _ := json.Marshal(message)
				if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
					t.Fatal(err)
				}
				parent = id
			}
			model := &summaryModel{}
			spec := serverapi.RunSpec{CompactionPreference: tc.preference, CompactionRatio: .75, Provider: serverapi.Provider{Model: "fixture", ContextWindow: 512000}}
			var tip string
			if tc.idle {
				tip, err = RunIdle(ctx, workspace, "s1", parent, spec, serverapi.Credential{}, model, writer, runner.Redis{})
			} else {
				tip, err = Run(ctx, workspace, "s1", parent, "auto", spec, serverapi.Credential{}, model, writer, runner.Redis{})
			}
			if tc.want {
				if err != nil || tip == "" || model.calls != 1 {
					t.Fatalf("tip=%q calls=%d err=%v", tip, model.calls, err)
				}
				history, err := writer.History()
				if err != nil {
					t.Fatal(err)
				}
				last := history.Entries[len(history.Entries)-1]
				if last.Kind != "compaction" {
					t.Fatalf("missing durable compaction: %+v", last)
				}
			} else if !errors.Is(err, ErrSkipped) || model.calls != 0 {
				t.Fatalf("unexpected compaction calls=%d err=%v", model.calls, err)
			}
		})
	}
}
