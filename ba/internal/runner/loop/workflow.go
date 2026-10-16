package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)


type workflowServer interface {
	PrepareFlow(context.Context, serverapi.Lookup, string, string, map[string]any) (serverapi.FlowPlan, error)
}

type workflowTool interface {
	RunFlowCommand(ctx context.Context, text string, env map[string]string, timeout time.Duration) (string, *int, bool, error)
}

const (
	flowTimeout       = time.Hour
	flowStepTimeout   = 300 * time.Second
	flowForksParallel = 8
	flowForksTotal    = 500
	flowTextCap       = 4096
	flowValueCap      = 64 * 1024
	// All values one command references, together: Linux refuses (E2BIG) an
	// exec whose argv+environment passes ARG_MAX (2 MiB here), and the run's
	// own environment needs room too.
	flowStepEnvCap     = 512 * 1024
	flowLineBudget     = 16 * 1024
	flowEventsPerRun   = 2000
	flowChoiceQuestion = "\n\n只回答 yes 或 no,不要其他内容。"
)

var flowRef = regexp.MustCompile(`\{\{([a-z][a-z0-9_]{0,31})\}\}`)

var flowStepKind = map[string]string{"agent": "agent", "command": "step", "parallel": "parallel", "choice": "choice", "end": "end"}

type flowStepFailed struct {
	step *serverapi.FlowStep
	msg  string
}

func (f *flowStepFailed) Error() string { return f.msg }

type flowStop struct{ output string }

// ErrFlowInterrupted means a step's outcome is unknown (the execution channel
// dropped, a stop went unconfirmed, a child run was interrupted): the run
// must stop like any interrupted tool, not report an ordinary failed step and
// let the model carry on while the command may still be running.
var ErrFlowInterrupted = errors.New("flow step interrupted")

func (f *flowStop) Error() string { return "flow stopped" }

type flowRun struct {
	e             *Engine
	handle        *runner.RunHandle
	spec          serverapi.RunSpec
	credential    serverapi.Credential
	toolEnv       map[string]string
	runID         string
	parentTip     string
	callID        string
	executor      workflowTool
	plan          serverapi.FlowPlan
	workflowRunID string
	publish       func(kind string, payload map[string]any)
	record        func(kind string, payload map[string]any) error
	forks         chan struct{}

	mu        sync.Mutex
	values    map[string]string
	order     int
	announced map[string]int
	logSeqs   map[string]int
	lines     []string
	lineChars int
	emitted   int
	started   int
}

func (e *Engine) runWorkflow(ctx context.Context, handle *runner.RunHandle, tool Tool,
	spec serverapi.RunSpec, credential serverapi.Credential, env map[string]string,
	runID, parentTip string, parentMessages []any, callID string, args map[string]any) ToolResult {
	server, ok := e.Server.(workflowServer)
	if !ok {
		return ToolResult{Output: "固定流程服务暂不可用", IsError: true}
	}
	executor, ok := tool.(workflowTool)
	if !ok {
		return ToolResult{Output: "当前运行时不支持执行固定流程", IsError: true}
	}
	skillID, _ := args["skill_id"].(string)
	skillID = strings.TrimSpace(skillID)
	if skillID == "" {
		return ToolResult{Output: "skill_id 必填:要运行哪个技能的固定流程", IsError: true}
	}
	flow, _ := args["flow"].(string)
	if flow = strings.TrimSpace(flow); flow == "" {
		flow = "main"
	}
	inputs, _ := args["inputs"].(map[string]any)
	plan, err := server.PrepareFlow(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID}, skillID, flow, inputs)
	if err != nil {
		message := "固定流程准备失败,请稍后重试"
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
	workflowRunID := strings.TrimPrefix(newID("go"), "go:")[:12]
	f := &flowRun{e: e, handle: handle, spec: spec, credential: credential, toolEnv: env, runID: runID,
		parentTip: parentTip, callID: callID, executor: executor, plan: plan,
		workflowRunID: workflowRunID, forks: make(chan struct{}, flowForksParallel),
		values: map[string]string{}, announced: map[string]int{}, logSeqs: map[string]int{}}
	for key, value := range plan.Ctx {
		f.values[key] = value
	}
	f.publish = func(kind string, payload map[string]any) {
		payload["workflow_run_id"] = workflowRunID
		encoded, _ := json.Marshal(payload)
		publishCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer done()
		_ = e.Redis.Publish(publishCtx, runner.Event{SessionID: spec.SessionID, Kind: kind, Payload: encoded})
	}
	f.record = func(kind string, payload map[string]any) error {
		payload["workflow_run_id"] = workflowRunID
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
	if err := f.record("workflow_run_started", map[string]any{"tool_call_id": callID, "name": plan.Label}); err != nil {
		return ToolResult{Interrupted: true}
	}
	result, status := f.run(ctx)
	if err := f.record("workflow_run_ended", map[string]any{"status": status}); err != nil {
		return ToolResult{Interrupted: true}
	}
	return result
}

func (f *flowRun) run(parent context.Context) (ToolResult, string) {
	ctx, cancel := context.WithTimeout(parent, flowTimeout)
	defer cancel()
	last, err := f.runSteps(ctx, f.plan.Steps)
	var stop *flowStop
	stopped := errors.As(err, &stop)
	if stopped {
		last, err = stop.output, nil
	}
	if err != nil {
		var failed *flowStepFailed
		switch {
		case errors.As(err, &failed):
			return failStatus(f.fail(failed.step, failed.msg))
		case parent.Err() != nil, errors.Is(err, ErrFlowInterrupted):
			return ToolResult{Interrupted: true}, "cancelled"
		case ctx.Err() != nil:
			return failStatus(f.fail(nil, fmt.Sprintf("流程超时(%.0fs)", flowTimeout.Seconds())))
		default:
			return failStatus(f.fail(nil, clipRunes(err.Error(), 2000)))
		}
	}
	final := last
	if strings.TrimSpace(f.plan.Result) != "" && !stopped {
		final = strings.TrimSpace(f.format(f.plan.Result))
	}
	f.mu.Lock()
	body := strings.Join(f.lines, "\n")
	f.mu.Unlock()
	tail := body
	if final != "" {
		tail = body + "\n" + lastRunes(final, 4000)
	}
	return ToolResult{Output: f.plan.Label + "的固定流程已完成。\n" + f.plan.Note + tail,
		Metadata: map[string]any{"workflow_run_id": f.workflowRunID}}, "done"
}

func failStatus(result ToolResult) (ToolResult, string) {
	if result.Interrupted {
		return result, "cancelled"
	}
	return result, "error"
}

func (f *flowRun) fail(step *serverapi.FlowStep, message string) ToolResult {
	if step != nil {
		seq := f.log(step.ID, "失败: "+message)
		f.mu.Lock()
		f.logSeqs[step.ID] = seq
		f.mu.Unlock()
		if f.persist(step, "error", message) != nil {
			return ToolResult{Interrupted: true}
		}
	}
	f.mu.Lock()
	body := strings.Join(f.lines, "\n")
	f.mu.Unlock()
	return ToolResult{Output: body + "\n" + f.plan.Label + "的固定流程执行失败: " + message, IsError: true}
}

func (f *flowRun) runSteps(ctx context.Context, steps []serverapi.FlowStep) (string, error) {
	last := ""
	for i := range steps {
		out, err := f.runStep(ctx, &steps[i])
		if err != nil {
			return "", err
		}
		last = out
	}
	return last, nil
}

func (f *flowRun) runStep(ctx context.Context, step *serverapi.FlowStep) (string, error) {
	var out string
	var err error
	switch step.Type {
	case "agent":
		f.announce(step, "(子智能体)")
		out, err = f.agent(ctx, step, f.format(step.Prompt))
	case "command":
		f.announce(step, "")
		var output string
		var code *int
		output, code, err = f.command(ctx, step, step.Shell, step.Refs)
		if err == nil && (code == nil || *code != 0) {
			exit := -1
			if code != nil {
				exit = *code
			}
			err = &flowStepFailed{step, fmt.Sprintf("命令步骤失败 (exit %d): %s", exit, clipRunes(strings.TrimSpace(output), 2000))}
		}
		if err == nil {
			out = strings.TrimSpace(output)
			seq := f.log(step.ID, "  └ 输出: "+orEmpty(shownOutput(out)))
			f.mu.Lock()
			f.logSeqs[step.ID] = seq
			f.mu.Unlock()
		}
	case "parallel":
		f.announce(step, fmt.Sprintf("(并行 %d 分支)", len(step.Branches)))
		out, err = f.parallel(ctx, step)
	case "choice":
		f.announce(step, "(条件判断)")
		out, err = f.choice(ctx, step)
	case "end":
		f.announce(step, "")
		err = &flowStop{output: f.format(step.Output)}
	default:
		err = &flowStepFailed{step, "未知步骤类型: " + step.Type}
	}
	var stop *flowStop
	var failed *flowStepFailed
	switch {
	case err == nil:
		f.setValue(step.ID, out)
		if f.persist(step, "done", out) != nil {
			return "", ErrFlowInterrupted
		}
		return out, nil
	case errors.As(err, &stop):
		f.setValue(step.ID, stop.output)
		if f.persist(step, "done", stop.output) != nil {
			return "", ErrFlowInterrupted
		}
	case errors.As(err, &failed):
		if failed.step != step {
			if f.persist(step, "error", "") != nil {
				return "", ErrFlowInterrupted
			}
		}
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		if f.persist(step, "error", "") != nil {
			return "", ErrFlowInterrupted
		}
	case ctx.Err() != nil, errors.Is(err, ErrFlowInterrupted):
		_ = f.persist(step, "cancelled", "")
	}
	return "", err
}

func (f *flowRun) agent(ctx context.Context, step *serverapi.FlowStep, prompt string) (string, error) {
	f.mu.Lock()
	if f.started >= flowForksTotal {
		f.mu.Unlock()
		return "", &flowStepFailed{step, fmt.Sprintf("子智能体步骤失败: 工作流子智能体累计超过 %d", flowForksTotal)}
	}
	f.started++
	f.mu.Unlock()
	select {
	case f.forks <- struct{}{}:
		defer func() { <-f.forks }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	childTool, err := f.e.NewTools(ctx, f.spec, f.credential, f.toolEnv)
	if err != nil {
		return "", &flowStepFailed{step, "子智能体步骤失败: 子智能体执行环境暂不可用"}
	}
	defer childTool.Close()
	description := step.Description
	if description == "" {
		description = "工作流步骤"
	}
	result := f.e.runChild(ctx, f.handle, childTool, f.spec, f.credential, f.runID, f.parentTip, nil, f.callID,
		map[string]any{"description": description, "prompt": prompt + flowStepNote(step.Skill != ""), "skill_id": step.Skill, "max_turns": 60, "_workflow": true})
	if result.Interrupted {
		return "", ErrFlowInterrupted
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	output := result.Output
	if result.Pause != nil {
		output = "工作流步骤不支持交互暂停,已按失败处理"
	}
	if result.IsError || result.Pause != nil {
		return "", &flowStepFailed{step, clipRunes("子智能体步骤失败: "+output, 4000)}
	}
	return strings.TrimSpace(output), nil
}

func (f *flowRun) command(ctx context.Context, step *serverapi.FlowStep, shell string, refs []string) (string, *int, error) {
	env := make(map[string]string, len(f.toolEnv)+len(refs)+1)
	for key, value := range f.toolEnv {
		env[key] = value
	}
	if dir, ok := f.plan.Env["BLADE_SKILL_DIR"]; ok {
		env["BLADE_SKILL_DIR"] = dir
	}
	total := 0
	f.mu.Lock()
	for _, ref := range refs {
		value := clipBytes(f.values[ref], flowValueCap)
		env["BLADE_STEP_"+ref] = value
		total += len(value)
	}
	f.mu.Unlock()
	if total > flowStepEnvCap {
		return "", nil, &flowStepFailed{step, fmt.Sprintf(
			"命令步骤引用的前序结果合计 %d 字节,超过上限 %d 字节;请少引用几个,或让前序步骤把结果写进文件再读",
			total, flowStepEnvCap)}
	}
	output, code, timedOut, err := f.executor.RunFlowCommand(ctx, "("+shell+"\n)", env, flowStepTimeout)
	if err != nil {
		if ctx.Err() != nil && !errors.Is(err, ErrFlowInterrupted) {
			return "", nil, ctx.Err()
		}
		if errors.Is(err, ErrFlowInterrupted) {
			return "", nil, err
		}
		return "", nil, &flowStepFailed{step, clipRunes("命令步骤执行失败: "+err.Error(), 2000)}
	}
	if timedOut {
		return "", nil, &flowStepFailed{step, fmt.Sprintf("命令步骤 %s 超时(%ds): %s", step.ID, int(flowStepTimeout.Seconds()), clipRunes(step.Command, 200))}
	}
	return clipBytes(output, flowValueCap), code, nil
}

func (f *flowRun) parallel(ctx context.Context, step *serverapi.FlowStep) (string, error) {
	branchCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make([]string, len(step.Branches))
	errs := make([]error, len(step.Branches))
	var wg sync.WaitGroup
	for i := range step.Branches {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = f.runSteps(branchCtx, step.Branches[i])
			if errs[i] != nil {
				cancel()
			}
		}(i)
	}
	wg.Wait()
	for _, err := range errs {
		if errors.Is(err, ErrFlowInterrupted) {
			return "", err
		}
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	for _, err := range errs {
		if err != nil && !errors.Is(err, context.Canceled) {
			return "", err
		}
	}
	return strings.Join(results, "\n"), nil
}

func (f *flowRun) choice(ctx context.Context, step *serverapi.FlowStep) (string, error) {
	ok := false
	if strings.TrimSpace(step.Shell) != "" {
		_, code, err := f.command(ctx, step, step.Shell, step.Refs)
		if err != nil {
			return "", err
		}
		ok = code != nil && *code == 0
	} else {
		answer, err := f.agent(ctx, step, f.format(step.Prompt)+flowChoiceQuestion)
		if err != nil {
			return "", err
		}
		ok = strings.HasPrefix(strings.ToLower(strings.TrimSpace(answer)), "yes")
	}
	switch {
	case ok:
		return f.runSteps(ctx, step.Then)
	case step.ElseStop:
		return "", &flowStop{output: f.format(step.ElseOutput)}
	case len(step.Else) > 0:
		return f.runSteps(ctx, step.Else)
	}
	return "", nil
}


func (f *flowRun) next() int {
	f.order++
	return f.order
}

func (f *flowRun) keepLine(text string) {
	if f.lineChars > flowLineBudget {
		return
	}
	snippet := clipRunes(text, flowTextCap)
	f.lines = append(f.lines, "[workflow] "+snippet)
	f.lineChars += len([]rune(snippet)) + 12
}

func (f *flowRun) log(stepID, text string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keepLine(text)
	if f.emitted < flowEventsPerRun {
		f.emitted++
		f.publish("workflow:log", map[string]any{"text": clipRunes(text, flowTextCap), "step_id": clipRunes(stepID, 200)})
	}
	return f.next()
}

func (f *flowRun) announce(step *serverapi.FlowStep, suffix string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.announced[step.ID] = f.next()
	f.keepLine("步骤 " + step.ID + ":" + step.Description + suffix)
	if f.emitted < flowEventsPerRun {
		f.emitted++
		f.publish("workflow:step", map[string]any{"step_id": clipRunes(step.ID, 200),
			"desc": clipRunes(step.Description, flowTextCap), "kind": flowStepKind[step.Type]})
	}
}

func (f *flowRun) persist(step *serverapi.FlowStep, status, output string) error {
	data := map[string]any{"tool_call_id": f.callID, "step_id": clipRunes(step.ID, 200),
		"desc": clipRunes(step.Description, flowTextCap), "step_kind": flowStepKind[step.Type],
		"status": status, "output": clipRunes(output, flowTextCap)}
	f.mu.Lock()
	if seq, ok := f.announced[step.ID]; ok {
		data["seq"] = seq
	}
	if seq, ok := f.logSeqs[step.ID]; ok {
		data["log_seq"] = seq
	}
	f.mu.Unlock()
	if err := f.record("workflow_step", data); err != nil {
		return err
	}
	f.publish("workflow:step", map[string]any{"step_id": data["step_id"], "status": status})
	return nil
}

func (f *flowRun) setValue(id, value string) {
	f.mu.Lock()
	f.values[id] = value
	f.mu.Unlock()
}

const flowFormatCap = 256 * 1024

func (f *flowRun) format(template string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out strings.Builder
	last, count := 0, 0
	write := func(piece string) bool {
		n := utf8.RuneCountInString(piece)
		if room := flowFormatCap - count; n > room {
			out.WriteString(clipRunes(piece, room))
			out.WriteString("…(展开后过长,已截断)")
			return false
		}
		out.WriteString(piece)
		count += n
		return true
	}
	for _, loc := range flowRef.FindAllStringSubmatchIndex(template, -1) {
		if !write(template[last:loc[0]]) || !write(f.values[template[loc[2]:loc[3]]]) {
			return out.String()
		}
		last = loc[1]
	}
	write(template[last:])
	return out.String()
}

func shownOutput(value string) string {
	capped := []rune(clipRunes(value, flowTextCap))
	if len(capped) <= 300 {
		return string(capped)
	}
	return string(capped[:300]) + fmt.Sprintf("…(共%d字)", len(capped))
}

func orEmpty(value string) string {
	if value == "" {
		return "(空)"
	}
	return value
}

func clipRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) > limit {
		return string(runes[:limit])
	}
	return value
}

func lastRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) > limit {
		return string(runes[len(runes)-limit:])
	}
	return value
}

// clipBytes caps an env value by UTF-8 bytes (exec rejects oversized
// strings with E2BIG) without splitting a character.
func clipBytes(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	cut := limit
	for cut > 0 && !utf8RuneStart(value[cut]) {
		cut--
	}
	return value[:cut]
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }

func flowStepNote(boundSkill bool) string {
	note := "\n\n(这是固定流程里由平台调度的一步:直接完成上面的任务并给出结果,不要重跑流程"
	if boundSkill {
		return note + "。)"
	}
	return note + ",也不需要再查找或加载技能。)"
}
