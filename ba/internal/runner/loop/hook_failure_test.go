package loop

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type failedHookServer struct {
	childServer
	event string
}

func (s failedHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s failedHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"` + s.event + `":[{"hooks":[{"command":"guard"}]}]}}`)}, nil
}

type failedHookTool struct{ fail error }

func (t failedHookTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	return 1, "", t.fail
}
func (t failedHookTool) Close() error { return nil }
func (t failedHookTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	panic("unexpected tool call")
}

func TestChatStartAndStopHookFailuresSettle(t *testing.T) {
	for _, tc := range []struct {
		event     string
		headless  bool
		err       error
		wantModel bool
	}{
		{"ChatStart", false, context.DeadlineExceeded, false},
		{"ChatStart", true, nil, false},
		{"Stop", false, context.DeadlineExceeded, true},
		{"Stop", true, context.DeadlineExceeded, true},
	} {
		t.Run(tc.event+map[bool]string{true: "-headless"}[tc.headless], func(t *testing.T) {
			e, queue, workspace, _ := childRunFixture(t, false)
			server := failedHookServer{childServer: e.Server.(childServer), event: tc.event}
			server.spec.Message = json.RawMessage(`"hello"`)
			server.spec.Headless = tc.headless
			e.Server = server
			e.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return failedHookTool{tc.err}, nil
			}
			model := new(hookContextModel)
			e.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start",
				Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`), Headless: &tc.headless}})
			if err := e.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if (model.messages != "") != tc.wantModel {
				t.Fatalf("unexpected model call: %q", model.messages)
			}
			result, err := sessions.ReadRunResultAt(workspace, "s1", "r1")
			if err != nil || result == nil || string(result.Extra["status"]) != `"failed"` {
				t.Fatalf("no failed terminal: %+v %v", result, err)
			}
			if len(result.Extra["error"]) == 0 || string(result.Extra["error"]) == `""` {
				t.Fatalf("hook failure was hidden: %+v", result)
			}
			if tc.headless && len(result.Extra["structured_result"]) == 0 {
				t.Fatal("headless failure lost its structured result")
			}
			if tc.wantModel && string(result.Extra["output"]) != `"done"` {
				t.Fatalf("lost final answer: %+v", result)
			}
		})
	}
}

func TestToolHookFailureBlocksBeforeAndPreservesResultAfter(t *testing.T) {
	for _, event := range []string{"PreToolUse", "PostToolUse"} {
		r := hooks.New([]json.RawMessage{json.RawMessage(`{"hooks":{"` + event + `":[{"hooks":[{"command":"guard"}]}]}}`)}, failedHookTool{errors.New("provider stopped")})
		called := false
		result, _ := callWithHooks(context.Background(), r, "s1", "Read", nil, func(map[string]any) ToolResult {
			called = true
			return ToolResult{Output: "original", ExtraContent: []any{"original attachment"}}
		})
		if !result.IsError || called != (event == "PostToolUse") {
			t.Fatalf("%s: %+v, called=%v", event, result, called)
		}
		if called && (result.Output != "original" || len(result.ExtraContent) != 2 || result.ExtraContent[0] != "original attachment") {
			t.Fatalf("tool result overwritten: %+v", result)
		}
	}
}

type stoppedHookTool struct {
	failedHookTool
	entered chan struct{}
}

func (t stoppedHookTool) ExecuteHook(ctx context.Context, _, _ string, _ time.Duration) (int, string, error) {
	close(t.entered)
	<-ctx.Done()
	return 0, "", context.DeadlineExceeded
}

func TestUserStopWinsWhileChatStartHookRuns(t *testing.T) {
	e, queue, workspace, _ := childRunFixture(t, false)
	server := failedHookServer{childServer: e.Server.(childServer), event: "ChatStart"}
	server.spec.Message = json.RawMessage(`"hello"`)
	e.Server = server
	entered := make(chan struct{})
	e.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return stoppedHookTool{entered: entered}, nil
	}
	model := new(hookContextModel)
	e.Model = model
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- e.Run(ctx, claim) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("ChatStart did not enter the executor")
	}
	if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-guard", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("user Stop did not interrupt the hook")
	}
	result, err := sessions.ReadRunResultAt(workspace, "s1", "r1")
	if err != nil || result == nil || string(result.Extra["finish_reason"]) != `"user_stop"` ||
		string(result.Extra["status"]) != `"interrupted"` || len(result.Extra["error"]) != 0 || model.messages != "" {
		t.Fatalf("stop lost to hook timeout: %+v %v", result, err)
	}
}
