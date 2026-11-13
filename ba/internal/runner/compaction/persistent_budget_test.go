package compaction

import (
	"context"
	"encoding/json"
	"errors"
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

func TestPersistentBudgetBoundaries(t *testing.T) {
	for _, output := range []int{0, 65536} {
		for _, tokens := range []int{127079, 127080, 137216} {
			for _, lowUsage := range []bool{false, true} {
				t.Run(fmt.Sprintf("output_%d/input_%d/low_usage_%t", output, tokens, lowUsage), func(t *testing.T) {
					workspace := t.TempDir()
					for _, dir := range []string{".blade/history", "workspace"} {
						if err := os.MkdirAll(filepath.Join(workspace, "s1", dir), 0700); err != nil {
							t.Fatal(err)
						}
					}
					w, err := sessions.OpenWriter(workspace, "s1", nil)
					if err != nil {
						t.Fatal(err)
					}
					defer w.Close()
					messages := []item{{entry: sessions.Entry{Kind: "message", ID: "u1"}, message: map[string]any{"role": "user", "content": ""}}}
					if lowUsage {
						messages = append(messages, item{entry: sessions.Entry{Kind: "message", ID: "a1"}, message: map[string]any{"role": "assistant", "content": "done", "_usage": map[string]any{"prompt_tokens": float64(30)}}})
					}
					// Tune the ASCII payload to an exact estimate, including message envelopes.
					n := tokens * 40 / 13
					for {
						messages[0].message["content"] = strings.Repeat("x", n)
						got := roughTokens(messages)
						if got == tokens {
							break
						}
						n += tokens - got
					}
					parent := ""
					for _, it := range messages {
						raw, _ := json.Marshal(it.message)
						e := it.entry
						e.ParentID = parent
						e.LoopName = "root"
						e.Message = raw
						if _, err := w.Append(context.Background(), e); err != nil {
							t.Fatal(err)
						}
						parent = e.ID
					}
					spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: 202752}}
					if output > 0 {
						spec.Provider.MaxTokens = &output
					}
					model := &summaryModel{}
					tip, err := Run(context.Background(), workspace, "s1", parent, "auto", spec, serverapi.Credential{}, model, w, runner.Redis{})
					want := output == 65536 && tokens > 127079
					if !want {
						if !errors.Is(err, ErrSkipped) || tip != "" || model.calls != 0 {
							t.Fatalf("expected skip: tip=%s calls=%d err=%v", tip, model.calls, err)
						}
						return
					}
					if err != nil || tip == "" {
						t.Fatalf("Fit overflow must persist: tokens=%d tip=%s calls=%d err=%v", tokens, tip, model.calls, err)
					}
					history, err := w.History()
					if err != nil {
						t.Fatal(err)
					}
					if history.Entries[len(history.Entries)-1].Kind != "compaction" {
						t.Fatal("missing persistent summary")
					}
					if string(history.Entries[0].Message) == "" {
						t.Fatal("source was lost")
					}
				})
			}
		}
	}
}

func TestIdlePreflightAndCompactionShareActualRequestBudget(t *testing.T) {
	for _, fixed := range []string{"system", "tools"} {
		t.Run(fixed, func(t *testing.T) {
			workspace, w, add := foldingFixture(t)
			add(map[string]any{"role": "user", "content": strings.Repeat("x", 300000)})
			add(map[string]any{"role": "assistant", "content": "done", "_usage": map[string]int{"prompt_tokens": 30}})
			tip := add(map[string]any{"role": "user", "content": "continue"})
			spec := serverapi.RunSpec{CompactionPreference: "economical", CompactionRatio: .75, StartReason: "manual-compaction", Provider: serverapi.Provider{Model: "test", ContextWindow: 202752, MaxTokens: new(65536)}}
			if needed, err := NeedsIdle(w, tip, spec, serverapi.Credential{}); err != nil || needed {
				t.Fatalf("small frozen spec must not require compaction: needed=%t err=%v", needed, err)
			}
			build := func(entries []sessions.Entry) (llm.Request, error) {
				var messages []any
				if fixed == "system" {
					messages = append(messages, map[string]any{"role": "system", "content": strings.Repeat("s", 100000)})
				}
				for _, entry := range entries {
					var message map[string]any
					if err := json.Unmarshal(entry.Message, &message); err != nil {
						return llm.Request{}, err
					}
					messages = append(messages, message)
				}
				normalized, err := llm.NormalizeMessages(messages, llm.MessageOptions{})
				request := spec.Provider.Request(llm.Request{Messages: normalized})
				if fixed == "tools" {
					request.Tools = []any{map[string]any{"type": "function", "function": map[string]any{"name": "Read", "description": strings.Repeat("t", 100000)}}}
				}
				return request, err
			}
			model := &summaryModel{}
			before, err := w.History()
			if err != nil {
				t.Fatal(err)
			}
			if needed, err := NeedsIdle(w, tip, spec, serverapi.Credential{}, build); err != nil || !needed {
				t.Fatalf("actual fixed input was ignored: needed=%t err=%v", needed, err)
			}
			after, err := w.History()
			if err != nil {
				t.Fatal(err)
			}
			if len(after.Entries) != len(before.Entries) || model.calls != 0 {
				t.Fatal("idle preflight wrote history or called the model")
			}
			ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{RunID: "idle-shared-budget"})
			compactTip, err := RunIdle(ctx, workspace, "s1", tip, spec, serverapi.Credential{}, model, w, runner.Redis{}, build)
			if err != nil || compactTip == "" || model.calls == 0 {
				t.Fatalf("idle preflight and execution disagree: tip=%q calls=%d err=%v", compactTip, model.calls, err)
			}
			after, err = w.History()
			if err != nil {
				t.Fatal(err)
			}
			var data struct {
				ID string `json:"compaction_id"`
			}
			if err := json.Unmarshal(after.Entries[len(after.Entries)-1].Extra["data"], &data); err != nil || data.ID != "idle-shared-budget" {
				t.Fatalf("maintenance identity changed: id=%q err=%v", data.ID, err)
			}
			if needed, err := NeedsIdle(w, compactTip, spec, serverapi.Credential{}, build); err != nil || needed {
				t.Fatalf("persisted prefix still needs idle compaction: needed=%t err=%v", needed, err)
			}
		})
	}
}
