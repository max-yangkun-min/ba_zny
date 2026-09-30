package loop

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type workflowServer interface {
	PrepareWorkflow(context.Context, serverapi.Lookup, string, map[string]any) (serverapi.WorkflowRun, error)
	FinishWorkflow(context.Context, serverapi.Lookup, string) error
}

type workflowTool interface {
	ExecuteWorkflow(context.Context, serverapi.WorkflowRun, string, func(map[string]any)) ToolResult
}

type workflowAgentCommand struct {
	WorkflowRunID string `json:"workflow_run_id"`
	SessionID     string `json:"session_id"`
	UserID        string `json:"user_id"`
	Prompt        string `json:"prompt"`
	Description   string `json:"description"`
	Skill         string `json:"skill"`
	MaxTurns      int    `json:"max_turns"`
}

func (e *Engine) runWorkflow(ctx context.Context, handle *runner.RunHandle, tool Tool,
	spec serverapi.RunSpec, credential serverapi.Credential, env map[string]string,
	runID, parentTip string, parentMessages []any, callID string, args map[string]any) ToolResult {
	server, ok := e.Server.(workflowServer)
	if !ok {
		return ToolResult{Output: "工作流服务暂不可用", IsError: true}
	}
	executor, ok := tool.(workflowTool)
	if !ok {
		return ToolResult{Output: "当前运行时不支持执行工作流", IsError: true}
	}
	name, _ := args["name"].(string)
	name = strings.TrimSpace(name)
	if name == "" {
		return ToolResult{Output: "name 参数必填", IsError: true}
	}
	inputs, _ := args["inputs"].(map[string]any)
	lookup := serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID}
	prepared, err := server.PrepareWorkflow(ctx, lookup, name, inputs)
	if err != nil {
		message := "工作流准备失败，请稍后重试"
		if status, ok := err.(*serverapi.StatusError); ok && (status.Code == 404 || status.Code == 422) {
			var body struct {
				Detail string `json:"detail"`
			}
			if json.Unmarshal([]byte(status.Body), &body) == nil && body.Detail != "" {
				message = body.Detail
			}
		}
		return ToolResult{Output: message, IsError: true}
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = server.FinishWorkflow(cleanup, lookup, prepared.RunID)
	}()
	publish := func(kind string, payload map[string]any) {
		payload["workflow_run_id"] = prepared.RunID
		encoded, _ := json.Marshal(payload)
		publishCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer done()
		_ = e.Redis.Publish(publishCtx, runner.Event{SessionID: spec.SessionID, Kind: kind, Payload: encoded})
	}
	appendBoundary := func(kind string, payload map[string]any) error {
		payload["workflow_run_id"] = prepared.RunID
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		writeCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer done()
		anchor, _ := json.Marshal(parentTip)
		_, err = handle.Append(writeCtx, sessions.Entry{Kind: kind, LoopName: "root",
			Extra: map[string]json.RawMessage{"data": encoded, "parent_tip": anchor}})
		return err
	}
	if err := appendBoundary("workflow_run_started", map[string]any{"tool_call_id": callID, "name": name}); err != nil {
		return ToolResult{Interrupted: true}
	}
	workflowCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	finished := make(chan ToolResult, 1)
	go func() {
		finished <- executor.ExecuteWorkflow(workflowCtx, prepared, name, func(payload map[string]any) {
			kind := "workflow:log"
			if payload["event"] == "step" {
				kind = "workflow:step"
			}
			delete(payload, "event")
			publish(kind, payload)
		})
	}()
	var agents sync.WaitGroup
	semaphore := make(chan struct{}, 8)
	started := 0
	lastCommand := "0"
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case result := <-finished:
			cancel()
			agents.Wait()
			status := "done"
			if ctx.Err() != nil {
				status = "cancelled"
			} else if result.IsError || result.Interrupted {
				status = "error"
			}
			if err := appendBoundary("workflow_run_ended", map[string]any{"status": status}); err != nil {
				return ToolResult{Interrupted: true}
			}
			return result
		case <-ctx.Done():
			cancel()
			<-finished
			agents.Wait()
			if err := appendBoundary("workflow_run_ended", map[string]any{"status": "cancelled"}); err != nil {
				return ToolResult{Interrupted: true}
			}
			return ToolResult{Interrupted: true}
		case <-ticker.C:
			commands, readErr := e.Redis.ReadCommandsAfter(ctx, spec.SessionID, lastCommand)
			if readErr != nil {
				continue
			}
			for _, command := range commands {
				lastCommand = command.ID
				if command.Command.Kind != "workflow_agent" {
					continue
				}
				var request workflowAgentCommand
				if json.Unmarshal(command.Command.Payload, &request) != nil || request.WorkflowRunID != prepared.RunID ||
					request.SessionID != spec.SessionID || request.UserID != spec.UserID {
					// A session runs one workflow at a time. An unmatched callback cannot
					// acquire a child here; remove it so it cannot fill the command stream.
					replyCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
					if e.Redis.ReplyWorkflowAgent(replyCtx, command.Command.ID, "工作流已结束或回调无效", true) == nil {
						_ = e.Redis.AckCommand(replyCtx, spec.SessionID, command.ID)
					}
					done()
					continue
				}
				started++
				agents.Add(1)
				go func(command runner.PendingCommand, request workflowAgentCommand, tooMany bool) {
					defer agents.Done()
					output, failed := "", false
					if tooMany {
						output, failed = "工作流子智能体累计超过 500", true
					} else {
						select {
						case semaphore <- struct{}{}:
							defer func() { <-semaphore }()
						case <-workflowCtx.Done():
							output, failed = "工作流已取消", true
						}
						if workflowCtx.Err() != nil {
							output, failed = "工作流已取消", true
						} else {
							childTool, openErr := e.NewTools(workflowCtx, spec, credential, env)
							if openErr != nil {
								output, failed = "子智能体执行环境暂不可用", true
							} else {
								defer childTool.Close()
								description := request.Description
								if description == "" {
									description = "工作流步骤"
								}
								result := e.runChild(workflowCtx, handle, childTool, spec, credential, runID,
									parentTip, parentMessages, callID, map[string]any{
										"description": description, "prompt": request.Prompt,
										"skill_id": request.Skill, "max_turns": request.MaxTurns, "_workflow": true,
									})
								output, failed = result.Output, result.IsError || result.Interrupted || result.Pause != nil
							}
						}
					}
					replyCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
					defer done()
					if replyErr := e.Redis.ReplyWorkflowAgent(replyCtx, command.Command.ID, output, failed); replyErr == nil {
						_ = e.Redis.AckCommand(replyCtx, spec.SessionID, command.ID)
					}
				}(command, request, started > 500)
			}
		}
	}
}
