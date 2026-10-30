package compaction

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type limitedSummaryModel struct {
	leaves    []string
	overflows int
	fail      bool
	truncated bool
	cancel    context.CancelFunc
}

type outputLimitedSummaryModel struct {
	leaves []string
	calls  int
}

func (m *outputLimitedSummaryModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	content := req.Messages[1].(map[string]any)["content"].(string)
	text := strings.TrimPrefix(strings.Split(content, "\n</conversation>")[0], "<conversation>\n")
	if len([]rune(text)) > 1500 {
		return llm.Message{Content: "半截摘要不能被采纳", FinishReason: "length"}, nil
	}
	if !strings.HasPrefix(text, "[早期对话摘要]") {
		m.leaves = append(m.leaves, text)
	}
	return llm.Message{Content: "完整交接摘要", FinishReason: "stop"}, nil
}

func TestSummaryRecoversFromOutputTruncationWithoutAcceptingPartialText(t *testing.T) {
	text := strings.Repeat("用户目标与已完成证据🧭", 600)
	model := &outputLimitedSummaryModel{}
	summary, err := summarize(context.Background(), model, llm.Request{}, text, summaryInstructions, 200000, 0)
	if err != nil || summary != "完整交接摘要" {
		t.Fatalf("summary=%q err=%v", summary, err)
	}
	if strings.Join(model.leaves, "") != text || model.calls <= 1 || model.calls > 32 {
		t.Fatalf("source lost or retries unbounded: calls=%d", model.calls)
	}
}

func (m *limitedSummaryModel) Complete(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	raw, _ := json.Marshal(req.Messages)
	if !utf8.Valid(raw) {
		return llm.Message{}, errors.New("invalid UTF-8")
	}
	var messages []map[string]any
	_ = json.Unmarshal(raw, &messages)
	content := messages[1]["content"].(string)
	if len([]rune(content)) > 2400 {
		m.overflows++
		return llm.Message{}, llm.ErrContextLengthExceeded
	}
	text := strings.TrimPrefix(strings.Split(content, "\n</conversation>")[0], "<conversation>\n")
	if !strings.HasPrefix(text, "[早期对话摘要]") {
		if len(m.leaves) > 0 {
			if m.cancel != nil {
				m.cancel()
				return llm.Message{}, ctx.Err()
			}
			if m.fail {
				return llm.Message{}, errors.New("provider unavailable")
			}
		}
		m.leaves = append(m.leaves, text)
	}
	if req.ExtraBody["max_tokens"] != 256 || req.ExtraBody["max_completion_tokens"] != 256 || req.ExtraBody["custom"] != "keep" {
		return llm.Message{}, errors.New("split extra-body output not capped")
	}
	if req.MaxTokens == nil || *req.MaxTokens > 256 {
		return llm.Message{}, errors.New("unbounded split output")
	}
	if m.truncated {
		return llm.Message{Content: "未完成的摘要", FinishReason: "length"}, nil
	}
	return llm.Message{Content: "保留已完成工作与后续任务"}, nil
}

func TestCompactionAfterSwitchToSmallerModel(t *testing.T) {
	for _, trigger := range []string{"auto", "manual", "forced_retry"} {
		for _, outcome := range []string{"success", "failure", "cancel", "truncated"} {
			t.Run(trigger+"/"+outcome, func(t *testing.T) {
				workspace := t.TempDir()
				if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
					t.Fatal(err)
				}
				w, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer w.Close()
				old := strings.Repeat("中文任务记录🧭", 2000)
				parent := ""
				for _, entry := range []struct{ id, role, text string }{
					{"u1", "user", old}, {"a1", "assistant", "old result"}, {"u2", "user", "continue current task"},
				} {
					message, _ := json.Marshal(map[string]any{"role": entry.role, "content": entry.text})
					if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: entry.id, ParentID: parent, LoopName: "root", Message: message}); err != nil {
						t.Fatal(err)
					}
					parent = entry.id
				}
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				model := &limitedSummaryModel{fail: outcome == "failure", truncated: outcome == "truncated"}
				if outcome == "cancel" {
					model.cancel = cancel
				}
				spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "small", ContextWindow: 2048}}
				extra := map[string]any{"max_tokens": float64(10000), "max_completion_tokens": 20000, "custom": "keep"}
				tip, runErr := Run(ctx, workspace, "s1", parent, trigger, spec, serverapi.Credential{LLMExtraBody: extra}, model, w, runner.Redis{})
				if extra["max_tokens"] != float64(10000) || extra["max_completion_tokens"] != 20000 {
					t.Fatal("administrator extra-body mutated")
				}
				if model.overflows != 0 {
					t.Fatal("proactive splitting still sent an oversized summary request")
				}
				history, err := w.History()
				if err != nil {
					t.Fatal(err)
				}
				if outcome != "success" {
					if runErr == nil || tip != "" {
						t.Fatalf("failed recovery committed: tip=%s err=%v", tip, runErr)
					}
					if outcome == "cancel" && !errors.Is(runErr, context.Canceled) {
						t.Fatalf("cancel error=%v", runErr)
					}
					for _, entry := range history.Entries {
						if entry.Kind == "compaction" && len(entry.Message) > 0 {
							t.Fatal("partial summary committed")
						}
					}
					original := 0
					for _, entry := range sessions.FoldCompactionEntries(sessions.VisibleContextEntries(history.ActiveBranchEntries())) {
						if entry.ID == "u1" || entry.ID == "a1" || entry.ID == "u2" {
							original++
						}
					}
					if original != 3 {
						t.Fatal("original context lost")
					}
					return
				}
				if runErr != nil || tip == "" {
					t.Fatalf("recovery failed: tip=%s err=%v", tip, runErr)
				}
				if got := strings.Join(model.leaves, ""); got != "[user]\n"+old+"\n\n[assistant]\nold result" {
					t.Fatal("split lost or reordered source text")
				}
				entries := sessions.FoldCompactionEntries(sessions.VisibleContextEntries(history.ActiveBranchEntries()))
				if len(entries) != 2 || entries[1].ID != "u2" {
					t.Fatalf("latest user turn not retained: %+v", entries)
				}
			})
		}
	}
}
