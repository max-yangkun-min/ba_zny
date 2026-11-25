package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestProviderRateLimitWordingUsesExistingRetryBudget(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		status               int
		message              string
		failCount, wantCalls int32
	}{
		{"400-rate-limit", 400, "rate limit reached", 1, 2},
		{"403-cooldown", 403, "model cooldown", 1, 2},
		{"422-rate-limit", 422, "rate limit reached", 1, 2},
		{"bounded-cooldown", 400, "model cooldown", 5, 4},
		{"400-unknown", 400, "invalid schema", 1, 1},
		{"401-precedence", 401, "model cooldown", 1, 1},
		{"402-precedence", 402, "model cooldown", 1, 1},
		{"404-precedence", 404, "model cooldown", 1, 1},
		{"429-billing-precedence", 429, "quota exceeded; rate limit", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if calls.Add(1) <= tc.failCount {
					w.WriteHeader(tc.status)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": tc.message}})
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
			engine.Server, engine.Model = service, llm.New()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "throttle", Kind: "start"})
			err := engine.Run(context.Background(), claim)
			if calls.Load() != tc.wantCalls {
				t.Fatalf("calls=%d want=%d err=%v", calls.Load(), tc.wantCalls, err)
			}
			wantSuccess := tc.wantCalls > tc.failCount
			if (err == nil) != wantSuccess {
				t.Fatalf("success=%v err=%v", wantSuccess, err)
			}
			if wantSuccess && s1ChatStatus(t, s1ChatRecords(t, workspace)) != "completed" {
				t.Fatal("retry did not complete the existing run")
			}
		})
	}
}

func TestProviderSafeGuidanceReachesDurableAndHeadlessOutcome(t *testing.T) {
	for _, headless := range []bool{false, true} {
		for _, tc := range []struct {
			name                 string
			status               int
			auth, body, guidance string
		}{
			{"user-auth", 401, "current_user", `{"error":{"message":"raw-private-diagnostic"}}`, "模型服务身份验证失败"},
			{"sse-user-auth", 200, "current_user", "data: {\"error\":{\"type\":\"authentication_error\",\"message\":\"rate limit; raw-private-diagnostic\"}}\n\n", "模型服务身份验证失败"},
			{"sse-admin-auth", 200, "fixed_key", "data: {\"error\":{\"type\":\"authentication_error\",\"message\":\"raw-private-diagnostic\"}}\n\n", "管理员检查模型密钥"},
			{"json-admin-auth", 200, "none", `{"error":{"type":"authentication_error","message":"rate limit; raw-private-diagnostic"}}`, "管理员检查模型密钥"},
			{"json-billing", 200, "", `{"error":{"message":"quota exceeded; rate limit; raw-private-diagnostic"}}`, "余额不足"},
			{"json-model", 200, "", `{"error":{"code":"model_not_found","message":"cooldown; raw-private-diagnostic"}}`, "模型未开放或不存在"},
			{"admin-auth", 401, "fixed_key", `{"error":{"message":"raw-private-diagnostic"}}`, "管理员检查模型密钥"},
			{"no-auth", 401, "none", `{"error":{"message":"raw-private-diagnostic"}}`, "管理员检查模型密钥"},
			{"gateway-header", 403, "", `{"code":"blade_agent_required","message":"raw-private-diagnostic"}`, "模型网关未识别"},
			{"structured-fallback", 422, "", `{"detail":"Invalid schema; Bearer raw-private-diagnostic"}`, "HTTP 422）：Invalid schema"},
			{"billing", 402, "", `{"error":{"message":"raw-private-diagnostic"}}`, "余额不足"},
			{"resource", 404, "", `{"error":{"message":"raw-private-diagnostic"}}`, "模型服务找不到请求的资源"},
			{"model", 404, "", `{"error":{"code":"model_not_found","message":"raw-private-diagnostic"}}`, "模型未开放或不存在"},
			{"image", 400, "", `{"error":{"message":"does not support image input; raw-private-diagnostic"}}`, "不支持图片输入"},
		} {
			t.Run(fmt.Sprintf("%s/headless=%v", tc.name, headless), func(t *testing.T) {
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.status); fmt.Fprint(w, tc.body) }))
				defer endpoint.Close()
				engine, queue, workspace, _ := childRunFixture(t, false)
				service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
				service.spec.Provider.ModelAuthMode = tc.auth
				service.spec.Headless = headless
				engine.Server, engine.Model = service, llm.New()
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "guidance", Kind: "start", Input: &runner.ChatInput{Headless: &headless, Message: json.RawMessage(`"task"`)}})
				if err := engine.Run(context.Background(), claim); err == nil {
					t.Fatal("provider failure succeeded")
				}
				found, foundAssistant := false, false
				for _, entry := range s1ChatRecords(t, workspace) {
					raw, _ := json.Marshal(entry)
					if strings.Contains(string(raw), "raw-private-diagnostic") {
						t.Fatal("raw provider response reached history")
					}
					if entry.Kind == "message" && entry.LoopName == "root" {
						var msg llm.Message
						if json.Unmarshal(entry.Message, &msg) == nil && msg.Role == "assistant" && msg.Error {
							foundAssistant = true
							if !strings.Contains(msg.ErrorMessage, tc.guidance) {
								t.Errorf("assistant guidance=%q want=%q", msg.ErrorMessage, tc.guidance)
							}
						}
					}
					if entry.Kind != "run_end" {
						continue
					}
					found = true
					var guidance string
					_ = json.Unmarshal(entry.Extra["error"], &guidance)
					if !strings.Contains(guidance, tc.guidance) {
						t.Errorf("safe error=%q want=%q", guidance, tc.guidance)
					}
					if headless {
						var structured map[string]any
						_ = json.Unmarshal(entry.Extra["structured_result"], &structured)
						message, _ := structured["err_msg"].(string)
						if !strings.Contains(message, tc.guidance) {
							t.Errorf("headless error=%q want=%q", message, tc.guidance)
						}
					}
				}
				if !found || !foundAssistant {
					t.Fatalf("missing durable failure: run_end=%t, assistant=%t", found, foundAssistant)
				}
			})
		}
	}
}

// Retry overlays may contain a complete-looking tool call. They are never
// executed, and only the final failed attempt remains as marked partial output.
func TestInBandProviderRetryDiscardsAbandonedTools(t *testing.T) {
	for _, tc := range []struct {
		name, failure        string
		failCount, wantCalls int32
	}{
		{"recovered", "rate limit", 1, 2},
		{"exhausted", "rate limit", 5, 4},
		{"permanent", "invalid schema", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempt := calls.Add(1)
				if attempt <= tc.failCount {
					fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"partial-%d\",\"reasoning_details\":[{\"type\":\"reasoning.encrypted\",\"data\":\"opaque-%d\",\"signature\":\"signed\"}],\"tool_calls\":[{\"index\":0,\"id\":\"partial-call-%d\",\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\n", attempt, attempt, attempt)
					fmt.Fprintf(w, "data: {\"error\":{\"message\":\"%s; Bearer raw-private-diagnostic\"}}\n\n", tc.failure)
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\",\"reasoning_details\":[{\"type\":\"reasoning.encrypted\",\"data\":\"accepted-opaque\",\"signature\":\"signed\"}]}}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}
			service.spec.ToolNames = map[string]string{"Write": "builtin:Write"}
			engine.Server, engine.Model = service, llm.New()
			tool := &s1CaptureArgumentsTool{}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "partial-inband", Kind: "start"})
			err := engine.Run(context.Background(), claim)
			recovered := tc.wantCalls > tc.failCount
			if (err == nil) != recovered || calls.Load() != tc.wantCalls || tool.calls != 0 {
				t.Fatalf("calls=%d tools=%d err=%v", calls.Load(), tool.calls, err)
			}
			assistants := 0
			for _, entry := range s1ChatRecords(t, workspace) {
				encoded, _ := json.Marshal(entry)
				if strings.Contains(string(encoded), "raw-private-diagnostic") {
					t.Fatal("raw provider error reached history")
				}
				var message llm.Message
				_ = json.Unmarshal(entry.Message, &message)
				if message.Role == "tool" {
					var paired map[string]any
					_ = json.Unmarshal(entry.Message, &paired)
					if recovered || !message.Error || message.Content != "模型响应已中断，此工具未执行" || paired["tool_call_id"] != fmt.Sprintf("partial-call-%d", tc.wantCalls) {
						t.Fatalf("failed call became a successful tool result: %s", entry.Message)
					}
				}
				if message.Role != "assistant" {
					continue
				}
				assistants++
				wantContent, wantOpaque := "recovered", "accepted-opaque"
				if !recovered {
					wantContent, wantOpaque = fmt.Sprintf("partial-%d", tc.wantCalls), fmt.Sprintf("opaque-%d", tc.wantCalls)
				}
				if message.Content != wantContent || message.Error == recovered || len(message.ReasoningDetails) != 1 || message.ReasoningDetails[0]["data"] != wantOpaque || message.ReasoningDetails[0]["signature"] != "signed" {
					t.Fatalf("partial/opaque state corrupted: %+v", message)
				}
				if recovered && len(message.ToolCalls) != 0 || !recovered && (len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != fmt.Sprintf("partial-call-%d", tc.wantCalls)) {
					t.Fatalf("wrong attempt persisted: %+v", message)
				}
			}
			if assistants != 1 {
				t.Fatalf("assistants=%d", assistants)
			}
		})
	}
}

func TestPreparationFailureDistinguishesPermissionsAndRuntime(t *testing.T) {
	for _, tc := range []struct {
		err           error
		code, message string
	}{
		{&serverapi.StatusError{Code: 403, Body: "private"}, "access_denied", "权限"},
		{&serverapi.StatusError{Code: 404, Body: "private"}, "not_found", "找不到"},
		{errRuntimeBindingMismatch, "runtime_mismatch", "工作环境不匹配"},
		{&serverapi.StatusError{Code: 403, Body: `{"detail":{"code":"required","source":"model","user_message":"请先选择模型。"}}`}, "required", "请先选择模型"},
	} {
		code, message := preparationFailure(fmt.Errorf("private: %w", tc.err))
		if code != tc.code || !strings.Contains(message, tc.message) || strings.Contains(message, "private") {
			t.Errorf("preparation error: %q %q", code, message)
		}
	}
}
