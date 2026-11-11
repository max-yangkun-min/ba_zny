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
		Attachments json.RawMessage `json:"context_attachments"`
	}
	json.Unmarshal(lookup.Input, &input)
	spec.ClientRequestID = input.RequestID
	spec.ContextAttachments = input.Attachments
	spec.MaxTurns = 5
	spec.ToolNames = map[string]string{"AskUserQuestion": "builtin:AskUserQuestion", "send_user_message": "pa:send_user_message"}
}
func paWaitModel(ctx context.Context, req llm.Request) llm.Message {
	raw, _ := json.Marshal(req.Messages)
	var messages []struct {
		Role    string `json:"role"`
		Content any    `json:"content"`
	}
	_ = json.Unmarshal(raw, &messages)
	text := ""
	ask := false
	lastUser := -1
	for i, m := range messages {
		if m.Role == "user" {
			lastUser = i
			b, _ := json.Marshal(m.Content)
			text = string(b)
			content, _ := m.Content.(string)
			// Adjacent user Context records are coalesced with the actual input.
			ask = content == "ask" || strings.HasSuffix(content, "\n\nask")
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
		args, _ := json.Marshal(map[string]any{"requestId": call.ID, "messages": []any{map[string]any{"content": "received:" + text}}})
		call.Function.Arguments = string(args)
	}
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}
}

type paWaitTools struct {
	dispatcher *sessionmcp.Dispatcher
	sid        string
}

func (p paWaitTools) Close() error { return nil }
func (p paWaitTools) Call(ctx context.Context, _ string, name, callID string, args map[string]any) loop.ToolResult {
	if name == "builtin:AskUserQuestion" {
		return loop.ToolResult{Pause: map[string]any{"name": name, "tool_call_id": callID, "arguments": args}}
	}
	id := llm.CallIdentityFromContext(ctx)
	ctx = sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{ExecutionID: id.RunID, RequestID: id.RequestID, ToolCallID: callID})
	result, err := p.dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "u", SessionID: p.sid}, "session:pa", "send_user_message", args, sessionmcp.AgentPurpose)
	if err != nil {
		return loop.ToolResult{IsError: true, Output: err.Error()}
	}
	raw, _ := json.Marshal(result)
	return loop.ToolResult{Output: string(raw), IsError: result.IsError}
}
func configurePAWait(t *testing.T, ctx context.Context, db *sql.DB, workspace string, opts *redis.Options, mux *http.ServeMux, engine *loop.Engine) *apprpc.Gateway {
	gateway := apprpc.New(ctx, opts, func(context.Context, *http.Request) (string, error) { return "u", nil })
	t.Cleanup(func() { gateway.Close() })
	mux.Handle("/api/app-tools/connect", gateway)
	mux.HandleFunc("GET /api/sessions/{session_id}/messages", func(w http.ResponseWriter, r *http.Request) {
		h, err := sessions.ReadHistoryAt(workspace, r.PathValue("session_id"))
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		json.NewEncoder(w).Encode(h.ActiveBranchEntries())
	})
	mux.HandleFunc("GET /api/sessions/{session_id}/runs/{run_id}", func(w http.ResponseWriter, r *http.Request) {
		h, err := sessions.ReadRootMetadataAt(workspace, r.PathValue("session_id"))
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		for i := len(h.Entries) - 1; i >= 0; i-- {
			e := h.Entries[i]
			var id string
			json.Unmarshal(e.Extra["run_id"], &id)
			if e.Kind == "run_end" && id == r.PathValue("run_id") {
				value, _ := entryMap(e)
				json.NewEncoder(w).Encode(value)
				return
			}
		}
		w.Write([]byte("null"))
	})
	dispatcher := sessionmcp.NewDispatcher(&sessionmcp.Store{DB: db, Workspace: workspace}, appToolConnector(gateway, sessionmcp.HTTPConnector))
	t.Cleanup(func() { dispatcher.Close() })
	engine.NewTools = func(_ context.Context, spec serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
		return paWaitTools{dispatcher: dispatcher, sid: spec.SessionID}, nil
	}
	return gateway
}

func (replayPublicServer) PreviewStartTransition(_ context.Context, lookup serverapi.Lookup) (serverapi.StartTransition, error) {
	h, err := sessions.ReadRootMetadataAt(os.Getenv("BLADE_REPLAY_WORKSPACE"), lookup.SessionID)
	return serverapi.StartTransition{FromMode: "executing", ToMode: "executing", BranchTip: h.ActiveBranch}, err
}
func (replayPublicServer) CommitStartFiles(context.Context, serverapi.Lookup) error { return nil }
