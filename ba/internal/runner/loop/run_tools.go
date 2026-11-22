package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type toolOutcome struct {
	result     ToolResult
	args       map[string]any
	panicValue any
}
type scheduledTool struct {
	call              llm.ToolCall
	name, displayName string
	started           time.Time
	done              chan toolOutcome
	outcome           *toolOutcome // Received by the owner; retained until a final message is durable.
	after             []*scheduledTool
	launch            func(*ToolResult)
	settled, proceed  bool
}

func (r *runState) startTool(call llm.ToolCall, failure *ToolResult, after []*scheduledTool) *scheduledTool {
	inputCtx := r.workCtx
	var args map[string]any
	if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
		args = map[string]any{}
	}
	name := resolveToolName(r.spec.ToolNames, call.Function.Name)
	display := name
	if display == "" {
		display = call.Function.Name
	}
	task := &scheduledTool{call: call, name: name, displayName: display, done: make(chan toolOutcome, 1), after: after}
	if r.activeTools == nil {
		r.activeTools = map[*scheduledTool]bool{}
	}
	r.activeTools[task] = true
	logLine := fmt.Sprintf("%d. %s", len(r.toolCallLog)+1, display)
	switch display {
	case plan.SetTool, plan.MarkTool, "plan_set", "plan_mark":
		// The turn-limit summary may be shared. Keep private plan arguments out of it.
	default:
		logLine += " - " + clipText(call.Function.Arguments, 80)
	}
	r.toolCallLog = append(r.toolCallLog, logLine)
	task.launch = func(blocked *ToolResult) {
		if blocked != nil && (failure == nil || inputCtx.Err() != nil) {
			failure = blocked
		}

		task.started = time.Now()
		ctx, finish := r.e.Tracing.Start(inputCtx, "tool.start", "tool.end", r.lookup.SessionID, r.claim.Request.RunID,
			map[string]any{"tool_name": display, "tool_call_id": call.ID, "argument_keys": argumentKeys(args)})
		// Capture the parent conversation before the owner proceeds to another step.
		e, hook, tool, sid := r.e, r.hookRunner, r.tool, r.lookup.SessionID
		spec, credentials, env, handle, runID, tip := r.spec, r.credentials, r.env, r.handle, r.claim.Request.RunID, r.branchTip
		messages := append([]any(nil), r.messages...)
		wake := r.toolWake
		invoke := func() {
			out := toolOutcome{args: args}
			defer func() {
				out.panicValue = recover()
				status := "ok"
				if out.result.IsError || out.result.Interrupted || out.panicValue != nil {
					status = "error"
				}
				finish(map[string]any{"status": status, "is_error": out.result.IsError})
				task.done <- out
				select {
				case wake <- struct{}{}:
				default:
				}
			}()
			switch {
			case ctx.Err() != nil:
				out.result = ToolResult{Output: "已停止", IsError: true}
			case failure != nil:
				out.result = *failure
			case name == "":
				payload, _ := json.Marshal(map[string]string{"error": fmt.Sprintf("Tool '%s' is not registered.", call.Function.Name)})
				out.result = ToolResult{Output: string(payload), IsError: true}
			case !plan.AllowsTool(spec.Mode, name):
				out.result = ToolResult{Output: plan.UnavailableMessage(spec.Mode), IsError: true}
			case name == plan.SetTool || name == plan.MarkTool:
				if plan.IsToolDisabled(spec.DisableTools, name) {
					out.result = ToolResult{Output: "当前会话未提供此工具", IsError: true}
				} else {
					out.result = r.applyPlanTool(name, call.Function.Arguments)
				}
			case name == "fork:Agent":
				out.result, out.args = callWithHooks(ctx, hook, sid, name, args, func(args map[string]any) ToolResult {
					childTool, err := e.NewTools(ctx, spec, credentials, env)
					if err != nil {
						return ToolResult{Output: "子智能体执行环境暂不可用", IsError: true}
					}
					defer childTool.Close()
					return e.runChild(ctx, handle, childTool, spec, credentials, runID, tip, messages, call.ID, args)
				})
			case name == "workflow:run":
				out.result, out.args = callWithHooks(ctx, hook, sid, name, args, func(args map[string]any) ToolResult {
					return e.runWorkflow(ctx, handle, tool, spec, credentials, env, runID, tip, messages, call.ID, args)
				})
			default:
				out.result, out.args = callTool(ctx, tool, hook, sid, "root", name, call.ID, args, spec.ToolIntentOnly[name])
			}
		}
		if name == plan.SetTool || name == plan.MarkTool {
			invoke()
		} else {
			go invoke()
		}
	}
	r.startReadyTools()
	return task
}

// The owner launches dependents only after committing their predecessors. Capture
// branch and message snapshots at that point, including confirmed workspace changes.
func (r *runState) startReadyTools() {
	for task := range r.activeTools {
		if task.launch == nil {
			continue
		}
		var blocked *ToolResult
		if r.workCtx.Err() != nil {
			blocked = &ToolResult{Output: "已停止", IsError: true}
		} else {
			ready := true
			for _, previous := range task.after {
				if !previous.settled {
					ready = false
					break
				}
				if !previous.proceed {
					blocked = &ToolResult{Output: "前序工具未能继续，后续工具未执行", IsError: true}
				}
			}
			if !ready {
				continue
			}
		}
		// Eligibility cannot become true again after a predecessor blocked this task.
		task.proceed = blocked == nil
		launch := task.launch
		task.launch = nil
		launch(blocked)
	}
}

func (r *runState) awaitTool(task *scheduledTool) (toolOutcome, bool) {
	var stopped <-chan struct{}
	if r.workCtx != nil {
		stopped = r.workCtx.Done()
	}
	for {
		// Fast batches must observe input even when each result is immediately ready.
		for draining := true; draining; {
			select {
			case notice := <-r.steers:
				r.acceptSteer(notice)
			default:
				draining = false
			}
		}
		// A result already available wins over a concurrent input or deadline.
		select {
		case out := <-task.done:
			return out, true
		default:
		}
		var timer *time.Timer
		var deadline <-chan time.Time
		if !r.steerDeadline.IsZero() {
			timer = time.NewTimer(time.Until(r.steerDeadline))
			deadline = timer.C
		}
		select {
		case out := <-task.done:
			if timer != nil {
				timer.Stop()
			}
			return out, true
		case <-stopped:
			if timer != nil {
				timer.Stop()
			}
			return toolOutcome{}, false
		case notice := <-r.steers:
			if timer != nil {
				timer.Stop()
			}
			r.acceptSteer(notice)
		case <-deadline:
			select {
			case out := <-task.done:
				return out, true
			default:
				return toolOutcome{}, false
			}
		}
	}
}

func (r *runState) runToolBatch(answer llm.Message, failures map[string]ToolResult) (pause, terminal map[string]any, finished bool, err error) {
	tasks := map[int]*scheduledTool{}
	recordUnscheduled := func(from int) error {
		result := ToolResult{Output: "已停止，未执行", IsError: true}
		var writeErr error
		for j := from; j < len(answer.ToolCalls); j++ {
			if tasks[j] != nil {
				continue
			}
			call := answer.ToolCalls[j]
			name := resolveToolName(r.spec.ToolNames, call.Function.Name)
			display := name
			if display == "" {
				display = call.Function.Name
			}
			task := &scheduledTool{call: call, name: name, displayName: display}
			writeErr = errors.Join(writeErr, r.recordTool(r.ctx, r.handle, task, result, false))
		}
		return writeErr
	}
	yieldRemaining := false
	var earlier []*scheduledTool
	for i, call := range answer.ToolCalls {
		if r.workCtx != nil && r.workCtx.Err() != nil && tasks[i] == nil {
			return pause, terminal, false, recordUnscheduled(i)
		}
		if _, started := tasks[i]; !started {
			end := i + 1
			if r.spec.ToolNames[call.Function.Name] == "fork:Agent" {
				for end < len(answer.ToolCalls) && r.spec.ToolNames[answer.ToolCalls[end].Function.Name] == "fork:Agent" {
					end++
				}
			}
			after := earlier
			earlier = nil
			for j := i; j < end; j++ {
				var failure *ToolResult
				if f, ok := failures[answer.ToolCalls[j].ID]; ok {
					failure = &f
				}
				if pause != nil || terminal != nil {
					f := ToolResult{Output: "正在等待用户回答，其余工具未执行", IsError: true}
					if terminal != nil {
						f.Output = "已提交最终结果，其余工具未执行"
					}
					failure = &f
				}
				tasks[j] = r.startTool(answer.ToolCalls[j], failure, after)
				earlier = append(earlier, tasks[j])
			}
		}
		task := tasks[i]
		var out toolOutcome
		completed := false
		if yieldRemaining {
			select {
			case out = <-task.done:
				completed = true
			default:
			}
		} else {
			out, completed = r.awaitTool(task)
		}
		yieldRemaining = yieldRemaining || !r.steerDeadline.IsZero()
		if !completed {
			r.pendingTools = append(r.pendingTools, task)
			if r.workCtx.Err() != nil {
				return pause, terminal, false, recordUnscheduled(i + 1)
			}
			placeholder := ToolResult{Output: `{"_tool_pending":true,"message":"工具仍在执行，完成后会自动提供结果，请先处理用户的新消息。"}`}
			if err := r.recordTool(r.ctx, r.handle, task, placeholder, true); err != nil {
				return pause, terminal, true, err
			}
			continue
		}
		if finished, err = r.commitTool(task, out); finished || err != nil {
			if out.result.Interrupted {
				err = errors.Join(err, recordUnscheduled(i+1))
			}
			return pause, terminal, finished, err
		}
		pause, terminal = r.pendingPause, r.pendingTerminal
	}
	r.steerDeadline = time.Time{}
	return pause, terminal, false, nil
}

func (r *runState) collectTools() (bool, error) {
	pending := r.pendingTools
	r.pendingTools = nil
	for i, task := range pending {
		select {
		case out := <-task.done:
			finished, err := r.commitTool(task, out)
			if finished || err != nil {
				r.pendingTools = append(r.pendingTools, pending[i+1:]...)
				return finished, err
			}
		default:
			r.pendingTools = append(r.pendingTools, task)
		}
	}
	return false, nil
}

// Keep the run owner until its remaining tools can deliver their real results.
func (r *runState) awaitToolsOrInput() {
	for len(r.pendingTools) > 0 {
		select {
		case <-r.toolWake:
			for _, task := range r.pendingTools {
				if len(task.done) > 0 {
					return
				}
			}
		case notice := <-r.steers:
			if r.acceptSteer(notice) {
				return
			}
		case <-r.workCtx.Done():
			return
		}
	}
}

func (r *runState) joinTools() {
	r.startReadyTools()
	for task := range r.activeTools {
		if task.outcome == nil {
			select {
			case <-task.done:
			default:
			}
		}
		delete(r.activeTools, task)
	}
	r.pendingTools = nil
}

// Cleanup must not retain a runner slot after its history owner is released.
func (r *runState) closeEnvironment() {
	if r.tool == nil {
		return
	}
	tool := r.tool
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() { _ = recover() }()
		_ = tool.Close()
	}()
	grace := r.e.ToolStopGrace
	if grace <= 0 {
		grace = 5 * time.Second
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		if r.e.Logger != nil {
			r.e.Logger.Warn("tool environment cleanup timed out", "session_id", r.lookup.SessionID)
		}
	}
}

// Finish deferred result rows before releasing the run's history owner.
func (r *runState) closeTools(ctx context.Context, owned *runner.RunHandle) error {
	r.cancelWork()
	r.startReadyTools()
	grace := r.e.ToolStopGrace
	if grace <= 0 {
		grace = 5 * time.Second
	}
	joinCtx, cancel := context.WithTimeout(ctx, grace)
	defer cancel()
	var writeErr error
	for task := range r.activeTools {
		out := task.outcome
		if out == nil {
			select {
			case received := <-task.done:
				out = &received
			case <-joinCtx.Done():
				out = &toolOutcome{result: ToolResult{Output: unknownToolOutcome, IsError: true, Interrupted: true}}
			}
		}
		result := out.result
		if task.outcome != nil {
			// A previous commit failed. Preserve its output, but never replay
			// append records or workspace changes that may already be applied.
			result = ToolResult{Output: "工具结果未能完整保存。\n" + result.Output, IsError: true, CompletedEvidence: result.CompletedEvidence}
		}
		if out.panicValue != nil || out.result.Interrupted {
			result = ToolResult{Output: unknownToolOutcome, IsError: true, Interrupted: true, CompletedEvidence: result.CompletedEvidence}
		}
		task.outcome = out
		writeErr = errors.Join(writeErr, r.recordTool(ctx, owned, task, result, false))
	}
	r.pendingTools = nil
	return writeErr
}

func (r *runState) commitTool(task *scheduledTool, out toolOutcome) (bool, error) {
	task.outcome = &out
	// Dependents need the confirmed workspace and control outcome, not just execution completion.
	defer func() {
		task.settled = true
		r.startReadyTools()
	}()
	eligible := task.proceed
	task.proceed = false
	if out.panicValue != nil {
		panic(out.panicValue)
	}
	result, args := out.result, out.args
	if task.name == "fork:Agent" && result.Pause != nil {
		r.pendingPause = result.Pause
		delete(r.activeTools, task) // Child continuation owns the eventual root result.
		task.outcome = nil
		return false, nil
	}
	name := task.name
	e := r.e
	if name == "builtin:BgBash" && !result.IsError && !result.Interrupted && args != nil {
		e.publishBackgroundStarted(r.workCtx, r.lookup.SessionID, "root", args, result)
	}
	if result.Interrupted {
		return true, errors.New("tool execution state is unknown")
	}
	if err := r.recordTool(r.ctx, r.handle, task, result, false); err != nil {
		if errors.Is(err, errWorkspaceCommit) {
			return true, r.endRun(sessions.RunOutcome{Status: "failed", FinishReason: "workspace_commit_failed"})
		}
		return true, err
	}
	if result.Pause != nil {
		r.pendingPause = result.Pause
	}
	if result.Terminal != nil {
		r.pendingTerminal = result.Terminal
	}
	task.proceed = eligible && result.Pause == nil && result.Terminal == nil
	return false, nil
}

func (r *runState) recordTool(ctx context.Context, owned *runner.RunHandle, task *scheduledTool, result ToolResult, pending bool) error {
	call, name, displayName, toolStarted := task.call, task.name, task.displayName, task.started
	e := r.e
	var err error
	var commitFailed bool
	r.branchTip, err = commitToolRecords(ctx, owned, r.tool, e.Server, r.lookup, "root", r.branchTip, &result)
	if err != nil {
		if errors.Is(err, errWorkspaceCommit) {
			result = ToolResult{Output: "工作目录变更未能确认，请检查当前目录后重试", IsError: true}
			commitFailed = true
		} else {
			return err
		}
	}
	message := toolResultMessage(call.ID, displayName, result)
	if pending {
		message["_tool_pending"] = true
	}
	if result.Pause != nil {
		message["_pause_tool_data"] = result.Pause
	}
	if result.Terminal != nil {
		message["_terminal_result"] = result.Terminal
	}
	if name != "" && !toolStarted.IsZero() {
		message["_duration_ms"] = time.Since(toolStarted).Milliseconds()
		message["_started_at"] = toolStarted.UTC().Format("2006-01-02T15:04:05.000000+00:00")
	}
	if result.IsError {
		message["_error"] = true
	}
	if result.Interrupted {
		message["_result_unknown"] = true
	}
	if origin, ok := result.Metadata["skill_origin"].(map[string]any); ok {
		message["_skill_origin"] = origin
	}
	attachEvidence(ctx, message, result, "root", r.branchTip)
	applyWorkspaceMetadata(message, result.Metadata)
	presentation := toolResultPresentation(message, result)
	entry, err := appendMessage(ctx, owned, r.branchTip, message)
	if err != nil {
		return err
	}
	r.branchTip = entry.ID
	if !pending {
		delete(r.activeTools, task)
		task.outcome = nil
	}
	if projected, ok := entryModelMessage(entry); ok {
		r.messages = append(r.messages, projected)
	} else {
		r.messages = append(r.messages, modelMessage(message))
	}
	r.branchTip, err = appendToolPresentation(ctx, owned, "root", r.branchTip, presentation)
	if err != nil {
		return err
	}

	if (name == plan.SetTool || name == plan.MarkTool) && len(result.AppendRecords) > 0 {
		r.planChanged = true
	}
	if commitFailed {
		return errWorkspaceCommit
	}
	if !pending && serverapi.IsSubagentTool(name) {
		return r.projectSubagentRoster(ctx)
	}
	return nil
}
