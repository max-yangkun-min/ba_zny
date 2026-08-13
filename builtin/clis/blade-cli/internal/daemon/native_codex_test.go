package daemon

import (
	"strings"
	"testing"
)

func TestNativeCodexReadLoopDistinguishesNotificationsFromRequests(t *testing.T) {
	var messages []map[string]any
	sess := &nativeCodexSession{}
	sess.readLoop(strings.NewReader(
		`{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"ok"}}
{"jsonrpc":"2.0","id":7,"method":"item/commandExecution/requestApproval","params":{}}
`,
	), func(value any) {
		message, ok := value.(map[string]any)
		if ok {
			messages = append(messages, message)
		}
	})

	if len(messages) != 2 {
		t.Fatalf("got %d messages, want 2", len(messages))
	}
	if messages[0]["type"] != "native_event" {
		t.Fatalf("notification was not emitted as native_event: %#v", messages[0])
	}
	if messages[1]["type"] != "native_request" {
		t.Fatalf("request was not emitted as native_request: %#v", messages[1])
	}
}

func TestNativeReasoningTextReadsCompletedSummary(t *testing.T) {
	eventType, payload := nativeItemCompleted(map[string]any{
		"item": map[string]any{
			"type":    "reasoning",
			"summary": []any{map[string]any{"type": "summary_text", "text": "先检查当前目录。"}},
		},
	})
	if eventType != "llm:thinking:delta" {
		t.Fatalf("event type = %q, want llm:thinking:delta", eventType)
	}
	if payload["content"] != "先检查当前目录。" {
		t.Fatalf("reasoning content = %#v", payload["content"])
	}
}

func TestNativeCodexPreservesAgentPhaseAndReasoningDeltas(t *testing.T) {
	eventType, payload := nativeCodexEvent("item/agentMessage/delta", map[string]any{
		"itemId": "agent-1", "delta": "准备执行", "phase": "commentary",
	})
	if eventType != "llm:content:delta" || payload["phase"] != "commentary" {
		t.Fatalf("agent phase was lost: type=%q payload=%#v", eventType, payload)
	}

	eventType, payload = nativeCodexEvent("item/reasoning/textDelta", map[string]any{
		"itemId": "reasoning-1", "delta": "检查工作目录",
	})
	if eventType != "llm:thinking:delta" || payload["reasoning_kind"] != "raw" {
		t.Fatalf("raw reasoning was lost: type=%q payload=%#v", eventType, payload)
	}
}

func TestNativeCodexCompletedItemsRemainAuthoritative(t *testing.T) {
	eventType, payload := nativeItemCompleted(map[string]any{
		"item": map[string]any{
			"id": "file-1", "type": "fileChange", "status": "completed",
			"changes": []any{map[string]any{"path": "/tmp/a.txt", "kind": map[string]any{"type": "add"}}},
		},
	})
	if eventType != "tool:result:done" || payload["is_final_item"] != true {
		t.Fatalf("final item marker missing: type=%q payload=%#v", eventType, payload)
	}
	if _, ok := payload["provider_item"]; !ok {
		t.Fatalf("final provider item missing: %#v", payload)
	}
}

func TestNativeApprovalPolicyDefaultsToNever(t *testing.T) {
	if got := nativeApprovalPolicy(""); got != "never" {
		t.Fatalf("default approval policy = %q, want never", got)
	}
	if got := nativeApprovalPolicy("unlessTrusted"); got != "unlessTrusted" {
		t.Fatalf("explicit approval policy = %q, want unlessTrusted", got)
	}
}

func TestNativeProviderRegistrySelectsCodexAdapter(t *testing.T) {
	provider, err := nativeProviderFor("codex")
	if err != nil {
		t.Fatal(err)
	}
	if provider.ID() != "codex" || provider.Protocol() != "codex-app-server" {
		t.Fatalf("provider = %q/%q", provider.ID(), provider.Protocol())
	}
}

func TestNativeProviderRegistryIncludesCLIProviders(t *testing.T) {
	for _, runtimeID := range []string{"rt_claude", "rt_opencode", "rt_pi"} {
		provider, err := nativeProviderFor(runtimeID)
		if err != nil {
			t.Fatalf("runtime %q: %v", runtimeID, err)
		}
		if provider.ID() == "" || provider.DisplayName() == "" || provider.Protocol() == "" {
			t.Fatalf("runtime %q has incomplete provider metadata: %#v", runtimeID, provider)
		}
	}
}

func TestCLINativeThreadIDIsNotAuthoritativeUntilProviderReportsIt(t *testing.T) {
	s := &cliNativeSession{
		provider:  cliNativeProvider{id: "opencode", display: "OpenCode", mode: "opencode"},
		sessionID: "blade-session",
		threadID:  "ses-provider",
	}
	if s.ThreadIDAuthoritative() {
		t.Fatal("CLI provider thread IDs must be allowed to differ from Blade session IDs")
	}
}

func TestCLINativeEventAdapters(t *testing.T) {
	tests := []struct {
		name, mode, input, want string
	}{
		{"claude text", "claude", `{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}`, "llm:content:delta"},
		{"pi thinking", "pi", `{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"checking"}}`, "llm:thinking:delta"},
		{"opencode tool", "opencode", `{"type":"tool_use","part":{"id":"x","callID":"c","tool":"bash"}}`, "llm:tool_call:created"},
		{"opencode text", "opencode", `{"type":"text","part":{"id":"m1","text":"hello"}}`, "llm:content:delta"},
		{"opencode reasoning", "opencode", `{"type":"reasoning","part":{"id":"r1","text":"checking"}}`, "llm:thinking:delta"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got []map[string]any
			s := &cliNativeSession{provider: cliNativeProvider{mode: tt.mode, id: tt.mode, display: tt.mode}, sessionID: "s", runtimeID: "rt_" + tt.mode, sink: func(value any) { got = append(got, value.(map[string]any)) }}
			s.readLoop(strings.NewReader(tt.input + "\n"))
			if len(got) != 1 || got[0]["event_type"] != tt.want {
				t.Fatalf("events = %#v, want %q", got, tt.want)
			}
		})
	}
}

func TestOpenCodeDoesNotEndTurnAtToolStep(t *testing.T) {
	var got []map[string]any
	s := &cliNativeSession{
		provider: cliNativeProvider{mode: "opencode", id: "opencode", display: "OpenCode"},
		sink:     func(value any) { got = append(got, value.(map[string]any)) },
	}
	s.consumeOpenCode("step_finish", map[string]any{
		"part": map[string]any{"reason": "tool-calls"},
	})
	if len(got) != 0 {
		t.Fatalf("tool-calls step ended the turn: %#v", got)
	}

	s.consumeOpenCode("step_finish", map[string]any{
		"part": map[string]any{"reason": "stop"},
	})
	if len(got) != 1 || got[0]["event_type"] != "llm:response:done" {
		t.Fatalf("stop step did not end the turn: %#v", got)
	}
}

func TestOpenCodeCompletedToolEmitsResult(t *testing.T) {
	var got []map[string]any
	s := &cliNativeSession{
		provider: cliNativeProvider{mode: "opencode", id: "opencode", display: "OpenCode"},
		sink:     func(value any) { got = append(got, value.(map[string]any)) },
	}
	s.consumeOpenCode("tool_use", map[string]any{
		"part": map[string]any{
			"callID": "call-1", "tool": "write",
			"state": map[string]any{"status": "completed", "input": map[string]any{"filePath": "a.txt"}, "output": "Wrote file successfully."},
		},
	})
	if len(got) != 2 || got[0]["event_type"] != "llm:tool_call:created" || got[1]["event_type"] != "tool:result:done" {
		t.Fatalf("completed tool events = %#v", got)
	}
}

func TestCLINativeProviderReportsProviderSessionID(t *testing.T) {
	var events []map[string]any
	s := &cliNativeSession{
		provider:  cliNativeProvider{id: "claude", display: "Claude Code", mode: "claude"},
		sessionID: "blade-session",
		runtimeID: "rt_claude",
		sink:      func(value any) { events = append(events, value.(map[string]any)) },
	}
	s.readLoop(strings.NewReader(`{"type":"system","session_id":"claude-session"}` + "\n"))
	if s.ThreadID() != "claude-session" {
		t.Fatalf("thread id = %q, want provider session id", s.ThreadID())
	}
	if len(events) != 1 || events[0]["event_type"] != "native:thread" {
		t.Fatalf("provider thread event = %#v", events)
	}
	payload := events[0]["payload"].(map[string]any)
	if payload["thread_id"] != "claude-session" {
		t.Fatalf("thread payload = %#v", payload)
	}
}

func TestNativeProviderRegistryRejectsUnknownProvider(t *testing.T) {
	if _, err := nativeProviderFor("not-a-provider"); err == nil {
		t.Fatal("expected unsupported provider error")
	}
}
