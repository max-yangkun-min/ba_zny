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
			{"user-auth", 401, "current_user", `{"error":{"message":"raw-private-diagnostic"}}`, "重新生成访问令牌"},
			{"admin-auth", 401, "fixed_key", `{"error":{"message":"raw-private-diagnostic"}}`, "管理员密钥"},
			{"no-auth", 401, "none", `{"error":{"message":"raw-private-diagnostic"}}`, "管理员密钥"},
			{"billing", 402, "", `{"error":{"message":"raw-private-diagnostic"}}`, "余额不足"},
			{"model", 404, "", `{"error":{"message":"raw-private-diagnostic"}}`, "模型未开放或不存在"},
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
				found := false
				for _, entry := range s1ChatRecords(t, workspace) {
					raw, _ := json.Marshal(entry)
					if strings.Contains(string(raw), "raw-private-diagnostic") {
						t.Fatal("raw provider response reached history")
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
				if !found {
					t.Fatal("no durable outcome")
				}
			})
		}
	}
}
