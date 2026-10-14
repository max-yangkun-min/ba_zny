// Package compaction summarizes older conversation turns while the runner
// owns the session log. The summary itself is the durable context boundary.
package compaction

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"log/slog"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

var ErrSkipped = errors.New("无需整理：对话历史不足或未达到整理条件")

type Model interface {
	Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)
}

type Writer interface {
	Append(context.Context, sessions.Entry) (sessions.Entry, error)
	History() (sessions.History, error)
}

type item struct {
	entry   sessions.Entry
	message map[string]any
}

const summarySystem = `你是一个对话上下文压缩助手。阅读完整对话并写交接文档式的结构化摘要，让下一位同事能继续当前任务。不要续写对话，也不要回答对话中的问题。`
const summaryInstructions = `必须按以下格式输出：
## 用户目标
## 约束与偏好
## 进展
### 已完成
### 进行中
### 受阻
## 关键决策
## 下一步
## 关键上下文
保留路径、函数名、错误消息、ID 和数字原文；聚合重复工具调用。`

// compactionEvent pairs a transient start with a terminal event on every
// failure exit. Successful appends publish their terminal event from the same
// durable record used by history replay.
type compactionEvent struct {
	queue                             runner.Redis
	sessionID, id, trigger, startedAt string
	started                           time.Time
	open                              bool
}

func (e *compactionEvent) startEvent(ctx context.Context, tokensBefore int) {
	publish(e.queue, ctx, e.sessionID, "compaction:start", map[string]any{
		"compaction_id": e.id, "tokens_before": tokensBefore, "trigger": e.trigger, "started_at": e.startedAt,
	})
	e.open = true
}

func (e *compactionEvent) finishError(err error, reason string, persisted bool) {
	if err == nil || persisted || (!e.open && e.trigger != "manual") {
		return
	}
	kind := "compaction:error"
	if errors.Is(err, context.Canceled) {
		kind = "compaction:abort"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	publish(e.queue, ctx, e.sessionID, kind, map[string]any{
		"compaction_id": e.id, "reason": reason, "fallback_applied": false,
		"trigger": e.trigger, "started_at": e.startedAt, "duration_ms": time.Since(e.started).Milliseconds(),
	})
}

// Run returns the new summary branch tip. A skipped automatic compaction is
// normal. A manual skip is recorded as a failed compaction for live/history
// parity with the existing manual action.
func Run(ctx context.Context, workspace, sessionID, branchTip, trigger string, spec serverapi.RunSpec, credential serverapi.Credential, model Model, writer Writer, queue runner.Redis) (newTip string, runErr error) {
	identity := llm.CallIdentityFromContext(ctx)
	identity.CallRole = "compaction"
	if identity.SessionID == "" {
		identity.SessionID, identity.UserID = sessionID, spec.UserID
	}
	ctx = llm.WithCallIdentity(ctx, identity)
	id := newID()
	started := time.Now()
	startedAt := started.UTC().Format(time.RFC3339Nano)
	events := compactionEvent{queue: queue, sessionID: sessionID, id: id, trigger: trigger, startedAt: startedAt, started: started}
	failedPersisted := false
	failureReason := "摘要生成失败，稍后会自动重试"
	defer func() {
		if runErr == nil {
			return
		}
		interrupted := errors.Is(runErr, context.Canceled)
		reason := failureReason
		if errors.Is(runErr, ErrSkipped) {
			reason = ErrSkipped.Error()
		}
		if interrupted {
			reason = "user_cancel"
		}
		if trigger == "manual" {
			status := "failed"
			if interrupted {
				status = "interrupted"
			}
			data, _ := json.Marshal(map[string]any{"compaction_id": id, "status": status,
				"reason": reason, "fallback_applied": false, "trigger": trigger,
				"started_at": startedAt, "duration_ms": time.Since(started).Milliseconds()})
			recordCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, appendErr := writer.Append(recordCtx, sessions.Entry{Kind: "compaction", ID: "compact-" + id,
				ParentID: branchTip, LoopName: "root", Extra: map[string]json.RawMessage{"data": data}})
			failedPersisted = appendErr == nil
		}
		events.finishError(runErr, reason, failedPersisted)

	}()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if spec.CompactionRatio <= 0 || spec.CompactionRatio >= 1 {
		if trigger != "forced_retry" {
			return "", ErrSkipped
		}
		// Disabling proactive work must not make provider-rejected threads unusable.
		spec.CompactionRatio = .75
	}
	history, err := writer.History()
	if err != nil {
		return "", err
	}
	if branchTip != "" {
		history.ActiveBranch = branchTip
	}
	active := history.ActiveBranchEntries()
	// Folding moves a summary before its retained suffix. Keep active in log
	// order so rewrites still invalidate earlier provider usage baselines.
	planned := sessions.FoldPlanningEntries(active)
	archivedReplacements := make(map[string]string)
	for _, entry := range planned {
		if entry.Kind != "tool_result_archive" && entry.Kind != "compaction" {
			continue
		}
		var data struct {
			Calls []archivedCall `json:"archived_tool_calls"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		for _, call := range data.Calls {
			archivedReplacements[call.EntryID] = call.ReplacementContent
		}
	}
	visible := sessions.ReplaceContextSnapshots(sessions.FoldCompactionEntries(planned))
	conversation := make([]item, 0)
	for _, entry := range visible {
		if entry.LoopName != "" && entry.LoopName != "root" {
			continue
		}
		if entry.Kind == "ask_user_answer" || entry.Kind == "tool_result" {
			var data map[string]any
			_ = json.Unmarshal(entry.Extra["data"], &data)
			id := asString(data["tool_call_id"])
			if id == "" {
				continue
			}
			content := data["content"]
			if entry.Kind == "ask_user_answer" {
				content = data["answer"]
				if asString(content) == "" {
					raw, _ := json.Marshal(data)
					content = string(raw)
				}
			}
			if replacement, ok := archivedReplacements[entry.ID]; ok {
				content = replacement
			}
			matched := false
			for i := len(conversation) - 1; id != "" && i >= 0; i-- {
				if conversation[i].message["role"] != "tool" || conversation[i].message["tool_call_id"] != id {
					continue
				}
				conversation[i].message["content"], conversation[i].entry = content, entry
				matched = true
				break
			}
			if !matched {
				conversation = append(conversation, item{entry: entry, message: map[string]any{
					"role": "tool", "tool_call_id": id, "content": content,
				}})
			}
			continue
		}
		if entry.Kind != "message" && entry.Kind != "context" && entry.Kind != "compaction" && entry.Kind != "planning_summary" {
			continue
		}
		var message map[string]any
		if json.Unmarshal(entry.Message, &message) != nil || message["role"] == nil {
			continue
		}
		message = sessions.RuntimeMessage(message)
		if replacement, ok := archivedReplacements[entry.ID]; ok {
			message["content"] = replacement
		}
		conversation = append(conversation, item{entry: entry, message: message})
	}
	if len(conversation) == 0 {
		return "", ErrSkipped
	}
	window := spec.Provider.ContextWindow
	if window <= 0 {
		window = 128000
	}
	countTokens := func(entries []item) int { return roughTokensWithVision(entries, spec.Provider.SupportsVision) }
	fixedTokens := 0
	if spec.SystemPrompt != "" {
		fixedTokens += roughTokens([]item{{message: map[string]any{"role": "system", "content": spec.SystemPrompt}}})
	}
	for _, tool := range spec.Tools {
		fixedTokens += int(float64(utf8.RuneCount(tool)) * 1.3 / 4)
	}
	outputTokens := outputTokenBudget(spec.Provider, credential.LLMExtraBody)
	before := tokensWithUsageBaseline(conversation, active, spec.Provider.SupportsVision, fixedTokens)
	threshold := max(1, min(int(float64(window)*spec.CompactionRatio), window-outputTokens))
	historyThreshold := max(1, threshold-fixedTokens)
	if trigger == "auto" && before <= threshold {
		return "", ErrSkipped
	}
	protected := recentToolBoundary(conversation)
	archive, rewritten, err := prepareFold(workspace, sessionID, spec, conversation, id, protected)
	if err != nil {
		return "", err
	}
	// Three recent pairs are the normal target, not a reason to end a thread.
	// If needed, archive their large outputs too, keeping the original available.
	if countTokens(rewritten) > historyThreshold && protected < len(conversation) {
		archive.discard()
		archive, rewritten, err = prepareFold(workspace, sessionID, spec, conversation, id, len(conversation))
		if err != nil {
			return "", err
		}
	}
	committedArchive := false
	defer func() {
		if !committedArchive {
			archive.discard()
		}
	}()
	if len(archive.calls) > 0 && countTokens(rewritten) <= historyThreshold && (trigger != "manual" || before > threshold) {
		events.startEvent(ctx, before)
		tip, err := commitInlineArchive(ctx, branchTip, id, trigger, startedAt, started,
			before, countTokens(rewritten)+fixedTokens, archive, writer, failureStatePath(workspace, sessionID))
		committedArchive = err == nil
		return tip, err
	}
	budget := max(20000, int(float64(window)*(1-spec.CompactionRatio)))
	keep := summaryBoundary(rewritten, budget, protected, countTokens)
	if protected < len(conversation) && countTokens(rewritten[protected:]) <= max(1, historyThreshold-min(4096, window/8)) {
		keep = protected
	}
	// Below the retention budget a manual/usage-triggered summary still folds
	// older turns, matching the existing small-conversation behavior.
	if keep == 0 {
		for i := len(conversation) - 1; i > 0; i-- {
			if conversation[i].entry.Kind == "message" && conversation[i].message["role"] == "user" {
				keep = i
				break
			}
		}
	}
	// Provider rejection outranks the estimate. A large current user body can
	// enter the summary too; otherwise retaining it would repeat the same error.
	if trigger == "forced_retry" && keep < len(conversation) && countTokens(rewritten[keep:]) > window/8 {
		keep = len(conversation)
	}
	if keep == 0 && (before > threshold || trigger == "forced_retry") {
		keep = len(conversation)
	}
	if keep <= 0 {
		return "", ErrSkipped
	}
	first := conversation[0].entry
	startID := first.ID
	if first.Kind == "compaction" {
		var data map[string]any
		_ = json.Unmarshal(first.Extra["data"], &data)
		if prior, ok := data["summary_range"].(map[string]any); ok {
			if original, ok := prior["start_entry_id"].(string); ok && original != "" {
				startID = original
			}
		}
	}
	endID := conversation[keep-1].entry.ID
	if startID == "" || endID == "" {
		return "", ErrSkipped
	}
	events.startEvent(ctx, before)
	if err := archive.saveConversation(conversation[:keep]); err != nil {
		return "", err
	}
	conversationText := serializeConversation(rewritten[:keep])
	var instructions strings.Builder
	instructions.WriteString(summaryInstructions)
	if len(archive.files) > 0 {
		instructions.WriteString("\n归档文件：\n")
		for _, file := range archive.files {
			instructions.WriteString("- " + file.RelativePath + "\n")
		}
	}
	statePath := failureStatePath(workspace, sessionID)
	summaryFailed := func(cause error) (string, error) {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if errors.Is(cause, context.Canceled) {
			return "", cause
		}
		failures, stateErr := nextFailureCount(statePath)
		if stateErr != nil {
			return "", stateErr
		}
		failureReason = fmt.Sprintf("摘要生成失败（第 %d 次），稍后会自动重试", failures)
		slog.Warn("compaction summary failed", "session_id", sessionID, "compaction_id", id, "failures", failures, "error_type", fmt.Sprintf("%T", cause))
		if failures >= 3 && trigger == "forced_retry" {
			tip, fallbackErr := commitTruncationFallback(ctx, branchTip, id, trigger, startedAt, started,
				before, startID, endID, failures, spec.Provider.SupportsVision, archive, writer, statePath)
			if fallbackErr == nil {
				committedArchive = true
			}
			return tip, fallbackErr
		}
		return "", cause
	}
	headers := make(map[string]string, len(credential.LLMHeaders)+3)
	for key, value := range credential.LLMHeaders {
		headers[key] = value
	}
	request := spec.Provider.Request(llm.Request{
		URL: credential.LLMAPIBase, APIKey: credential.LLMAPIKey,
		Headers: headers, ExtraBody: credential.LLMExtraBody})
	summary, err := summarize(ctx, model, request, conversationText, instructions.String(), window, 0)
	if err != nil {
		return summaryFailed(err)
	}
	// Keep an explicit original reference even if the model omits archive paths.
	for _, file := range archive.files {
		if file.ToolName == "conversation" {
			summary += "\n对话原文: " + file.RelativePath
		}
	}
	content := "<compaction-summary>\n" + summary + "\n</compaction-summary>"
	postHistory := append([]item{{message: map[string]any{"role": "user", "content": content}}}, rewritten[keep:]...)
	seenContexts := make(map[string]bool)
	for _, entry := range conversation[keep:] {
		if entry.entry.Kind != "context" {
			continue
		}
		var data map[string]any
		_ = json.Unmarshal(entry.entry.Extra["data"], &data)
		if name, _ := data["contribution_name"].(string); name != "" {
			seenContexts[name] = true
		}
	}
	for index := keep - 1; index >= 0; index-- {
		entry := conversation[index]
		if entry.entry.Kind != "context" {
			continue
		}
		var data map[string]any
		_ = json.Unmarshal(entry.entry.Extra["data"], &data)
		name, _ := data["contribution_name"].(string)
		if name == "" || seenContexts[name] {
			continue
		}
		seenContexts[name] = true
		if sessions.IsMessageContext(entry.entry) {
			continue
		}
		if data["action"] == "published" {
			postHistory = append(postHistory, entry)
		}
	}
	after := countTokens(postHistory) + fixedTokens
	saved := 0.0
	if before > 0 {
		saved = 1 - float64(after)/float64(before)
	}
	data, _ := json.Marshal(map[string]any{
		"compaction_id": id, "archive_dir": archive.display, "archived_files": archive.files,
		"archived_count":      len(archive.calls),
		"archived_tool_calls": archive.calls,
		"summary_range":       map[string]string{"start_entry_id": startID, "end_entry_id": endID},
		"tokens_before":       before, "tokens_after": after, "saved_ratio": saved,
		"trigger": trigger, "started_at": startedAt, "duration_ms": time.Since(started).Milliseconds(),
	})
	message, _ := json.Marshal(map[string]any{"role": "user", "content": content})
	record := sessions.Entry{Kind: "compaction", ID: "compact-" + id, ParentID: branchTip,
		LoopName: "root", Message: message, Extra: map[string]json.RawMessage{"data": data}}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := archive.commit(); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := resetFailureCount(statePath); err != nil {
		return "", err
	}
	written, err := writer.Append(ctx, record)
	if err != nil {
		return "", err
	}
	committedArchive = true
	return written.ID, nil
}

func commitInlineArchive(ctx context.Context, branchTip, id, trigger, startedAt string,
	started time.Time, before, after int, archive *archivePlan, writer Writer, statePath string) (string, error) {
	if err := ctx.Err(); err != nil {
		archive.discard()
		return "", err
	}
	if err := archive.commit(); err != nil {
		archive.discard()
		return "", err
	}
	if err := ctx.Err(); err != nil {
		archive.discard()
		return "", err
	}
	if err := resetFailureCount(statePath); err != nil {
		archive.discard()
		return "", err
	}
	saved := 0.0
	if before > 0 {
		saved = 1 - float64(after)/float64(before)
	}
	data, _ := json.Marshal(map[string]any{
		"compaction_id": id, "archive_dir": archive.display, "archived_files": archive.files,
		"archived_tool_calls": archive.calls, "tokens_before": before, "tokens_after": after,
		"saved_ratio": saved, "trigger": trigger, "strategy": "tool_result_collapse", "archived_count": len(archive.calls),
		"summary":    fmt.Sprintf("<compaction-summary>\n已折叠 %d 个历史工具结果。\n</compaction-summary>", len(archive.calls)),
		"started_at": startedAt, "duration_ms": time.Since(started).Milliseconds(),
	})
	record := sessions.Entry{Kind: "tool_result_archive", ID: "archive-" + id, ParentID: branchTip,
		LoopName: "root", Extra: map[string]json.RawMessage{"data": data}}
	written, err := writer.Append(ctx, record)
	if err != nil {
		archive.discard()
		return "", err
	}
	return written.ID, nil
}

func roughTokens(entries []item) int {
	return roughTokensWithVision(entries, true)
}

// Match Python's provider prompt_tokens baseline, then count only LLM-visible
// messages written after that response. A context rewrite invalidates it.
func tokensWithUsageBaseline(conversation []item, active []sessions.Entry, supportsVision bool, fixedTokens int) int {
	for index := len(conversation) - 1; index >= 0; index-- {
		entry := conversation[index]
		if entry.entry.Kind != "message" || entry.message["role"] != "assistant" {
			continue
		}
		usage, _ := entry.message["_usage"].(map[string]any)
		baseline, _ := usage["prompt_tokens"].(float64)
		if baseline <= 0 {
			continue
		}
		found := false
		for _, later := range active {
			if later.ID == entry.entry.ID {
				found = true
				continue
			}
			if found && (later.Kind == "compaction" || later.Kind == "tool_result_archive" || later.Kind == "planning_summary") {
				return roughTokensWithVision(conversation, supportsVision) + fixedTokens
			}
		}
		if found {
			return int(baseline) + roughTokensWithVision(conversation[index+1:], supportsVision)
		}
	}
	return roughTokensWithVision(conversation, supportsVision) + fixedTokens
}

func roughTokensWithVision(entries []item, supportsVision bool) int {
	if len(entries) == 0 {
		return 0
	}
	messages := make([]map[string]any, 0, len(entries))
	imageTokens := 0
	for _, entry := range entries {
		visible := make(map[string]any)
		for key, value := range entry.message {
			if !strings.HasPrefix(key, "_") {
				if key == "content" {
					if parts, ok := value.([]any); ok {
						clean := make([]any, 0, len(parts))
						for _, raw := range parts {
							part, ok := raw.(map[string]any)
							if !ok {
								clean = append(clean, raw)
								continue
							}
							kind, _ := part["type"].(string)
							if kind == "image_url" || kind == "image" {
								imageTokens += imagePartTokens(part)
								continue
							}
							copyPart := make(map[string]any, len(part))
							for partKey, partValue := range part {
								if !strings.HasPrefix(partKey, "_") {
									copyPart[partKey] = partValue
								}
							}
							clean = append(clean, copyPart)
						}
						value = clean
					}
				}
				visible[key] = value
			}
		}
		if _, ok := visible["content"]; !ok {
			visible["content"] = nil
		}
		messages = append(messages, visible)
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(messages)
	// Python rough_estimate counts Unicode characters in the compact JSON,
	// not UTF-8 bytes. Counting bytes triples many Chinese messages and
	// makes compaction run much earlier than the existing runner.
	textTokens := max(1, int(math.Floor(float64(utf8.RuneCount(buffer.Bytes())-1)/4*1.3)))
	if !supportsVision {
		return textTokens
	}
	return textTokens + imageTokens
}

func imagePartTokens(part map[string]any) int {
	var source map[string]any
	var encoded string
	if part["type"] == "image_url" {
		source, _ = part["image_url"].(map[string]any)
		if source != nil {
			encoded, _ = source["url"].(string)
		}
	} else {
		source, _ = part["source"].(map[string]any)
		if source != nil && source["type"] == "base64" {
			encoded, _ = source["data"].(string)
		}
	}
	if source == nil {
		return 258
	}
	if width, height := imageDimension(source["width"], source["height"]); width > 0 && height > 0 {
		return imageTokensForSize(width, height)
	}
	if strings.HasPrefix(encoded, "/api/sessions/") && strings.Contains(encoded, "/media/") {
		return imageTokensForSize(2000, 2000)
	}
	if strings.HasPrefix(encoded, "data:image/") {
		header, payload, found := strings.Cut(encoded, ",")
		if !found || !strings.Contains(strings.ToLower(header), ";base64") {
			return 258
		}
		encoded = payload
	}
	if encoded != "" {
		data, err := base64.StdEncoding.DecodeString(encoded)
		if err == nil {
			config, _, err := image.DecodeConfig(bytes.NewReader(data))
			if err == nil {
				return imageTokensForSize(config.Width, config.Height)
			}
		}
	}
	return 258
}

func imageDimension(rawWidth, rawHeight any) (int, int) {
	width, widthOK := rawWidth.(float64)
	height, heightOK := rawHeight.(float64)
	if widthOK && heightOK && width == math.Trunc(width) && height == math.Trunc(height) {
		return int(width), int(height)
	}
	if width, ok := rawWidth.(int); ok {
		if height, ok := rawHeight.(int); ok {
			return width, height
		}
	}
	return 0, 0
}

func imageTokensForSize(width, height int) int {
	return (max(1, width)+31)/32*((max(1, height)+31)/32) + 2
}

// planningActive mirrors Python's _planning_active, including nesting depth.
func planningActive(entries []sessions.Entry) bool {
	depth := 0
	for _, entry := range entries {
		if sessions.IsPlanningEnter(entry) {
			depth++
		} else if sessions.IsPlanningExit(entry) && depth > 0 {
			depth--
		}
	}
	return depth > 0
}

func publish(queue runner.Redis, ctx context.Context, sessionID, kind string, value any) {
	if queue.Client == nil {
		return
	}
	payload, _ := json.Marshal(value)
	_ = queue.Publish(ctx, runner.Event{SessionID: sessionID, Kind: kind, Payload: payload})
}

func asString(value any) string { text, _ := value.(string); return text }

// Match the client's provider -> thinking params -> extra body override order.
func outputTokenBudget(provider serverapi.Provider, extra map[string]any) int {
	field := provider.MaxTokensField
	if field == "" {
		field = "max_tokens"
	}
	budget := 0
	for _, key := range []string{field, "max_tokens", "max_completion_tokens"} {
		var value any
		if key == field && provider.MaxTokens != nil {
			value = *provider.MaxTokens
		}
		if override, ok := provider.ThinkingParams[key]; ok {
			value = override
		}
		if override, ok := extra[key]; ok {
			value = override
		}
		raw, _ := json.Marshal(value)
		var limit float64
		if json.Unmarshal(raw, &limit) == nil && limit > 0 {
			budget = max(budget, int(math.Ceil(limit)))
		}
	}
	return budget
}

// serializeConversation follows the Python summarizer's tool call layout so
// an empty assistant message still tells the summary model what it did.
func serializeConversation(entries []item) string {
	toolNames := make(map[string]string)
	for _, entry := range entries {
		calls, _ := entry.message["tool_calls"].([]any)
		for _, raw := range calls {
			call, _ := raw.(map[string]any)
			function, _ := call["function"].(map[string]any)
			if id, name := asString(call["id"]), asString(function["name"]); id != "" && name != "" {
				toolNames[id] = name
			}
		}
	}
	var lines []string
	for _, entry := range entries {
		if entry.entry.Kind == "context" && !sessions.IsMessageContext(entry.entry) {
			continue
		}
		message := entry.message
		role := asString(message["role"])
		if role == "" {
			role = "unknown"
		}
		if role == "tool" {
			name := toolNames[asString(message["tool_call_id"])]
			if name == "" {
				name = asString(message["name"])
			}
			if name == "" {
				name = "tool"
			}
			lines = append(lines, "[tool:"+name+"]")
		} else {
			lines = append(lines, "["+role+"]")
		}
		content := message["content"]
		if value, ok := content.(string); ok {
			if value != "" {
				lines = append(lines, value)
			}
		} else if parts, ok := content.([]any); ok {
			for _, part := range parts {
				field, _ := part.(map[string]any)
				if field["type"] == "text" && asString(field["text"]) != "" {
					lines = append(lines, asString(field["text"]))
				}
			}
		} else if content != nil {
			value, _ := json.MarshalIndent(content, "", "  ")
			lines = append(lines, string(value))
		}
		calls, _ := message["tool_calls"].([]any)
		if len(calls) > 0 {
			lines = append(lines, "<tool_calls>")
			for _, raw := range calls {
				call, _ := raw.(map[string]any)
				function, _ := call["function"].(map[string]any)
				if function == nil {
					continue
				}
				name := asString(function["name"])
				if name == "" {
					name = "unknown"
				}
				arguments := asString(function["arguments"])
				if arguments == "" && function["arguments"] != nil {
					value, _ := json.Marshal(function["arguments"])
					arguments = string(value)
				}
				chars := []rune(arguments)
				if len(chars) > 160 {
					arguments = string(chars[:157]) + "..."
				}
				lines = append(lines, "  - "+name+"("+arguments+")")
			}
			lines = append(lines, "</tool_calls>")
		}
		lines = append(lines, "")
	}
	return strings.TrimRight(strings.Join(lines, "\n"), "\n")
}

func newID() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}
