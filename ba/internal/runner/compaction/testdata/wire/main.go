package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	var input struct {
		Provider serverapi.Provider `json:"provider"`
		Reject   bool               `json:"reject"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	var requests []map[string]any
	var headers []http.Header
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		requests = append(requests, body)
		headers = append(headers, r.Header.Clone())
		if input.Reject {
			http.Error(w, `{"error":{"message":"Unsupported value: none is not supported; provider-private"}}`, 400)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"## 用户目标\\n- 完成整理\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	workspace, err := os.MkdirTemp("", "compaction-wire-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(workspace)
	for _, dir := range []string{"s1/workspace", "s1/.blade/history"} {
		if err = os.MkdirAll(filepath.Join(workspace, dir), 0700); err != nil {
			return err
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		return err
	}
	tip := ""
	for i, role := range []string{"user", "assistant", "user", "assistant"} {
		id := fmt.Sprintf("m%d", i)
		message, _ := json.Marshal(map[string]any{"role": role, "content": strings.Repeat("历史内容", 1200)})
		if _, err = writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: id, ParentID: tip, Message: message}); err != nil {
			return err
		}
		tip = id
	}
	spec := serverapi.RunSpec{Provider: input.Provider, CompactionRatio: 0.5, ArtifactsDir: filepath.Join(workspace, "artifacts")}
	credential := serverapi.Credential{LLMAPIBase: server.URL, LLMAPIKey: "test-key", LLMHeaders: map[string]string{"X-Custom": "preserved", "X-Eval-Call-Role": "chat"}, LLMExtraBody: map[string]any{"custom_body": true}}
	ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{SessionID: "s1", UserID: "alice", RunID: "compaction-run", LoopName: "root", Source: "sdk", CallRole: "main"})
	newTip, runErr := compaction.Run(ctx, workspace, "s1", tip, "manual", spec, credential, llm.New(), writer, runner.Redis{})
	writer.Close()
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		return err
	}
	result := map[string]any{"requests": requests, "headers": headers, "history": history.Entries, "tip": newTip, "original_headers": credential.LLMHeaders}
	if runErr != nil {
		result["error"] = runErr.Error()
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}
