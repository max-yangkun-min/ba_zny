package cmd

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	bladesocket "github.com/so2liu/blade-agent/cli/internal/socketio"
	"github.com/spf13/cobra"
)

type chatRunOptions struct {
	solution   string
	solutionID string
	bizRole    string
	skills     []string
	files      []string
	model      string
	mode       string
	detach     bool
	timeout    time.Duration
}

type chatSendOptions struct {
	files   []string
	model   string
	mode    string
	detach  bool
	timeout time.Duration
}

type sessionDetail struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

type createSessionResponse struct {
	SessionID string `json:"session_id"`
}

type historyToolCall struct {
	ID       string `json:"id"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type aggregatedHistoryMessage struct {
	Role         string            `json:"role"`
	Content      any               `json:"content"`
	ToolCalls    []historyToolCall `json:"tool_calls,omitempty"`
	ErrorMessage string            `json:"_error_message,omitempty"`
}

type aggregatedHistoryEntry struct {
	ID       string                   `json:"id"`
	Kind     string                   `json:"kind"`
	LoopName string                   `json:"loop_name"`
	Message  aggregatedHistoryMessage `json:"message"`
}

type chatAIMessage struct {
	ID        string            `json:"id"`
	LoopName  string            `json:"loop_name"`
	Content   any               `json:"content,omitempty"`
	ToolCalls []historyToolCall `json:"tool_calls,omitempty"`
}

type chatResult struct {
	SessionID string          `json:"session_id"`
	Status    string          `json:"status"`
	Messages  []chatAIMessage `json:"messages,omitempty"`
}

type bladeChatSocket interface {
	Connect(context.Context) error
	Call(context.Context, string, any) (map[string]any, error)
	Emit(string, any) error
	Events() <-chan bladesocket.Event
	Errors() <-chan error
	Close() error
}

type turnChatSocket struct {
	bladeChatSocket
	runID string
}

func matchesChatTurn(socket bladeChatSocket, event bladesocket.Event) bool {
	turn, ok := socket.(*turnChatSocket)
	return !ok || event.RunID == turn.runID || (event.RunID == "" && (event.Name == "chat:error" || event.Name == "system:error"))
}

func newChatCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "chat",
		Short: "创建会话、发送消息并等待 Blade Agent",
	}
	command.AddCommand(newChatRunCmd())
	command.AddCommand(newChatSendCmd())
	command.AddCommand(newChatWaitCmd())
	command.AddCommand(newChatStopCmd())
	return command
}

func newChatRunCmd() *cobra.Command {
	var options chatRunOptions
	command := &cobra.Command{
		Use:   "run <prompt>",
		Short: "创建会话并发送第一条消息",
		Example: `blade chat run "开发一个图书管理软件"
blade chat run "测试本地 Solution" --solution ./solution --biz-role reviewer
blade chat run "后台生成报告" -d --jq '.session_id'`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			prompt := strings.TrimSpace(args[0])
			if prompt == "" {
				return client.NewInputError("prompt must not be empty")
			}
			if err := validateChatMode(options.mode); err != nil {
				return err
			}
			if options.solution != "" && options.solutionID != "" {
				return client.NewInputError("--solution and --solution-id are mutually exclusive")
			}
			api, err := newClient()
			if err != nil {
				return err
			}

			var solutionAssetID string
			if options.solution != "" {
				files, err := readTextDirectory(options.solution, true)
				if err != nil {
					return err
				}
				var uploaded struct {
					AssetID string `json:"asset_id"`
				}
				if err := api.Post(
					"/api/session-assets/solutions",
					map[string]any{"files": files},
					&uploaded,
				); err != nil {
					return err
				}
				solutionAssetID = uploaded.AssetID
				defer func() {
					_ = api.Delete("/api/session-assets/solutions/"+pathEscape(solutionAssetID), nil)
				}()
			}

			request := map[string]any{"intent": prompt}
			if options.solutionID != "" {
				request["solution_id"] = options.solutionID
			}
			if solutionAssetID != "" {
				request["session_solution_asset_id"] = solutionAssetID
			}
			if options.bizRole != "" {
				request["biz_role_id"] = options.bizRole
			}
			if options.model != "" {
				request["model"] = options.model
			}
			var created createSessionResponse
			if err := api.Post("/api/sessions", request, &created); err != nil {
				return err
			}
			if created.SessionID == "" {
				return client.NewServerError("create session returned an empty session_id")
			}

			for _, skillPath := range options.skills {
				if _, err := uploadLocalSkill(api, created.SessionID, skillPath); err != nil {
					return fmt.Errorf("upload skill %q: %w", skillPath, err)
				}
			}
			if len(options.files) > 0 {
				if _, err := uploadWorkspaceSpecs(api, created.SessionID, options.files); err != nil {
					return err
				}
			}
			return runChatTurn(
				command.Context(),
				api,
				created.SessionID,
				prompt,
				options.model,
				options.mode,
				options.detach,
				options.timeout,
				0,
			)
		},
	}
	command.Flags().StringVar(&options.solution, "solution", "", "上传并使用本地 Solution 目录")
	command.Flags().StringVar(&options.solutionID, "solution-id", "", "使用服务端已有 Solution")
	command.Flags().StringVar(&options.bizRole, "biz-role", "", "选择 Solution BizRole")
	command.Flags().StringArrayVar(&options.skills, "skill", nil, "上传本地 Skill 目录，本会话智能体可直接使用（可重复）")
	command.Flags().StringArrayVar(&options.files, "file", nil, "上传 workspace 文件 LOCAL[=WORKSPACE_PATH]（可重复）")
	command.Flags().StringVar(&options.model, "model", "", "本轮使用的模型")
	command.Flags().StringVar(&options.mode, "mode", "", "本轮模式：planning 或 executing")
	command.Flags().BoolVarP(&options.detach, "detach", "d", false, "确认运行开始后退出")
	command.Flags().DurationVar(&options.timeout, "timeout", 30*time.Minute, "最长等待时间")
	return command
}

func newChatSendCmd() *cobra.Command {
	var options chatSendOptions
	command := &cobra.Command{
		Use:   "send <session-id> <prompt>",
		Short: "向已有会话发送普通文字消息",
		Example: `blade chat send SESSION_ID "选择蓝色，并继续"
blade chat send SESSION_ID "读取附件" --file ./input.pdf=input/input.pdf`,
		Args: cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			prompt := strings.TrimSpace(args[1])
			if sessionID == "" || prompt == "" {
				return client.NewInputError("session-id and prompt must not be empty")
			}
			if err := validateChatMode(options.mode); err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			return runChatSend(command.Context(), api, sessionID, prompt, options)
		},
	}
	command.Flags().StringArrayVar(&options.files, "file", nil, "上传 workspace 文件 LOCAL[=WORKSPACE_PATH]（可重复）")
	command.Flags().StringVar(&options.model, "model", "", "本轮使用的模型")
	command.Flags().StringVar(&options.mode, "mode", "", "本轮模式：planning 或 executing")
	command.Flags().BoolVarP(&options.detach, "detach", "d", false, "确认运行开始后退出")
	command.Flags().DurationVar(&options.timeout, "timeout", 30*time.Minute, "最长等待时间")
	return command
}

func runChatSend(
	ctx context.Context,
	api *client.Client,
	sessionID, prompt string,
	options chatSendOptions,
) error {
	detail, err := getSessionDetail(api, sessionID)
	if err != nil {
		return err
	}
	if detail.Status == "running" {
		return client.NewInputError("session %s already has a running chat", sessionID)
	}
	messages, err := getMessages(api, sessionID)
	if err != nil {
		return err
	}
	if len(options.files) > 0 {
		if _, err := uploadWorkspaceSpecs(api, sessionID, options.files); err != nil {
			return err
		}
	}
	return runChatTurn(
		ctx,
		api,
		sessionID,
		prompt,
		options.model,
		options.mode,
		options.detach,
		options.timeout,
		len(messages),
	)
}

func newChatWaitCmd() *cobra.Command {
	var timeout time.Duration
	command := &cobra.Command{
		Use:   "wait <session-id>",
		Short: "等待当前一轮结束并读取聚合消息",
		Example: `blade chat wait SESSION_ID
blade chat wait SESSION_ID --timeout 10m`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			api, err := newClient()
			if err != nil {
				return err
			}
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return err
			}
			messages, err := getMessages(api, sessionID)
			if err != nil {
				return err
			}
			if isTerminalSessionStatus(detail.Status) {
				return renderChatCompletion(api, sessionID, detail.Status, baselineForLatestTurn(messages), false, nil)
			}
			if detail.Status == "created" && len(messages) == 0 {
				return client.NewInputError("session %s has not started a chat", sessionID)
			}

			ctx, cancel := chatCommandContext(command.Context(), timeout)
			defer cancel()
			socket := newBladeSocket(api)
			if err := socket.Connect(ctx); err != nil {
				status, pollErr := waitForTerminalREST(ctx, api, sessionID)
				if pollErr != nil {
					return pollErr
				}
				return renderChatCompletion(api, sessionID, status, baselineForLatestTurn(messages), false, nil)
			}
			defer socket.Close()
			if err := subscribeSession(ctx, socket, sessionID, true); err != nil {
				return err
			}
			detail, err = getSessionDetail(api, sessionID)
			if err != nil {
				return err
			}
			status := detail.Status
			if !isTerminalSessionStatus(status) {
				status, err = waitForTerminal(ctx, api, socket, sessionID)
				if err != nil && status == "" {
					return err
				}
			}
			return renderChatCompletion(api, sessionID, status, baselineForLatestTurn(messages), false, err)
		},
	}
	command.Flags().DurationVar(&timeout, "timeout", 30*time.Minute, "最长等待时间")
	return command
}

func newChatStopCmd() *cobra.Command {
	var wait bool
	var timeout time.Duration
	command := &cobra.Command{
		Use:   "stop <session-id>",
		Short: "停止会话当前正在运行的一轮",
		Example: `blade chat stop SESSION_ID
blade chat stop SESSION_ID --wait`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			api, err := newClient()
			if err != nil {
				return err
			}
			ctx, cancel := chatCommandContext(command.Context(), timeout)
			defer cancel()
			socket := newBladeSocket(api)
			if err := socket.Connect(ctx); err != nil {
				return classifySocketConnectError(ctx, err)
			}
			defer socket.Close()
			if err := subscribeSession(ctx, socket, sessionID, true); err != nil {
				return err
			}
			ack, err := socket.Call(ctx, "chat:stop", map[string]any{"session_id": sessionID})
			if err != nil {
				return classifyContextOrNetwork(ctx, err)
			}
			status, _ := ack["status"].(string)
			if status == "error" {
				message, _ := ack["message"].(string)
				return client.NewServerError("stop failed: %s", message)
			}
			if !wait || status == "idle" {
				return format.Render(
					os.Stdout,
					currentFormatOptions(),
					chatResult{SessionID: sessionID, Status: status},
					renderChatResult,
				)
			}
			if !isTerminalSessionStatus(status) {
				status, err = waitForTerminal(ctx, api, socket, sessionID)
				if err != nil {
					return err
				}
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				chatResult{SessionID: sessionID, Status: normalizeTerminalStatus(status)},
				renderChatResult,
			)
		},
	}
	command.Flags().BoolVar(&wait, "wait", false, "等待会话进入终态")
	command.Flags().DurationVar(&timeout, "timeout", 30*time.Minute, "最长等待时间")
	return command
}

func validateChatMode(mode string) error {
	if mode != "" && mode != "planning" && mode != "executing" {
		return client.NewInputError("--mode must be planning or executing")
	}
	return nil
}

func newBladeSocket(api *client.Client) bladeChatSocket {
	return bladesocket.New(api.URL, api.Token, Version)
}

func runChatTurn(
	parent context.Context,
	api *client.Client,
	sessionID, prompt, model, mode string,
	detach bool,
	timeout time.Duration,
	baseline int,
) error {
	ctx, cancel := chatCommandContext(parent, timeout)
	defer cancel()
	socket, err := dispatchChatTurn(ctx, api, sessionID, prompt, model, mode)
	if err != nil {
		return err
	}
	defer socket.Close()
	if detach {
		status, err := waitForStart(ctx, api, socket, sessionID, baseline)
		if err != nil {
			return err
		}
		return format.Render(
			os.Stdout,
			currentFormatOptions(),
			chatResult{SessionID: sessionID, Status: normalizeTerminalStatus(status)},
			renderChatResult,
		)
	}
	status, err := waitForNewTurnTerminal(ctx, api, socket, sessionID, baseline)
	if err != nil && status == "" {
		return err
	}
	return renderChatCompletion(api, sessionID, status, baseline, false, err)
}

func dispatchChatTurn(
	ctx context.Context,
	api *client.Client,
	sessionID, prompt, model, mode string,
) (bladeChatSocket, error) {
	socket := newBladeSocket(api)
	if err := socket.Connect(ctx); err != nil {
		return nil, classifySocketConnectError(ctx, err)
	}
	if err := subscribeSession(ctx, socket, sessionID, false); err != nil {
		_ = socket.Close()
		return nil, err
	}
	payload := map[string]any{
		"session_id":        sessionID,
		"message":           prompt,
		"client_request_id": newRequestID(),
		"headless":          false,
	}
	if model != "" {
		payload["model"] = model
	}
	if mode != "" {
		payload["mode"] = mode
	}
	ack, err := socket.Call(ctx, "chat:send", payload)
	if err != nil {
		_ = socket.Close()
		return nil, client.NewNetworkError("send chat message: %v", err)
	}
	runID, _ := ack["chat_run_id"].(string)
	if runID == "" {
		_ = socket.Close()
		return nil, client.NewServerError("发送未确认，请查看对话后再继续")
	}
	return &turnChatSocket{bladeChatSocket: socket, runID: runID}, nil
}

func chatCommandContext(parent context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	interruptContext, stopInterrupt := signal.NotifyContext(parent, os.Interrupt)
	timeoutContext, cancelTimeout := context.WithTimeout(interruptContext, timeout)
	return timeoutContext, func() {
		cancelTimeout()
		stopInterrupt()
	}
}

func subscribeSession(ctx context.Context, socket bladeChatSocket, sessionID string, resume bool) error {
	ack, err := socket.Call(ctx, "session:subscribe", map[string]any{
		"session_id":             sessionID,
		"event_format":           "raw",
		"resume":                 resume,
		"internal_stream_tokens": false,
	})
	if err != nil {
		return classifyContextOrNetwork(ctx, err)
	}
	ok, _ := ack["ok"].(bool)
	if !ok {
		message, _ := ack["message"].(string)
		if message == "" {
			message = "subscription rejected"
		}
		return client.NewInputError("subscribe session %s: %s", sessionID, message)
	}
	return nil
}

func waitForStart(
	ctx context.Context,
	api *client.Client,
	socket bladeChatSocket,
	sessionID string,
	baseline int,
) (string, error) {
	var pollTicker *time.Ticker
	var pollC <-chan time.Time
	var socketErrors <-chan error = socket.Errors()
	defer func() {
		if pollTicker != nil {
			pollTicker.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return "", classifyContextOrNetwork(ctx, ctx.Err())
		case event := <-socket.Events():
			if !matchesChatTurn(socket, event) || (event.SessionID != "" && event.SessionID != sessionID) {
				continue
			}
			switch event.Name {
			case "chat:start":
				return "running", nil
			case "chat:end":
				return chatEndStatus(event)
			case "chat:error", "system:error":
				return "", client.NewServerError("%s", event.Message)
			}
		case _, ok := <-socketErrors:
			if !ok {
				socketErrors = nil
				continue
			}
			if pollTicker == nil {
				pollTicker = time.NewTicker(5 * time.Second)
				pollC = pollTicker.C
			}
		case <-pollC:
			if api == nil {
				continue
			}
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return "", err
			}
			if detail.Status == "running" {
				return "running", nil
			}
			if isTerminalSessionStatus(detail.Status) {
				messages, err := getMessages(api, sessionID)
				if err != nil {
					return "", err
				}
				if hasAssistantAfter(messages, baseline) {
					return detail.Status, nil
				}
			}
		}
	}
}

func waitForNewTurnTerminal(
	ctx context.Context,
	api *client.Client,
	socket bladeChatSocket,
	sessionID string,
	baseline int,
) (string, error) {
	var pollTicker *time.Ticker
	var pollC <-chan time.Time
	var socketErrors <-chan error = socket.Errors()
	defer func() {
		if pollTicker != nil {
			pollTicker.Stop()
		}
	}()
	sawRunning := false
	for {
		select {
		case <-ctx.Done():
			return "", classifyContextOrNetwork(ctx, ctx.Err())
		case event := <-socket.Events():
			if !matchesChatTurn(socket, event) || (event.SessionID != "" && event.SessionID != sessionID) {
				continue
			}
			switch event.Name {
			case "chat:start":
				sawRunning = true
			case "chat:end":
				return chatEndStatus(event)
			case "chat:error", "system:error":
				return "", client.NewServerError("%s", event.Message)
			}
		case _, ok := <-socketErrors:
			if !ok {
				socketErrors = nil
				continue
			}
			if pollTicker == nil {
				pollTicker = time.NewTicker(5 * time.Second)
				pollC = pollTicker.C
			}
		case <-pollC:
			if api == nil {
				continue
			}
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return "", err
			}
			if detail.Status == "running" {
				sawRunning = true
				continue
			}
			if !isTerminalSessionStatus(detail.Status) {
				continue
			}
			if sawRunning {
				return detail.Status, nil
			}
			messages, err := getMessages(api, sessionID)
			if err != nil {
				return "", err
			}
			if hasAssistantAfter(messages, baseline) {
				return detail.Status, nil
			}
		}
	}
}

func waitForTerminal(
	ctx context.Context,
	api *client.Client,
	socket bladeChatSocket,
	sessionID string,
) (string, error) {
	var pollTicker *time.Ticker
	var pollC <-chan time.Time
	var socketErrors <-chan error = socket.Errors()
	defer func() {
		if pollTicker != nil {
			pollTicker.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return "", classifyContextOrNetwork(ctx, ctx.Err())
		case event := <-socket.Events():
			if !matchesChatTurn(socket, event) || (event.SessionID != "" && event.SessionID != sessionID) {
				continue
			}
			switch event.Name {
			case "chat:end":
				return chatEndStatus(event)
			case "chat:error", "system:error":
				return "", client.NewServerError("%s", event.Message)
			}
		case _, ok := <-socketErrors:
			if !ok {
				socketErrors = nil
				continue
			}
			if pollTicker == nil {
				pollTicker = time.NewTicker(5 * time.Second)
				pollC = pollTicker.C
			}
		case <-pollC:
			if api == nil {
				continue
			}
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return "", err
			}
			if isTerminalSessionStatus(detail.Status) {
				return detail.Status, nil
			}
		}
	}
}

func chatEndStatus(event bladesocket.Event) (string, error) {
	status := normalizeTerminalStatus(event.Status)
	if message, _ := event.Data["error"].(string); strings.TrimSpace(message) != "" {
		return status, client.NewServerError("%s", message)
	}
	return status, nil
}

func waitForTerminalREST(
	ctx context.Context,
	api *client.Client,
	sessionID string,
) (string, error) {
	if detail, err := getSessionDetail(api, sessionID); err != nil {
		return "", err
	} else if isTerminalSessionStatus(detail.Status) {
		return detail.Status, nil
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", classifyContextOrNetwork(ctx, ctx.Err())
		case <-ticker.C:
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return "", err
			}
			if isTerminalSessionStatus(detail.Status) {
				return detail.Status, nil
			}
		}
	}
}

func classifyContextOrNetwork(ctx context.Context, err error) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return client.NewTimeoutError("timed out waiting for chat")
	}
	if errors.Is(ctx.Err(), context.Canceled) || errors.Is(err, context.Canceled) {
		return client.NewInterruptedError("chat wait interrupted")
	}
	return client.NewNetworkError("%v", err)
}

func classifySocketConnectError(ctx context.Context, err error) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) ||
		errors.Is(ctx.Err(), context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, context.Canceled) {
		return classifyContextOrNetwork(ctx, err)
	}
	if errors.Is(err, bladesocket.ErrAuthentication) {
		return client.NewAuthError("%v", err)
	}
	return client.NewNetworkError("%v", err)
}

func getSessionDetail(api *client.Client, sessionID string) (sessionDetail, error) {
	var detail sessionDetail
	err := api.Get("/api/sessions/"+pathEscape(sessionID), nil, &detail)
	return detail, err
}

func getMessages(api *client.Client, sessionID string) ([]aggregatedHistoryEntry, error) {
	var messages []aggregatedHistoryEntry
	err := api.Get("/api/sessions/"+pathEscape(sessionID)+"/messages", nil, &messages)
	return messages, err
}

func renderChatCompletion(
	api *client.Client,
	sessionID, status string,
	baseline int,
	allowInterrupted bool,
	terminalErr error,
) error {
	var (
		messages []aggregatedHistoryEntry
		filtered []chatAIMessage
		err      error
	)
	for attempt := 0; attempt < 20; attempt++ {
		messages, err = getMessages(api, sessionID)
		if err != nil {
			return errors.Join(terminalErr, err)
		}
		filtered = assistantMessagesAfter(messages, baseline)
		normalized := normalizeTerminalStatus(status)
		if len(filtered) > 0 || normalized == "failed" || normalized == "interrupted" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	result := chatResult{
		SessionID: sessionID,
		Status:    normalizeTerminalStatus(status),
		Messages:  filtered,
	}
	if err := format.Render(os.Stdout, currentFormatOptions(), result, renderChatResult); err != nil {
		return err
	}
	if terminalErr != nil {
		return terminalErr
	}
	switch result.Status {
	case "failed":
		for i := len(messages) - 1; i >= max(0, baseline); i-- {
			entry := messages[i]
			if (entry.LoopName == "" || entry.LoopName == "root") && entry.Message.Role == "assistant" && entry.Message.ErrorMessage != "" {
				return client.NewServerError("%s", entry.Message.ErrorMessage)
			}
		}
		return client.NewServerError("chat ended with status %s", result.Status)
	case "completed", "waiting_for_input":
		return nil
	case "interrupted":
		if allowInterrupted {
			return nil
		}
		return client.NewServerError("chat was interrupted")
	default:
		return client.NewServerError("chat ended with status %s", result.Status)
	}
}

func renderChatResult(data any) string {
	result, ok := data.(chatResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var output strings.Builder
	fmt.Fprintf(&output, "session_id: %s\nstatus: %s\n", result.SessionID, result.Status)
	for _, message := range result.Messages {
		renderAssistantTurn(&output, message)
	}
	return output.String()
}

func renderAssistantTurn(output *strings.Builder, message chatAIMessage) {
	wrote := false
	text := strings.TrimSpace(stringifyContent(message.Content))
	if text != "" {
		if !wrote {
			output.WriteString("\n")
		}
		output.WriteString(text)
		output.WriteString("\n")
		wrote = true
	}
	for _, toolCall := range message.ToolCalls {
		description := toolCallDescription(toolCall)
		if description == "" {
			description = toolCall.Function.Name
		}
		if !wrote {
			output.WriteString("\n")
		}
		fmt.Fprintf(output, "tool call: %s\n", description)
		if isAskUserQuestion(toolCall.Function.Name) {
			renderQuestionArguments(output, toolCall.Function.Arguments)
		}
		wrote = true
	}
}

func toolCallDescription(toolCall historyToolCall) string {
	var arguments map[string]any
	if json.Unmarshal([]byte(toolCall.Function.Arguments), &arguments) == nil {
		if description, ok := arguments["description"].(string); ok {
			return strings.TrimSpace(description)
		}
	}
	return ""
}

func isAskUserQuestion(name string) bool {
	parts := strings.Split(name, ":")
	return strings.EqualFold(parts[len(parts)-1], "AskUserQuestion")
}

func renderQuestionArguments(output *strings.Builder, arguments string) {
	var payload map[string]any
	if json.Unmarshal([]byte(arguments), &payload) != nil {
		return
	}
	rawQuestions, ok := payload["questions"].([]any)
	if !ok {
		rawQuestions = []any{payload}
	}
	for _, rawQuestion := range rawQuestions {
		question, ok := rawQuestion.(map[string]any)
		if !ok {
			continue
		}
		text, _ := question["question"].(string)
		if text == "" {
			text, _ = question["prompt"].(string)
		}
		if text != "" {
			fmt.Fprintf(output, "\n%s\n", strings.TrimSpace(text))
		}
		options, _ := question["options"].([]any)
		for _, rawOption := range options {
			switch option := rawOption.(type) {
			case string:
				fmt.Fprintf(output, "- %s\n", option)
			case map[string]any:
				label, _ := option["label"].(string)
				description, _ := option["description"].(string)
				if label != "" && description != "" {
					fmt.Fprintf(output, "- %s — %s\n", label, description)
				} else if label != "" {
					fmt.Fprintf(output, "- %s\n", label)
				}
			}
		}
	}
}

func assistantMessagesAfter(messages []aggregatedHistoryEntry, baseline int) []chatAIMessage {
	result := make([]chatAIMessage, 0)
	if baseline < 0 {
		baseline = 0
	}
	for index, entry := range messages {
		if index < baseline || entry.Message.Role != "assistant" {
			continue
		}
		result = append(result, chatAIMessage{
			ID:        entry.ID,
			LoopName:  entry.LoopName,
			Content:   entry.Message.Content,
			ToolCalls: entry.Message.ToolCalls,
		})
	}
	return result
}

func hasAssistantAfter(messages []aggregatedHistoryEntry, baseline int) bool {
	if baseline < 0 {
		baseline = 0
	}
	for index, entry := range messages {
		if index >= baseline && entry.Message.Role == "assistant" {
			return true
		}
	}
	return false
}

func baselineForLatestTurn(messages []aggregatedHistoryEntry) int {
	baseline := 0
	for index, entry := range messages {
		if entry.Message.Role == "user" {
			baseline = index + 1
		}
	}
	return baseline
}

func isTerminalSessionStatus(status string) bool {
	switch normalizeTerminalStatus(status) {
	case "completed", "waiting_for_input", "failed", "interrupted":
		return true
	default:
		return false
	}
}

func normalizeTerminalStatus(status string) string {
	if status == "paused" {
		return "waiting_for_input"
	}
	return status
}

func newRequestID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return fmt.Sprintf("blade-cli-%d", time.Now().UTC().UnixNano())
	}
	value[6] = (value[6] & 0x0f) | 0x40
	value[8] = (value[8] & 0x3f) | 0x80
	return fmt.Sprintf(
		"%08x-%04x-%04x-%04x-%012x",
		value[0:4],
		value[4:6],
		value[6:8],
		value[8:10],
		value[10:16],
	)
}

func stringifyContent(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []any:
		var parts []string
		for _, item := range x {
			if m, ok := item.(map[string]any); ok {
				if text, ok := m["text"].(string); ok {
					parts = append(parts, text)
					continue
				}
			}
			parts = append(parts, fmt.Sprintf("%v", item))
		}
		return strings.Join(parts, "\n")
	default:
		return fmt.Sprintf("%v", v)
	}
}
