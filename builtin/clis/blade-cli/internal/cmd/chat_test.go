package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	bladesocket "github.com/so2liu/blade-agent/cli/internal/socketio"
)

type fakeChatSocket struct {
	events      chan bladesocket.Event
	errors      chan error
	callEvent   string
	callPayload any
}

func (socket *fakeChatSocket) Connect(context.Context) error { return nil }
func (socket *fakeChatSocket) Call(_ context.Context, event string, payload any) (map[string]any, error) {
	socket.callEvent = event
	socket.callPayload = payload
	return map[string]any{"ok": true}, nil
}
func (socket *fakeChatSocket) Emit(string, any) error           { return nil }
func (socket *fakeChatSocket) Events() <-chan bladesocket.Event { return socket.events }
func (socket *fakeChatSocket) Errors() <-chan error             { return socket.errors }
func (socket *fakeChatSocket) Close() error                     { return nil }

func TestRenderChatResultUsesToolDescriptionAndQuestionOptions(t *testing.T) {
	result := chatResult{
		SessionID: "session-1",
		Status:    "waiting_for_input",
		Messages: []chatAIMessage{
			{
				ID:       "m1",
				LoopName: "root",
				Content:  "请选择主题。",
				ToolCalls: []historyToolCall{
					{
						ID: "tool-1",
						Function: struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						}{
							Name: "AskUserQuestion",
							Arguments: `{"description":"询问主题颜色","questions":[{"question":"选择蓝色还是绿色？",` +
								`"options":[{"label":"蓝色","description":"冷静"},{"label":"绿色"}]}]}`,
						},
					},
				},
			},
		},
	}
	output := renderChatResult(result)
	for _, expected := range []string{
		"session_id: session-1",
		"status: waiting_for_input",
		"请选择主题。",
		"tool call: 询问主题颜色",
		"选择蓝色还是绿色？",
		"- 蓝色 — 冷静",
		"- 绿色",
	} {
		if !strings.Contains(output, expected) {
			t.Fatalf("output missing %q:\n%s", expected, output)
		}
	}
}

func TestAssistantMessagesAfterUsesAggregatedHistoryBoundary(t *testing.T) {
	messages := []aggregatedHistoryEntry{
		{ID: "u1", Message: aggregatedHistoryMessage{Role: "user", Content: "first"}},
		{ID: "a1", Message: aggregatedHistoryMessage{Role: "assistant", Content: "old"}},
		{ID: "u2", Message: aggregatedHistoryMessage{Role: "user", Content: "second"}},
		{ID: "a2", LoopName: "root", Message: aggregatedHistoryMessage{Role: "assistant", Content: "new"}},
	}
	filtered := assistantMessagesAfter(messages, 2)
	if len(filtered) != 1 || filtered[0].ID != "a2" {
		t.Fatalf("filtered = %#v", filtered)
	}
	if got := baselineForLatestTurn(messages); got != 3 {
		t.Fatalf("baseline = %d, want 3", got)
	}
}

func TestParseUploadSpecSupportsEqualsInLocalFilename(t *testing.T) {
	root := t.TempDir()
	localPath := filepath.Join(root, "a=b.txt")
	if err := os.WriteFile(localPath, []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}
	gotLocal, gotTarget, err := parseUploadSpec(localPath + "=input/source.txt")
	if err != nil {
		t.Fatal(err)
	}
	if gotLocal != localPath || gotTarget != "input/source.txt" {
		t.Fatalf("got (%q, %q)", gotLocal, gotTarget)
	}
}

func TestCollectLocalUploadPreservesDirectoryStructure(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "fixture", "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "data.bin"), []byte{0, 1, 2}, 0o644); err != nil {
		t.Fatal(err)
	}
	files, err := collectLocalUpload(filepath.Join(root, "fixture"), "input")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].WorkspacePath != "input/nested/data.bin" {
		t.Fatalf("files = %#v", files)
	}
}

func TestLocalSkillNameUsesQualifiedFrontmatterOrSafeFallback(t *testing.T) {
	if got := localSkillName("/tmp/demo", "---\nname: owner/demo\n---\n"); got != "owner/demo" {
		t.Fatalf("qualified name = %q", got)
	}
	if got := localSkillName("/tmp/My_Skill", "---\nname: demo\n---\n"); got != "local/my-skill" {
		t.Fatalf("fallback name = %q", got)
	}
}

func TestNormalizeTerminalStatus(t *testing.T) {
	if got := normalizeTerminalStatus("paused"); got != "waiting_for_input" {
		t.Fatalf("status = %q", got)
	}
}

func TestWaitForStartAcceptsFastTerminalEvent(t *testing.T) {
	socket := &fakeChatSocket{
		events: make(chan bladesocket.Event, 1),
		errors: make(chan error, 1),
	}
	socket.events <- bladesocket.Event{
		Name:      "chat:end",
		SessionID: "session-1",
		Status:    "completed",
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	status, err := waitForStart(ctx, nil, socket, "session-1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if status != "completed" {
		t.Fatalf("status = %q", status)
	}
}

func TestSubscribeSessionDisablesInternalTokenStream(t *testing.T) {
	socket := &fakeChatSocket{events: make(chan bladesocket.Event), errors: make(chan error)}
	if err := subscribeSession(context.Background(), socket, "session-1", false); err != nil {
		t.Fatal(err)
	}
	if socket.callEvent != "session:subscribe" {
		t.Fatalf("event = %q", socket.callEvent)
	}
	payload, ok := socket.callPayload.(map[string]any)
	if !ok || payload["internal_stream_tokens"] != false {
		t.Fatalf("payload = %#v, want internal_stream_tokens=false", socket.callPayload)
	}
}

func TestHasAssistantAfterDistinguishesPreviousTerminalTurn(t *testing.T) {
	messages := []aggregatedHistoryEntry{
		{ID: "u1", Message: aggregatedHistoryMessage{Role: "user"}},
		{ID: "a1", Message: aggregatedHistoryMessage{Role: "assistant"}},
		{ID: "u2", Message: aggregatedHistoryMessage{Role: "user"}},
	}
	if hasAssistantAfter(messages, 2) {
		t.Fatal("the previous turn assistant must not count as evidence for the new turn")
	}
	messages = append(messages, aggregatedHistoryEntry{
		ID:      "a2",
		Message: aggregatedHistoryMessage{Role: "assistant"},
	})
	if !hasAssistantAfter(messages, 2) {
		t.Fatal("the new assistant message must identify the new terminal turn")
	}
}

func TestNewTurnWaitersIgnorePreviousTerminalRESTState(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/sessions/session-1":
			_ = json.NewEncoder(w).Encode(sessionDetail{ID: "session-1", Status: "completed"})
		case "/api/sessions/session-1/messages":
			_ = json.NewEncoder(w).Encode([]aggregatedHistoryEntry{
				{ID: "u1", Message: aggregatedHistoryMessage{Role: "user"}},
				{ID: "a1", Message: aggregatedHistoryMessage{Role: "assistant"}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	api, err := client.NewWith(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		wait func(context.Context, *fakeChatSocket) (string, error)
	}{
		{
			name: "detach start",
			wait: func(ctx context.Context, socket *fakeChatSocket) (string, error) {
				return waitForStart(ctx, api, socket, "session-1", 2)
			},
		},
		{
			name: "blocking terminal",
			wait: func(ctx context.Context, socket *fakeChatSocket) (string, error) {
				return waitForNewTurnTerminal(ctx, api, socket, "session-1", 2)
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			socket := &fakeChatSocket{
				events: make(chan bladesocket.Event),
				errors: make(chan error),
			}
			ctx, cancel := context.WithTimeout(context.Background(), 1100*time.Millisecond)
			defer cancel()
			if _, err := test.wait(ctx, socket); client.AsTypedError(err).Kind != client.ErrTimeout {
				t.Fatalf("error = %#v, want timeout while only previous terminal state is visible", err)
			}
		})
	}
}

func TestNewRequestIDIsUUID(t *testing.T) {
	first := newRequestID()
	second := newRequestID()
	if first == second || len(first) != 36 || first[8] != '-' || first[13] != '-' || first[18] != '-' || first[23] != '-' {
		t.Fatalf("request ids = %q, %q", first, second)
	}
}

func TestClassifySocketConnectErrorPreservesInterruptAndAuth(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	interrupted := classifySocketConnectError(ctx, context.Canceled)
	if typed := client.AsTypedError(interrupted); typed == nil || typed.Kind != client.ErrInterrupted {
		t.Fatalf("interrupted error = %#v", interrupted)
	}

	auth := classifySocketConnectError(
		context.Background(),
		fmt.Errorf("handshake: %w", bladesocket.ErrAuthentication),
	)
	if typed := client.AsTypedError(auth); typed == nil || typed.Kind != client.ErrAuth {
		t.Fatalf("auth error = %#v", auth)
	}
}

func TestTurnWaitIgnoresHistoricalCompletion(t *testing.T) {
	fake := &fakeChatSocket{events: make(chan bladesocket.Event, 3), errors: make(chan error, 1)}
	fake.events <- bladesocket.Event{Name: "chat:end", SessionID: "s1", RunID: "old", Status: "failed"}
	fake.events <- bladesocket.Event{Name: "chat:start", SessionID: "s1", RunID: "new"}
	fake.events <- bladesocket.Event{Name: "chat:end", SessionID: "s1", RunID: "new", Status: "completed"}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	status, err := waitForNewTurnTerminal(ctx, nil, &turnChatSocket{bladeChatSocket: fake, runID: "new"}, "s1", 0)
	if err != nil || status != "completed" {
		t.Fatalf("status=%q error=%v", status, err)
	}
}

func TestTurnWaitReportsErrorFromMatchingTerminal(t *testing.T) {
	fake := &fakeChatSocket{events: make(chan bladesocket.Event, 2), errors: make(chan error)}
	fake.events <- bladesocket.Event{Name: "chat:end", SessionID: "s1", RunID: "old", Status: "failed", Data: map[string]any{"error": "old diagnostic"}}
	fake.events <- bladesocket.Event{Name: "chat:end", SessionID: "s1", RunID: "new", Status: "failed", Data: map[string]any{"error": "模型服务余额不足"}}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	status, err := waitForNewTurnTerminal(ctx, nil, &turnChatSocket{bladeChatSocket: fake, runID: "new"}, "s1", 0)
	if failure := client.AsTypedError(err); status != "failed" || failure == nil || failure.Kind != client.ErrServer || failure.Message != "模型服务余额不足" {
		t.Fatalf("status=%q error=%v", status, err)
	}
}
