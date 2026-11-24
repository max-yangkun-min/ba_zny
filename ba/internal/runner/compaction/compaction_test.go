package compaction

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type summaryModel struct {
	calls    int
	request  llm.Request
	requests []llm.Request
}

type failingSummaryModel struct{}

func (failingSummaryModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	return llm.Message{}, errors.New("provider unavailable")
}

type blockingSummaryModel struct{ entered chan struct{} }

func (m *blockingSummaryModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	close(m.entered)
	<-ctx.Done()
	return llm.Message{}, ctx.Err()
}

func (m *summaryModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.request = request
	m.requests = append(m.requests, request)
	m.calls++
	return llm.Message{Role: "assistant", Content: "## 用户目标\n继续完成任务"}, nil
}

func TestCompactionKeepsLatestUserTurnAndPersistsRange(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, item := range []struct{ id, role, text string }{
		{"user-1", "user", "old task"}, {"assistant-1", "assistant", "old result"},
		{"user-2", "user", "current task"}, {"assistant-2", "assistant", "current result"},
	} {
		message, _ := json.Marshal(map[string]string{"role": item.role, "content": item.text})
		if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: item.id, ParentID: parent, LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		parent = item.id
	}
	end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
	if _, err := w.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	model := &summaryModel{}
	spec := serverapi.RunSpec{CompactionRatio: 0.01, Provider: serverapi.Provider{Model: "test", ContextWindow: 2048, RequestTimeoutSeconds: 42, VerifyTLS: new(bool), SupportsStreamUsage: true}}
	tip, err := Run(ctx, workspace, "s1", parent, "auto", spec, serverapi.Credential{}, model, w, runner.Redis{})
	if err != nil || tip == "" || model.calls != 1 {
		t.Fatalf("compaction tip=%q calls=%d err=%v", tip, model.calls, err)
	}
	if model.request.RequestTimeout != 42*time.Second || model.request.VerifyTLS == nil || *model.request.VerifyTLS || !model.request.StreamUsage {
		t.Fatalf("compaction lost provider policy: %+v", model.request)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if history.ActiveBranch != tip || len(history.Entries) != 7 || history.Entries[4].Kind != "run_end" || !sessions.IsCompactionAnnotation(history.Entries[5]) || history.Entries[6].Kind != "compaction" {
		t.Fatalf("history order=%+v", history.Entries)
	}
	var data map[string]any
	if err := json.Unmarshal(history.Entries[6].Extra["data"], &data); err != nil {
		t.Fatal(err)
	}
	rangeData, _ := data["summary_range"].(map[string]any)
	if rangeData["start_entry_id"] != "user-1" || rangeData["end_entry_id"] != "assistant-1" {
		t.Fatalf("summary range=%v", rangeData)
	}
}

func TestSerializeConversationMatchesPythonToolLayout(t *testing.T) {
	entries := []item{
		{entry: sessions.Entry{Kind: "message"}, message: map[string]any{"role": "assistant", "content": "", "tool_calls": []any{
			map[string]any{"id": "call-1", "function": map[string]any{"name": "Read", "arguments": `{"file_path":"/tmp/计划.md"}`}},
		}}},
		{entry: sessions.Entry{Kind: "message"}, message: map[string]any{"role": "tool", "tool_call_id": "call-1", "content": "文件内容"}},
	}
	want := "[assistant]\n<tool_calls>\n  - Read({\"file_path\":\"/tmp/计划.md\"})\n</tool_calls>\n\n[tool:Read]\n文件内容"
	if got := serializeConversation(entries); got != want {
		t.Fatalf("summary input differs from Python layout:\n%s\nwant:\n%s", got, want)
	}
}

func TestProviderUsageBaselineCountsOnlyLaterMessages(t *testing.T) {
	items := []item{
		{entry: sessions.Entry{Kind: "message", ID: "u1"}, message: map[string]any{"role": "user", "content": "old"}},
		{entry: sessions.Entry{Kind: "message", ID: "a1"}, message: map[string]any{"role": "assistant", "content": "done", "_usage": map[string]any{"prompt_tokens": float64(900)}}},
		{entry: sessions.Entry{Kind: "message", ID: "u2"}, message: map[string]any{"role": "user", "content": "new"}},
	}
	active := []sessions.Entry{items[0].entry, items[1].entry, items[2].entry}
	want := 900 + roughTokensWithVision(items[2:], false)
	if got := tokensWithUsageBaseline(items, active, roughTokensWithVision(items, false)+100, func(later []item) int { return roughTokensWithVision(later, false) }); got != want {
		t.Fatalf("provider baseline=%d, want %d", got, want)
	}
	active = append(active, sessions.Entry{Kind: "tool_result_archive", ID: "archive"})
	if got := tokensWithUsageBaseline(items, active, roughTokensWithVision(items, false)+100, func(later []item) int { return roughTokensWithVision(later, false) }); got != roughTokensWithVision(items, false)+100 {
		t.Fatalf("archive must invalidate baseline, got %d", got)
	}
}

func TestArchiveMatchesPythonSkillAndSourceReference(t *testing.T) {
	artifacts := t.TempDir()
	orphan := filepath.Join(artifacts, ".tmp-interrupted")
	committed := filepath.Join(artifacts, "cmp-previous")
	for _, path := range []string{orphan, committed} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	content := strings.Repeat("<中文>", 3000)
	entries := []item{
		{entry: sessions.Entry{Kind: "message", ID: "assistant"}, message: map[string]any{
			"role": "assistant", "tool_calls": []any{map[string]any{
				"id": "call-1", "function": map[string]any{"name": "RunSkillTool", "arguments": `{"file_path":"/workspace/原文.pdf"}`},
			}},
		}},
		{entry: sessions.Entry{Kind: "message", ID: "tool"}, message: map[string]any{
			"role": "tool", "tool_call_id": "call-1", "content": content,
		}},
	}
	plan, rewritten, err := prepareArchive(t.TempDir(), "s1", serverapi.RunSpec{
		ArtifactsDir: artifacts, ArtifactsDisplay: "/artifacts",
	}, entries, "cmp-1", false)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.discard()
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan archive directory survived: %v", err)
	}
	if _, err := os.Stat(committed); err != nil {
		t.Fatalf("committed archive directory was removed: %v", err)
	}
	if len(plan.files) != 1 || plan.files[0].Filename != "call-1.json" || plan.files[0].ToolName != "RunSkillTool" {
		t.Fatalf("archive file=%+v", plan.files)
	}
	serialized, _ := archiveJSON(content, false)
	if plan.files[0].SizeBytes != len(serialized) {
		t.Fatalf("size=%d want=%d", plan.files[0].SizeBytes, len(serialized))
	}
	preview := rewritten[1].message["content"].(string)
	if !strings.Contains(preview, "原始文件: /workspace/原文.pdf") || !strings.Contains(preview, "预览: <中文>") {
		t.Fatalf("archive preview=%q", preview)
	}
	pretty, _ := archiveJSON(map[string]any{"a": "中文<"}, false)
	if string(pretty) != `{"a": "中文<"}` {
		t.Fatalf("archive JSON escaping=%s", pretty)
	}
}

func TestThreeSummaryFailuresUseFallbackOnlyForForcedRetry(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, entry := range []struct{ id, role string }{{"user-1", "user"}, {"assistant-1", "assistant"}, {"user-2", "user"}} {
		message, _ := json.Marshal(map[string]string{"role": entry.role, "content": entry.id})
		if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: entry.id, ParentID: parent,
			LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		parent = entry.id
	}
	spec := serverapi.RunSpec{CompactionRatio: 0.75, Provider: serverapi.Provider{Model: "test", ContextWindow: 128000}}
	for attempt, trigger := range []string{"manual", "manual", "forced_retry"} {
		tip, err := Run(ctx, workspace, "s1", parent, trigger, spec, serverapi.Credential{}, failingSummaryModel{}, w, runner.Redis{})
		if attempt < 2 && (err == nil || tip != "") {
			t.Fatalf("attempt %d unexpectedly recovered: tip=%s err=%v", attempt+1, tip, err)
		}
		if attempt == 2 && (err != nil || tip == "") {
			t.Fatalf("third forced attempt failed: tip=%s err=%v", tip, err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	last := history.Entries[len(history.Entries)-1]
	var data map[string]any
	if err := json.Unmarshal(last.Extra["data"], &data); err != nil || data["fallback_applied"] != true || data["fallback_reason"] != "摘要连续 3 次生成失败" {
		t.Fatalf("fallback data=%v err=%v", data, err)
	}
	if !strings.Contains(string(last.Message), "原始记录仍保留在会话历史中") {
		t.Fatalf("fallback summary=%s", last.Message)
	}
	stateRaw, err := os.ReadFile(failureStatePath(workspace, "s1"))
	if err != nil {
		t.Fatal(err)
	}
	var state failureState
	if err := json.Unmarshal(stateRaw, &state); err != nil || state.ConsecutiveFailures != 0 {
		t.Fatalf("failure state=%s err=%v", stateRaw, err)
	}
}

func TestManualCompactionSkipPersistsFailedProjectionRecord(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"only one turn"}`)}); err != nil {
		t.Fatal(err)
	}
	_, err = Run(ctx, workspace, "s1", "user-1", "manual", serverapi.RunSpec{
		CompactionRatio: 0.75, Provider: serverapi.Provider{ContextWindow: 128000}},
		serverapi.Credential{}, &summaryModel{}, w, runner.Redis{})
	if err != ErrSkipped {
		t.Fatalf("skip error=%v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) != 2 || history.Entries[1].Kind != "compaction" || len(history.Entries[1].Message) != 0 {
		t.Fatalf("failed compaction was not persisted: %+v", history.Entries)
	}
	var data map[string]any
	if err := json.Unmarshal(history.Entries[1].Extra["data"], &data); err != nil {
		t.Fatal(err)
	}
	if data["status"] != "failed" || data["fallback_applied"] != false {
		t.Fatalf("failure data=%v", data)
	}
}

func TestManualCompactionCancelPersistsInterruptedRecord(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, id := range []string{"user-1", "assistant-1", "user-2"} {
		role := "user"
		if id == "assistant-1" {
			role = "assistant"
		}
		message, _ := json.Marshal(map[string]string{"role": role, "content": id})
		if _, err := w.Append(context.Background(), sessions.Entry{Kind: "message", ID: id, ParentID: parent,
			LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	model := &blockingSummaryModel{entered: make(chan struct{})}
	done := make(chan error, 1)
	go func() {
		_, err := Run(ctx, workspace, "s1", parent, "manual", serverapi.RunSpec{
			CompactionRatio: 0.75, Provider: serverapi.Provider{ContextWindow: 128000}},
			serverapi.Credential{}, model, w, runner.Redis{})
		done <- err
	}()
	select {
	case <-model.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("summary did not start")
	}
	cancel()
	select {
	case err := <-done:
		if err != context.Canceled {
			t.Fatalf("cancel result=%v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("summary did not stop")
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	last := history.Entries[len(history.Entries)-1]
	var data map[string]any
	_ = json.Unmarshal(last.Extra["data"], &data)
	if last.Kind != "compaction" || data["status"] != "interrupted" {
		t.Fatalf("canceled compaction not persisted: %+v data=%v", last, data)
	}
}

func TestLargeSkillResultIsArchivedBeforeSummary(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	artifacts := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, message := range []struct {
		id   string
		body map[string]any
	}{
		{"user-1", map[string]any{"role": "user", "content": "old task"}},
		{"assistant-1", map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "skill-call", "function": map[string]any{"name": "RunSkillTool", "arguments": "{}"}}}}},
		{"tool-1", map[string]any{"role": "tool", "tool_call_id": "skill-call", "content": strings.Repeat("a", 15000)}},
		{"user-2", map[string]any{"role": "user", "content": "current task"}},
	} {
		raw, _ := json.Marshal(message.body)
		if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: message.id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = message.id
	}
	spec := serverapi.RunSpec{CompactionRatio: 0.75, Provider: serverapi.Provider{Model: "test", ContextWindow: 3000},
		ArtifactsDir: artifacts, ArtifactsDisplay: "/root/.blade/runtime/s1/artifacts"}
	tip, err := Run(ctx, workspace, "s1", parent, "manual", spec, serverapi.Credential{}, &summaryModel{}, w, runner.Redis{})
	if err != nil || tip == "" {
		t.Fatalf("summary archive tip=%s err=%v", tip, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Files []archivedFile `json:"archived_files"`
	}
	if err := json.Unmarshal(history.Entries[len(history.Entries)-1].Extra["data"], &data); err != nil {
		t.Fatal(err)
	}
	if len(data.Files) != 1 || !strings.HasPrefix(data.Files[0].RelativePath, spec.ArtifactsDisplay) {
		t.Fatalf("archive metadata=%+v", data.Files)
	}
	archived := filepath.Join(artifacts, strings.TrimPrefix(filepath.Dir(data.Files[0].RelativePath), spec.ArtifactsDisplay+"/"), data.Files[0].Filename)
	if raw, err := os.ReadFile(archived); err != nil || !strings.Contains(string(raw), strings.Repeat("a", 100)) {
		t.Fatalf("archive file=%s err=%v", archived, err)
	}
}

func TestSingleTurnLargeToolUsesInlineArchive(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, message := range []struct {
		id   string
		body map[string]any
	}{
		{"user-1", map[string]any{"role": "user", "content": "task"}},
		{"assistant-1", map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call", "function": map[string]any{"name": "Bash", "arguments": "{}"}}}}},
		{"tool-1", map[string]any{"role": "tool", "tool_call_id": "call", "content": strings.Repeat("x", 15000)}},
	} {
		raw, _ := json.Marshal(message.body)
		if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: message.id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = message.id
	}
	artifacts := t.TempDir()
	spec := serverapi.RunSpec{CompactionRatio: 0.75, Provider: serverapi.Provider{ContextWindow: 5000},
		ArtifactsDir: artifacts, ArtifactsDisplay: ".agent/artifacts"}
	tip, err := Run(ctx, workspace, "s1", parent, "auto", spec, serverapi.Credential{}, &summaryModel{}, w, runner.Redis{})
	if err != nil || tip == "" {
		t.Fatalf("inline archive tip=%s err=%v", tip, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if history.Entries[len(history.Entries)-1].Kind != "tool_result_archive" {
		t.Fatalf("last entry=%+v", history.Entries[len(history.Entries)-1])
	}
	var data struct {
		Calls []archivedCall `json:"archived_tool_calls"`
	}
	_ = json.Unmarshal(history.Entries[len(history.Entries)-1].Extra["data"], &data)
	if len(data.Calls) != 1 || data.Calls[0].EntryID != "tool-1" || !strings.Contains(data.Calls[0].ReplacementContent, "历史工具结果已折叠") {
		t.Fatalf("inline archive calls=%+v", data.Calls)
	}
}

func TestRoughTokensCountsChineseCharactersLikePython(t *testing.T) {
	entries := []item{{message: map[string]any{"role": "user", "content": strings.Repeat("中文", 100)}}}
	serialized, err := json.Marshal([]map[string]any{entries[0].message})
	if err != nil {
		t.Fatal(err)
	}
	want := max(1, len([]rune(string(serialized)))*13/40)
	if got := roughTokens(entries); got != want {
		t.Fatalf("Chinese token estimate=%d, want %d Unicode-based tokens", got, want)
	}
}

func TestRoughTokensCountsImageDimensionsWithoutBase64Text(t *testing.T) {
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 64, 32))); err != nil {
		t.Fatal(err)
	}
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(encoded.Bytes())
	for _, source := range []map[string]any{
		{"url": dataURL},
		{"url": dataURL, "width": float64(64), "height": float64(32)},
	} {
		entry := []item{{message: map[string]any{"role": "user", "content": []any{map[string]any{
			"type": "image_url", "image_url": source,
		}}}}}
		textOnly := roughTokensWithVision(entry, false)
		if textOnly >= len(dataURL)/4 {
			t.Fatalf("base64 was counted as text: %d", textOnly)
		}
		if got := roughTokensWithVision(entry, true); got != textOnly+4 {
			t.Fatalf("image token estimate=%d, want %d", got, textOnly+4)
		}
	}
}

func TestSingleTurnCanSummarizeWhenArchiveDoesNotFit(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	// Keep a valid tool pair whose call arguments still exceed the input budget
	// after the result is archived. A complete summary fits in the real window.
	for _, entry := range []struct{ id, role, content string }{
		{"user-1", "user", "task"},
		{"assistant-1", "assistant", ""},
		{"tool-1", "tool", strings.Repeat("x", 15000)},
	} {
		message, _ := json.Marshal(map[string]any{"role": entry.role, "content": entry.content,
			"tool_call_id": "call", "name": "Bash"})
		if entry.role == "assistant" {
			message, _ = json.Marshal(map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call", "type": "function", "function": map[string]any{"name": "Bash", "arguments": strings.Repeat("x", 1800)}}}})
		}
		if _, err := w.Append(ctx, sessions.Entry{Kind: "message", ID: entry.id, ParentID: parent,
			LoopName: "root", Message: message}); err != nil {
			t.Fatal(err)
		}
		parent = entry.id
	}
	artifacts := t.TempDir()
	spec := serverapi.RunSpec{CompactionRatio: 0.75, Provider: serverapi.Provider{ContextWindow: 1024, MaxTokens: new(512)},
		ArtifactsDir: artifacts, ArtifactsDisplay: ".agent/artifacts"}
	_, err = Run(ctx, workspace, "s1", parent, "auto", spec, serverapi.Credential{}, &summaryModel{}, w, runner.Redis{})
	if err != nil {
		t.Fatalf("single turn must remain compactable: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) != 5 || history.Entries[4].Kind != "compaction" {
		t.Fatalf("expected summary fallback with original history retained: %+v", history.Entries)
	}
}

type rejectingCompactionWriter struct{ *sessions.Writer }

func (writer rejectingCompactionWriter) Append(ctx context.Context, entry sessions.Entry) (sessions.Entry, error) {
	if writer.Writer != nil && sessions.IsCompactionAnnotation(entry) {
		return writer.Writer.Append(ctx, entry)
	}
	return sessions.Entry{}, errors.New("append failed")
}

func TestFailedInlineArchivePersistsTerminal(t *testing.T) {
	ctx := context.Background()
	workspace := t.TempDir()
	for _, path := range []string{filepath.Join(workspace, "s1", ".blade", "history"), filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent := ""
	for _, item := range []struct {
		id      string
		message map[string]any
	}{
		{"user", map[string]any{"role": "user", "content": "task"}},
		{"assistant", map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "call", "function": map[string]any{"name": "Bash", "arguments": "{}"}}}}},
		{"tool", map[string]any{"role": "tool", "tool_call_id": "call", "content": strings.Repeat("x", 15000)}},
	} {
		raw, _ := json.Marshal(item.message)
		if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: item.id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
			t.Fatal(err)
		}
		parent = item.id
	}
	defer writer.Close()
	_, err = Run(ctx, workspace, "s1", parent, "auto", serverapi.RunSpec{CompactionRatio: 0.75,
		Provider: serverapi.Provider{ContextWindow: 5000}, ArtifactsDir: t.TempDir(), ArtifactsDisplay: ".agent/artifacts"},
		serverapi.Credential{}, &summaryModel{}, rejectingCompactionWriter{writer}, runner.Redis{})
	if err == nil {
		t.Fatal("inline append unexpectedly succeeded")
	}
	entries, err := writer.Entries()
	if err != nil {
		t.Fatal(err)
	}
	var statuses []string
	for _, entry := range entries {
		if sessions.IsCompactionAnnotation(entry) {
			var data struct{ Status string }
			if err := json.Unmarshal(entry.Extra["data"], &data); err != nil {
				t.Fatal(err)
			}
			statuses = append(statuses, data.Status)
		}
	}
	if len(statuses) != 2 || statuses[0] != "streaming" || statuses[1] != "failed" {
		t.Fatalf("unpaired inline compaction records: %v", statuses)
	}
}

func TestPlanningActiveMatchesPythonDepthAndLegacyModeChange(t *testing.T) {
	mode := func(from, to string) sessions.Entry {
		data, _ := json.Marshal(map[string]string{"from": from, "to": to})
		return sessions.Entry{Kind: "mode_change", Extra: map[string]json.RawMessage{"data": data}}
	}
	cases := []struct {
		name    string
		entries []sessions.Entry
		want    bool
	}{
		{"legacy enter", []sessions.Entry{mode("default", "planning")}, true},
		{"legacy enter and exit", []sessions.Entry{mode("default", "planning"), mode("planning", "default")}, false},
		{"nested keeps outer", []sessions.Entry{{Kind: "planning_enter"}, {Kind: "planning_enter"}, {Kind: "planning_exit"}}, true},
		{"extra exit ignored", []sessions.Entry{{Kind: "planning_exit"}, {Kind: "planning_enter"}}, true},
	}
	for _, tc := range cases {
		if got := planningActive(tc.entries); got != tc.want {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
	}
}

func TestOutputBudgetFollowsRequestOverrides(t *testing.T) {
	base := 16000
	for _, tc := range []struct {
		name            string
		field           string
		thinking, extra map[string]any
		want            int
	}{
		{"provider", "", nil, nil, 16000},
		{"override", "", nil, map[string]any{"max_tokens": float64(32000)}, 32000},
		{"lower_override", "", nil, map[string]any{"max_tokens": 8000}, 8000},
		{"completion", "max_completion_tokens", nil, map[string]any{"max_completion_tokens": 32000}, 32000},
		{"other_field", "max_output_tokens", nil, map[string]any{"max_output_tokens": 24000}, 24000},
		{"thinking_then_extra", "", map[string]any{"max_tokens": 24000}, map[string]any{"max_tokens": 32000}, 32000},
		{"explicit_null", "", nil, map[string]any{"max_tokens": nil}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := outputTokenBudget(serverapi.Provider{MaxTokens: &base, MaxTokensField: tc.field, ThinkingParams: tc.thinking}, tc.extra)
			if got != tc.want {
				t.Fatalf("got %d want %d", got, tc.want)
			}
		})
	}
}
