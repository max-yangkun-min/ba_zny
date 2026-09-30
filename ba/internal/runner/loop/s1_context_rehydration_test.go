package loop

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func s1FrozenContext(t *testing.T, content string) (serverapi.Atom, sessions.Entry) {
	t.Helper()
	atom := serverapi.Atom{Name: "run-context", Status: "present", InjectionPolicy: "once", Value: &serverapi.ContextValue{
		Content: content, Source: map[string]any{"kind": "run", "form": "snapshot", "key": "run", "version": 1}, Display: map[string]any{},
	}}
	records, err := contextprojection.Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(records) != 1 {
		t.Fatalf("project=%v err=%v", records, err)
	}
	return atom, records[0]
}

// Replaces the retired Python ForcedCompactionContextRehydrator assertion:
// retaining the same user-turn Context cannot move the tool/parent chain.
func TestS1FrozenContextKeepsToolChain(t *testing.T) {
	for _, archive := range []bool{false, true} {
		name := "tool-tip"
		if archive {
			name = "archive-tip"
		}
		t.Run(name, func(t *testing.T) {
			atom, record := s1FrozenContext(t, "runtime-v1")
			entries := []sessions.Entry{record,
				{Kind: "message", ID: "user", ParentID: record.ID, Message: json.RawMessage(`{"role":"user","content":"run"}`)},
				{Kind: "message", ID: "assistant", ParentID: "user", Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"call-1","type":"function","function":{"name":"Read","arguments":"{}"}}]}`)},
				{Kind: "message", ID: "tool", ParentID: "assistant", Message: json.RawMessage(`{"role":"tool","tool_call_id":"call-1","content":"very large tool result"}`)},
			}
			wantTip, wantContent := "tool", "very large tool result"
			if archive {
				entries = append(entries, sessions.Entry{Kind: "tool_result_archive", ID: "archive", ParentID: "tool", Extra: map[string]json.RawMessage{
					"data": json.RawMessage(`{"archived_tool_calls":[{"entry_id":"tool","tool_call_id":"call-1","replacement_content":"[archived tool result]"}]}`),
				}})
				wantTip, wantContent = "archive", "[archived tool result]"
			}
			history := sessions.HistoryFromEntries(entries)
			records, err := contextprojection.Project([]serverapi.Atom{atom}, history)
			if err != nil || len(records) != 0 || history.ActiveBranch != wantTip {
				t.Fatalf("records=%v tip=%s err=%v", records, history.ActiveBranch, err)
			}
			contexts, tools := 0, 0
			for _, value := range modelHistory(history.ActiveBranchEntries()) {
				message := value.(map[string]any)
				if message["_context"] == true {
					contexts++
					if !strings.Contains(message["content"].(string), "runtime-v1") {
						t.Fatal(message)
					}
				}
				if message["role"] == "tool" {
					tools++
					if message["content"] != wantContent || message["_entry_id"] != "tool" || message["tool_call_id"] != "call-1" {
						t.Fatal(message)
					}
				}
			}
			if contexts != 1 || tools != 1 {
				t.Fatalf("contexts=%d tools=%d", contexts, tools)
			}
		})
	}
}

type s1ChangingOnceServer struct {
	fakeServer
	loads int
}

func (s *s1ChangingOnceServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	s.loads++
	content := "frozen first value"
	if s.loads > 1 {
		content = "changed during the same run"
	}
	return []serverapi.Atom{{Name: "run-context", Status: "present", InjectionPolicy: "once", Value: &serverapi.ContextValue{
		Content: content, Source: map[string]any{"kind": "run", "form": "snapshot", "key": "run", "version": 1}, Display: map[string]any{},
	}}}, nil
}

// Same invariant as test_once_is_rehydrated_without_reloading_within_the_same_loop:
// a forced retry reuses the already loaded snapshot rather than refetching it.
func TestS1CompactionReusesFrozenOnceContext(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	server := &s1ChangingOnceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Provider: serverapi.Provider{Model: "model", ContextWindow: 128000},
		MaxTurns: 2, CompactionRatio: 0.75, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
	}}}
	model := &overflowThenSummaryModel{}
	engine.Server, engine.Model = server, model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "s1-once", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"new task"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if model.summaryCalls != 1 || model.chatCalls != 2 {
		t.Fatalf("summaries=%d chat=%d", model.summaryCalls, model.chatCalls)
	}
	retry, _ := json.Marshal(model.retry)
	if server.loads != 1 || !strings.Contains(string(retry), "frozen first value") || strings.Contains(string(retry), "changed during the same run") {
		t.Fatalf("context loads=%d retry=%s", server.loads, retry)
	}
}
