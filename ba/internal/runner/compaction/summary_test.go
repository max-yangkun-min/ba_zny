package compaction

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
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

func TestCompactionSummaryOutputBudget(t *testing.T) {
	explicit := 16384
	for _, tc := range []struct {
		name, field string
		window      int
		configured  *int
		extra       map[string]any
		want        *int
	}{
		{name: "default-completions", field: "max_completion_tokens", window: 512000, want: new(131072)},
		{name: "default-legacy", field: "max_tokens", window: 512000, want: new(131072)},
		{name: "small-window", window: 2048, want: new(1024)},
		{name: "configured", window: 512000, configured: &explicit, want: &explicit},
		{name: "extra-override", window: 512000, extra: map[string]any{"max_tokens": 32768}},
	} {
		t.Run(tc.name, func(t *testing.T) {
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
			parent := ""
			for _, row := range []struct{ id, role string }{{"u1", "user"}, {"a1", "assistant"}, {"u2", "user"}} {
				message, _ := json.Marshal(map[string]string{"role": row.role, "content": "continue task"})
				if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: row.id, ParentID: parent, LoopName: "root", Message: message}); err != nil {
					t.Fatal(err)
				}
				parent = row.id
			}
			model := &summaryModel{}
			spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: tc.window, MaxTokens: tc.configured, MaxTokensField: tc.field}}
			_, err = Run(context.Background(), workspace, "s1", parent, "manual", spec, serverapi.Credential{LLMExtraBody: tc.extra}, model, w, runner.Redis{})
			if err != nil || model.calls != 1 {
				t.Fatalf("calls=%d err=%v", model.calls, err)
			}
			got := model.request
			if (got.MaxTokens == nil) != (tc.want == nil) || got.MaxTokens != nil && *got.MaxTokens != *tc.want {
				t.Fatalf("output budget=%v want=%v", got.MaxTokens, tc.want)
			}
			if got.MaxTokensField != tc.field {
				t.Fatalf("token field=%q want=%q", got.MaxTokensField, tc.field)
			}
			if tc.extra != nil && got.ExtraBody["max_tokens"] != 32768 {
				t.Fatal("administrator override changed")
			}
		})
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

func TestCompactionPreservesProviderErrorWhileShorteningSummary(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	for _, rel := range []string{".blade/history", "workspace"} {
		if err := os.MkdirAll(filepath.Join(workspace, "s1", rel), 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	tip := ""
	for _, row := range []struct{ id, role string }{{"u1", "user"}, {"a1", "assistant"}, {"u2", "user"}} {
		message, _ := json.Marshal(map[string]string{"role": row.role, "content": "continue task"})
		if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: row.id, ParentID: tip, LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		tip = row.id
	}
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{
				map[string]any{"message": map[string]string{"content": strings.Repeat("待整理的对话", 2000)}},
			}})
			return
		}
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = w.Write([]byte(`{"error":{"code":"insufficient_balance","message":"private account diagnostic"}}`))
	}))
	defer endpoint.Close()
	spec := serverapi.RunSpec{CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: 2048}}
	credential := serverapi.Credential{LLMAPIBase: endpoint.URL, LLMExtraBody: map[string]any{"stream": false}}
	_, err = Run(ctx, workspace, "s1", tip, "manual", spec, credential, llm.New(), writer, runner.Redis{})
	if calls.Load() != 2 || !strings.Contains(FailureMessage(err), "余额不足") {
		t.Fatalf("shortening failure: calls=%d error=%v", calls.Load(), err)
	}
	entries, err := writer.Entries()
	if err != nil {
		t.Fatal(err)
	}
	var failure struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(entries[len(entries)-1].Extra["data"], &failure); err != nil {
		t.Fatal(err)
	}
	if failure.Status != "failed" || !strings.Contains(failure.Reason, "余额不足") ||
		strings.Contains(failure.Reason, "自动重试") || strings.Contains(failure.Reason, "private") {
		t.Fatalf("unexpected compaction failure: %+v", failure)
	}
}
