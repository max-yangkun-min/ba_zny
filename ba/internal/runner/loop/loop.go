// Package loop owns one ordinary chat run at a time under the P4 session lock.
package loop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type Server interface {
	GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error)
	GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error)
	ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error)
	RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error)
	LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error)
	CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error
}

type Model interface {
	Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)
}

type ToolResult struct {
	Output        string
	IsError       bool
	Metadata      map[string]any
	ExtraContent  []any
	Truncated     bool
	AppendRecords []sessions.Entry
	Interrupted   bool
}

type Tool interface {
	Call(context.Context, string, string, map[string]any) ToolResult
	Close() error
}

type ToolFactory func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error)

type Engine struct {
	Redis     runner.Redis
	Server    Server
	Model     Model
	NewTools  ToolFactory
	Workspace string
	RunnerID  string
	UserLimit int
	Logger    *slog.Logger
	Tracing   *observability.Tracing
}

// PreclaimError leaves the Redis delivery pending. No run_start was written,
// so the same consumer may retry once its server or capacity is available.
type PreclaimError struct{ Err error }

type PermanentError struct{ Err error }

func (e *PermanentError) Error() string { return e.Err.Error() }
func (e *PermanentError) Unwrap() error { return e.Err }

func (e *PreclaimError) Error() string { return e.Err.Error() }
func (e *PreclaimError) Unwrap() error { return e.Err }

func (e *Engine) Run(ctx context.Context, claim runner.PendingRun) (runErr error) {
	runStatus := "interrupted"
	ctx, finishTrace := e.Tracing.Start(ctx, "chat.start", "chat.end", claim.Request.SessionID, claim.Request.RunID, nil)
	defer func() { finishTrace(map[string]any{"status": runStatus}) }()
	lookup := serverapi.Lookup{SessionID: claim.Request.SessionID, UserID: claim.Request.UserID}
	if claim.Request.Input != nil {
		encoded, err := json.Marshal(claim.Request.Input)
		if err != nil {
			return &PermanentError{Err: err}
		}
		lookup.Input = encoded
	}
	var handle *runner.RunHandle
	started := false
	stopRenew := func() {}
	defer func() {
		stopRenew()
		if recovered := recover(); recovered != nil {
			runErr = fmt.Errorf("run panic: %v", recovered)
		}
		if runErr != nil && handle != nil {
			// The error belongs to this session. Keep the process and other runs alive.
			endCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if endErr := handle.End(endCtx, "interrupted", "runner_error"); endErr != nil {
				runErr = errors.Join(runErr, endErr)
			}
		}
		if runErr != nil && !started {
			if claim.Request.Kind != "start" || !retryablePreclaim(runErr) {
				runErr = &PermanentError{Err: runErr}
			} else {
				runErr = &PreclaimError{Err: runErr}
			}
		}
	}()
	if e.Server == nil || e.Model == nil || e.NewTools == nil {
		return errors.New("runner dependencies are incomplete")
	}
	if claim.Request.Kind != "start" {
		return errors.New("ordinary chat loop does not accept handoff yet")
	}
	spec, err := e.Server.GetRunSpec(ctx, lookup)
	if err != nil {
		return err
	}
	if spec.SessionID != lookup.SessionID || spec.UserID != lookup.UserID || len(spec.Raw) == 0 {
		return errors.New("server returned a mismatched or empty run spec")
	}
	credentials, err := e.Server.GetCredential(ctx, lookup)
	if err != nil {
		return err
	}
	env, err := e.Server.ResolveToolEnv(ctx, lookup)
	if err != nil {
		return err
	}
	// Any secret in credentials or env stays in this goroutine's memory. Only
	// the frozen, credential-free Raw RunSpec is written into run_start.
	handle, err = e.Redis.StartClaim(ctx, e.Workspace, e.RunnerID, e.UserLimit, claim, spec.Raw)
	if err != nil || handle == nil {
		return err
	}
	started = true
	runStarted := time.Now()
	observability.RunStart()
	defer func() { observability.RunEnd(runStatus, time.Since(runStarted)) }()
	stop := make(chan struct{})
	done := make(chan struct{})
	var stopOnce sync.Once
	stopRenew = func() {
		stopOnce.Do(func() { close(stop) })
		<-done
	}
	go func() {
		defer close(done)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				_ = e.Redis.Heartbeat(ctx, e.RunnerID)
				_ = handle.Renew(ctx, e.UserLimit)
			}
		}
	}()
	tool, err := e.NewTools(ctx, spec, credentials, env)
	if err != nil {
		return err
	}
	defer tool.Close()
	history, err := sessions.ReadRootHistoryAt(e.Workspace, lookup.SessionID)
	if err != nil {
		return err
	}
	if spec.BranchTip != "" {
		history.ActiveBranch = spec.BranchTip
	}
	branchTip := history.ActiveBranch
	atoms, err := e.Server.LoadContextAtoms(ctx, lookup)
	if err != nil {
		return err
	}
	contextRecords, err := contextprojection.Project(atoms, history)
	if err != nil {
		return err
	}
	for _, record := range contextRecords {
		record.ParentID = branchTip
		written, err := handle.Append(ctx, record)
		if err != nil {
			return err
		}
		branchTip = written.ID
		history.Entries = append(history.Entries, written)
		history.ActiveBranch = written.ID
	}
	if input := claim.Request.Input; input != nil && len(input.Message) > 0 && string(input.Message) != "null" {
		alreadyWritten := false
		if input.ClientRequestID != "" {
			for _, entry := range history.ActiveBranchEntries() {
				var id string
				_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
				if entry.Kind == "message" && id == input.ClientRequestID {
					alreadyWritten = true
					break
				}
			}
		}
		if !alreadyWritten {
			var runtimeContent any
			if err := json.Unmarshal(input.Message, &runtimeContent); err != nil {
				return fmt.Errorf("invalid run input message: %w", err)
			}
			displayContent := runtimeContent
			if len(input.DisplayMessage) > 0 && string(input.DisplayMessage) != "null" {
				if err := json.Unmarshal(input.DisplayMessage, &displayContent); err != nil {
					return fmt.Errorf("invalid run display message: %w", err)
				}
			}
			message := map[string]any{"role": "user", "content": displayContent, "_display_content": displayContent}
			if !reflect.DeepEqual(runtimeContent, displayContent) {
				message["_runtime_content"] = runtimeContent
			}
			raw, err := json.Marshal(message)
			if err != nil {
				return err
			}
			entry := sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: branchTip,
				LoopName: "root", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw}
			if input.ClientRequestID != "" {
				requestID, _ := json.Marshal(input.ClientRequestID)
				entry.Extra = map[string]json.RawMessage{"client_request_id": requestID}
			}
			written, err := handle.Append(ctx, entry)
			if err != nil {
				return err
			}
			branchTip = written.ID
			history.Entries = append(history.Entries, written)
			history.ActiveBranch = written.ID
		}
	}
	messages := make([]any, 0, len(history.Entries)+1)
	for _, entry := range history.ActiveBranchEntries() {
		if (entry.Kind == "message" || entry.Kind == "context") && len(entry.Message) > 0 {
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil && message["role"] != nil {
				messages = append(messages, modelMessage(message))
			}
		}
	}
	if len(messages) == 0 {
		if len(spec.Message) == 0 || string(spec.Message) == "null" {
			return errors.New("run has no user message")
		}
		var content any
		if json.Unmarshal(spec.Message, &content) != nil {
			return errors.New("run has invalid user message")
		}
		messages = append(messages, map[string]any{"role": "user", "content": content})
	}
	prompt := spec.SystemPrompt
	maxTurns := spec.MaxTurns
	imageCache := map[string]string{}
	if maxTurns < 1 {
		maxTurns = 300
	}
	for index := 0; index < maxTurns; index++ {
		stepStarted := time.Now()
		if updated, err := e.Server.RenderSystemSections(ctx, lookup, spec); err == nil && updated != "" {
			prompt = updated
		}
		boundary := sessions.StepBoundary{
			RunID: claim.Request.RunID, StepIndex: index, TurnLimit: maxTurns,
			TurnID: newID("turn"), BranchTip: branchTip,
		}
		step, err := sessions.StepEntry("step_start", boundary)
		if err != nil {
			return err
		}
		start, err := handle.Append(ctx, step)
		if err != nil {
			return err
		}
		conversation := make([]any, 0, len(messages)+1)
		conversation = append(conversation, map[string]any{"role": "system", "content": prompt})
		for _, original := range messages {
			message, ok := original.(map[string]any)
			if !ok {
				conversation = append(conversation, original)
				continue
			}
			prepared, err := prepareModelImages(message, e.Workspace, lookup.SessionID, imageCache)
			if err != nil {
				return err
			}
			conversation = append(conversation, replayReasoning(prepared, spec.Provider))
		}
		tools := make([]any, 0, len(spec.Tools))
		for _, raw := range spec.Tools {
			var value any
			if json.Unmarshal(raw, &value) == nil {
				tools = append(tools, value)
			}
		}
		llmCtx, finishLLM := e.Tracing.Start(ctx, "llm.request", "llm.response", lookup.SessionID, claim.Request.RunID,
			map[string]any{"model": spec.Provider.Model, "message_count": len(conversation), "tool_count": len(tools)})
		var deltaSeq uint64
		answer, err := e.Model.Complete(llmCtx, llm.Request{
			URL: credentials.LLMAPIBase, APIKey: credentials.LLMAPIKey,
			Model: spec.Provider.Model, Messages: conversation, Tools: tools,
			Headers: credentials.LLMHeaders, ExtraBody: credentials.LLMExtraBody,
			MaxTokens: spec.Provider.MaxTokens, Temperature: spec.Provider.Temperature,
			TopP:           spec.Provider.TopP,
			ThinkingParams: spec.Provider.ThinkingParams,
		}, func(delta llm.DeltaEvent) {
			if delta.Reset {
				deltaSeq = 0
				_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: lookup.SessionID,
					Kind: "llm_reset", StepLogSeq: start.LogSeq})
				return
			}
			deltaSeq++
			payload, _ := json.Marshal(map[string]string{"content": delta.Content})
			_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: lookup.SessionID,
				Kind: "llm_delta", StepLogSeq: start.LogSeq, DeltaSeq: deltaSeq, Payload: payload})
		})
		if err != nil {
			finishLLM(map[string]any{"status": "error"})
			return err
		}
		finishLLM(map[string]any{"status": "ok", "content_len": len([]rune(answer.Content)), "tool_call_count": len(answer.ToolCalls)})
		assistant, err := appendMessage(ctx, handle, branchTip, answer)
		if err != nil {
			return err
		}
		branchTip = assistant.ID
		messages = append(messages, map[string]any{"role": answer.Role, "content": answer.Content,
			"tool_calls": answer.ToolCalls, "_reasoning": answer.Reasoning})
		for _, call := range answer.ToolCalls {
			var args map[string]any
			if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
				args = map[string]any{}
			}
			name := spec.ToolNames[call.Function.Name]
			displayName := name
			if displayName == "" {
				displayName = call.Function.Name
			}
			toolStarted := time.Now()
			toolCtx, finishTool := e.Tracing.Start(ctx, "tool.start", "tool.end", lookup.SessionID, claim.Request.RunID,
				map[string]any{"tool_name": displayName, "tool_call_id": call.ID, "argument_keys": argumentKeys(args)})
			var result ToolResult
			if name == "" {
				message := fmt.Sprintf("Tool '%s' is not registered. 请先调用加载工具来激活工具，然后再重试。", call.Function.Name)
				payload, _ := json.Marshal(map[string]string{"error": message})
				result = ToolResult{Output: string(payload), IsError: true}
			} else {
				result = tool.Call(toolCtx, name, call.ID, args)
			}
			toolStatus := "ok"
			if result.IsError || result.Interrupted {
				toolStatus = "error"
			}
			finishTool(map[string]any{"status": toolStatus, "is_error": result.IsError})
			if result.Interrupted {
				return errors.New("tool execution state is unknown")
			}
			commitFailed := false
			for _, record := range result.AppendRecords {
				if record.ID == "" {
					record.ID = newID("record")
				}
				if record.ParentID == "" {
					record.ParentID = branchTip
				}
				written, err := handle.Append(ctx, record)
				if err != nil {
					return err
				}
				branchTip = written.ID
				if written.Kind == "workspace_change" {
					if err := e.Server.CommitWorkspaceChange(ctx, lookup, written.ID); err != nil {
						result = ToolResult{Output: "工作目录变更未能确认，请检查当前目录后重试", IsError: true}
						commitFailed = true
						break
					}
				}
			}
			var content any = result.Output
			if len(result.ExtraContent) != 0 {
				parts := []any{map[string]any{"type": "text", "text": result.Output}}
				content = append(parts, result.ExtraContent...)
			}
			message := map[string]any{
				"role": "tool", "tool_call_id": call.ID,
				"name": displayName, "content": content,
			}
			if name != "" {
				message["_duration_ms"] = time.Since(toolStarted).Milliseconds()
				message["_started_at"] = toolStarted.UTC().Format(time.RFC3339Nano)
			}
			if result.IsError {
				message["_error"] = true
			}
			entry, err := appendMessage(ctx, handle, branchTip, message)
			if err != nil {
				return err
			}
			branchTip = entry.ID
			messages = append(messages, modelMessage(message))
			if commitFailed {
				stopRenew()
				if err := handle.End(ctx, "failed", "workspace_commit_failed"); err != nil {
					return err
				}
				handle = nil
				runStatus = "failed"
				return nil
			}
		}
		boundary.BranchTip = branchTip
		endStep, err := sessions.StepEntry("step_end", boundary)
		if err != nil {
			return err
		}
		if _, err = handle.Append(ctx, endStep); err != nil {
			return err
		}
		_ = start // durable step_start is also the delta cursor for future streaming.
		if len(answer.ToolCalls) == 0 {
			observability.Step("completed", time.Since(stepStarted))
			stopRenew()
			finished := handle
			handle = nil
			err := finished.End(ctx, "completed", "completed")
			if err == nil {
				runStatus = "completed"
			}
			return err
		}
		observability.Step("tools", time.Since(stepStarted))
	}
	stopRenew()
	finished := handle
	handle = nil
	err = finished.End(ctx, "failed", "max_turns")
	if err == nil {
		runStatus = "failed"
	}
	return err
}

func retryablePreclaim(err error) bool {
	var status *serverapi.StatusError
	if errors.As(err, &status) {
		return status.Code >= 500 || status.Code == 429
	}
	var network net.Error
	var request *url.Error
	return errors.Is(err, runner.ErrUserLimit) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, sessions.ErrHistoryBusy) ||
		errors.As(err, &network) || errors.As(err, &request)
}

func argumentKeys(arguments map[string]any) []string {
	keys := make([]string, 0, len(arguments))
	for key := range arguments {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// History stores UI metadata alongside messages. Providers receive only the
// OpenAI message fields; in particular _error and timing are projection data.
func modelMessage(message map[string]any) map[string]any {
	result := make(map[string]any)
	for _, key := range []string{"role", "content", "tool_calls", "tool_call_id", "name", "_reasoning"} {
		if value, ok := message[key]; ok {
			result[key] = value
		}
	}
	if runtime, ok := message["_runtime_content"]; ok {
		result["content"] = runtime
	}
	return result
}

func replayReasoning(message map[string]any, provider serverapi.Provider) map[string]any {
	copyMessage := make(map[string]any, len(message))
	for key, value := range message {
		copyMessage[key] = value
	}
	message = copyMessage
	reasoning, _ := message["_reasoning"].(string)
	delete(message, "_reasoning")
	if message["role"] != "assistant" || !provider.RequiresReasoningReplay {
		return message
	}
	if provider.ReplayAssistantReasoningContent {
		if reasoning != "" || message["tool_calls"] != nil {
			message["reasoning_content"] = reasoning
		}
	} else if reasoning != "" {
		message["reasoning"] = reasoning
	}
	return message
}

func prepareModelImages(message map[string]any, workspace, sessionID string, cache map[string]string) (map[string]any, error) {
	parts, ok := message["content"].([]any)
	if !ok {
		return message, nil
	}
	copyMessage := make(map[string]any, len(message))
	for key, value := range message {
		copyMessage[key] = value
	}
	copyParts := make([]any, len(parts))
	for index, value := range parts {
		part, ok := value.(map[string]any)
		if !ok || part["type"] != "image_url" {
			copyParts[index] = value
			continue
		}
		imageURL, ok := part["image_url"].(map[string]any)
		if !ok {
			copyParts[index] = value
			continue
		}
		url, _ := imageURL["url"].(string)
		if !strings.HasPrefix(url, "/api/sessions/") {
			copyParts[index] = value
			continue
		}
		prefix := "/api/sessions/" + sessionID + "/media/"
		if !strings.HasPrefix(url, prefix) {
			return nil, errors.New("image belongs to another session")
		}
		assetID := strings.TrimPrefix(url, prefix)
		encoded := cache[assetID]
		if encoded == "" {
			var err error
			encoded, err = sessions.ModelImageDataURL(workspace, sessionID, assetID)
			if err != nil {
				return nil, fmt.Errorf("load model image: %w", err)
			}
			cache[assetID] = encoded
		}
		imagePart := map[string]any{"url": encoded}
		if detail, ok := imageURL["detail"]; ok {
			imagePart["detail"] = detail
		}
		copyParts[index] = map[string]any{"type": "image_url", "image_url": imagePart}
	}
	copyMessage["content"] = copyParts
	return copyMessage, nil
}

func appendMessage(ctx context.Context, handle *runner.RunHandle, parent string, message any) (sessions.Entry, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return sessions.Entry{}, err
	}
	return handle.Append(ctx, sessions.Entry{
		Kind: "message", ID: newID("msg"), ParentID: parent,
		LoopName: "root", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: raw,
	})
}

func newID(prefix string) string {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return prefix + ":" + hex.EncodeToString(data[:])
}
