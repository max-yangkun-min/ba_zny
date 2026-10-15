package server

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"net/http"
	"path"
	"time"
)

type sandboxExecuteFunc func(context.Context, string, string, string, time.Duration) (execution.CommandResult, error)

// SandboxExecuteHandler only targets the authenticated user's BSS sandbox.
func SandboxExecuteHandler(resolve func(context.Context, string) (string, error), execute sandboxExecuteFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := auth.UserIDFromContext(r.Context())
		if !ok || user == "" {
			http.Error(w, "请先登录", 401)
			return
		}
		var input struct {
			Script  string  `json:"script"`
			CWD     string  `json:"cwd"`
			Timeout float64 `json:"timeout"`
		}
		// Covers PA's 200k-character script even after JSON escaping (up to 6 bytes/character).
		r.Body = http.MaxBytesReader(w, r.Body, 2*1024*1024)
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || input.Script == "" || !path.IsAbs(input.CWD) || input.Timeout < 0 || input.Timeout > 120 {
			http.Error(w, "脚本、绝对工作目录或超时时间无效", 400)
			return
		}
		if input.Timeout == 0 {
			input.Timeout = 120
		}
		storageID, err := resolve(r.Context(), user)
		if err != nil {
			http.Error(w, "沙盒身份暂不可用", 503)
			return
		}
		result, err := execute(r.Context(), storageID, input.Script, input.CWD, time.Duration(input.Timeout*float64(time.Second)))
		// Preserve unknown/failed execution as an error; never fabricate an exit code.
		var executionError *string
		if err != nil {
			message := err.Error()
			executionError = &message
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(struct {
			Output   string  `json:"output"`
			ExitCode *int    `json:"exit_code"`
			TimedOut bool    `json:"timed_out"`
			Error    *string `json:"error"`
		}{result.Output, result.ExitCode, result.TimedOut, executionError})
	})
}
