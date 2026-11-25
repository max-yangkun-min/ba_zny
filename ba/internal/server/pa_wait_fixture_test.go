package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

// Only the deterministic model and sandbox provisioning are fixtures. Delivery,
// waiting release, runner history and PA application RPC use their real paths.
func paWaitFixture() bool { return os.Getenv("BLADE_PA_WAIT_FIXTURE") == "1" }
func paWaitSpec(spec *serverapi.RunSpec, lookup serverapi.Lookup) {
	var input struct {
		RequestID   string          `json:"client_request_id"`
		Sources     json.RawMessage `json:"context_sources"`
		Attachments json.RawMessage `json:"context_attachments"`
	}
	json.Unmarshal(lookup.Input, &input)
	spec.ClientRequestID = input.RequestID
	spec.ContextSources = input.Sources
	spec.ContextAttachments = input.Attachments
	var raw, fields map[string]json.RawMessage
	_ = json.Unmarshal(spec.Raw, &raw)
	_ = json.Unmarshal(lookup.Input, &fields)
	for key, value := range fields {
		raw[key] = value
	}
	spec.Raw, _ = json.Marshal(raw)
	spec.MaxTurns = 5
	spec.ToolNames = map[string]string{"AskUserQuestion": "builtin:AskUserQuestion", "send_user_message": "personal-assistant:send_user_message"}
	if os.Getenv("BLADE_PA_CONTINUITY_FIXTURE") == "1" {
		spec.ToolNames["add_rule"] = "personal-assistant:add_rule"
		if spec.Headless {
			spec.ToolNames["submit_result"] = "headless:submit_result"
		}
	}
	paEmailSpec(spec, lookup)
}
func paWaitModel(ctx context.Context, req llm.Request) llm.Message {
	if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
		return llm.Message{Role: "assistant", Content: "## 用户目标\n保留任务并继续下一输入"}
	}
	if message, ok := paEmailModel(ctx, req); ok {
		return message
	}
	raw, _ := json.Marshal(req.Messages)
	var messages []struct {
		Role      string         `json:"role"`
		Content   any            `json:"content"`
		ToolCalls []llm.ToolCall `json:"tool_calls"`
	}
	_ = json.Unmarshal(raw, &messages)
	text := ""
	content := ""
	ask := false
	twice := false
	questions := 0
	lastUser := -1
	for i, m := range messages {
		for _, call := range m.ToolCalls {
			if call.Function.Name == "AskUserQuestion" {
				questions++
			}
		}
		if m.Role == "user" {
			lastUser = i
			b, _ := json.Marshal(m.Content)
			text = string(b)
			content, _ = m.Content.(string)
			// Context records and the received-at stamp precede the actual input.
			ask = content == "ask" || strings.HasSuffix(content, "\nask")
			twice = twice || content == "ask-twice" || strings.HasSuffix(content, "\nask-twice")
		}
	}
	ask = ask || twice && questions < 2
	if os.Getenv("BLADE_PA_CONTINUITY_FIXTURE") == "1" {
		if strings.Contains(content, "执行助手已返回结果，请依据持久结果") || strings.Contains(content, "用户已明确停止工作") {
			return llm.Message{Role: "assistant", Content: "receipt noted"}
		}
		if strings.Contains(content, "continuity-zero") {
			return llm.Message{Role: "assistant", Content: "zero-tool reply: " + content}
		}
		var priorRule, priorPublish, priorQuestion bool
		for i := lastUser + 1; i < len(messages); i++ {
			for _, call := range messages[i].ToolCalls {
				priorRule = priorRule || call.Function.Name == "add_rule"
				priorPublish = priorPublish || call.Function.Name == "send_user_message"
				priorQuestion = priorQuestion || call.Function.Name == "AskUserQuestion"
			}
		}
		ask = ask || strings.Contains(content, "continuity-ask") && !priorQuestion
		id := llm.CallIdentityFromContext(ctx).RequestID
		callTool := func(name, prefix, arguments string) llm.Message {
			call := llm.ToolCall{ID: prefix + id, Type: "function"}
			call.Function.Name, call.Function.Arguments = name, arguments
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}
		}
		switch {
		case (strings.Contains(content, "continuity-rule") || strings.Contains(content, "continuity-ask-rule") && priorQuestion) && !priorRule:
			args, _ := json.Marshal(map[string]any{"requestId": "rule-" + id, "text": content})
			return callTool("add_rule", "rule-", string(args))
		case strings.Contains(content, "continuity-pa") && priorPublish:
			return callTool("submit_result", "submit-", `{"result":"PA resumed Worker","description":"完成","err_msg":""}`)
		case !priorPublish && (priorRule && strings.Contains(content, "continuity-") || priorQuestion && strings.Contains(content, "continuity-ask") && !strings.Contains(content, "continuity-ask-rule")):
			args, _ := json.Marshal(map[string]any{"requestId": "publish-" + id, "content": "received:" + content})
			return callTool("send_user_message", "publish-", string(args))
		}
	}
	if len(messages) > 0 && messages[len(messages)-1].Role == "tool" && lastUser < len(messages)-2 {
		return llm.Message{Role: "assistant", Content: "done"}
	}
	var call llm.ToolCall
	call.ID = "call-" + llm.CallIdentityFromContext(ctx).RequestID
	call.Type = "function"
	if ask {
		call.Function.Name = "AskUserQuestion"
		call.Function.Arguments = `{"questions":[{"question":"Continue?","multiSelect":false,"options":[{"label":"Yes","description":"Continue"},{"label":"No","description":"Wait"}]}]}`
	} else {
		call.Function.Name = "send_user_message"
		if strings.Contains(text, "context-probe") {
			for _, message := range messages {
				if value, ok := message.Content.(string); ok && strings.Contains(value, "<context") {
					text += "\n" + value
				}
			}
		}
		message := map[string]any{"content": "received:" + text}
		if strings.Contains(content, "next-after-stalled-history-") {
			message["attachments"] = []map[string]string{{"name": "preemption-note.txt", "content": "persisted after history preemption"}}
		}
		args, _ := json.Marshal(map[string]any{"requestId": call.ID, "messages": []any{message}})
		call.Function.Arguments = string(args)
	}
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}
}

type paWaitTools struct {
	dispatcher *sessionmcp.Dispatcher
	sid        string
	source     string
}

func (p paWaitTools) Close() error { return nil }
func (p paWaitTools) Call(ctx context.Context, _ string, name, callID string, args map[string]any) loop.ToolResult {
	if name == "headless:submit_result" {
		return loop.ToolResult{Output: "submitted", Terminal: args}
	}
	if name == "builtin:AskUserQuestion" {
		return loop.ToolResult{Pause: map[string]any{"name": name, "tool_call_id": callID, "arguments": args}}
	}
	id := llm.CallIdentityFromContext(ctx)
	ctx = sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{ExecutionID: id.RunID, RequestID: id.RequestID, ToolCallID: callID})
	tool := name[strings.LastIndex(name, ":")+1:]
	result, err := p.dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "u", SessionID: p.sid}, p.source, tool, args, sessionmcp.AgentPurpose)
	if err != nil {
		return loop.ToolResult{IsError: true, Output: err.Error()}
	}
	raw, _ := json.Marshal(result)
	return loop.ToolResult{Output: string(raw), IsError: result.IsError}
}
func configurePAWait(t *testing.T, ctx context.Context, db *sql.DB, workspace string, opts *redis.Options, mux *http.ServeMux, engine *loop.Engine, pg bool) *apprpc.Gateway {
	gateway := apprpc.New(ctx, opts, func(context.Context, *http.Request) (string, error) { return "u", nil })
	t.Cleanup(func() { gateway.Close() })
	mux.Handle("/api/app-tools/connect", gateway)
	historyHandler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	mux.HandleFunc("GET /api/sessions/{session_id}/messages", historyHandler.Messages)
	mux.HandleFunc("GET /api/sessions/{session_id}/runs/{run_id}", historyHandler.RunResult)
	store := &sessionmcp.Store{DB: db, Postgres: pg, Workspace: workspace}
	dispatcher := sessionmcp.NewDispatcher(store, paEmailConnector(workspace, appToolConnector(gateway, sessionmcp.HTTPConnector), store))
	t.Cleanup(func() { dispatcher.Close() })
	engine.NewTools = func(_ context.Context, spec serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
		source, _, _ := strings.Cut(spec.ToolNames["send_user_message"], ":")
		if source == "" {
			source = "personal-assistant"
		}
		return paWaitTools{dispatcher: dispatcher, sid: spec.SessionID, source: "session:" + source}, nil
	}
	engine.NewTools = configurePAEmail(t, ctx, db, workspace, mux, store, dispatcher, engine.NewTools)
	configurePAEconomical(t, db, workspace, mux, engine, pg)
	return gateway
}

func (replayPublicServer) PreviewStartTransition(_ context.Context, lookup serverapi.Lookup) (serverapi.StartTransition, error) {
	h, err := sessions.ReadRootMetadataAt(os.Getenv("BLADE_REPLAY_WORKSPACE"), lookup.SessionID)
	return serverapi.StartTransition{FromMode: "executing", ToMode: "executing", BranchTip: h.ActiveBranch}, err
}
func (replayPublicServer) CommitStartFiles(context.Context, serverapi.Lookup) error { return nil }
