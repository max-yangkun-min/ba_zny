package server

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func TestRunnerAnswerWriteThenDeliveryRecovery(t *testing.T) {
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
	pause, _ := json.Marshal(map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": "q1"})
	start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
	if _, err = w.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	question := sessions.Entry{Kind: "message", ID: "question", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"q1","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
	if _, err = w.Append(ctx, question); err != nil {
		t.Fatal(err)
	}
	end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: pause})
	if _, err = w.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	compactStart, _ := sessions.RunStartEntry("compact", json.RawMessage(`{"branch_tip":"question","start_reason":"manual-compaction"}`))
	compactEnd, _ := sessions.RunEndEntry("compact", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	for _, entry := range []sessions.Entry{compactStart, compactEnd} {
		if _, err = w.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	server := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: server.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	// Fail only delivery, after backlog has been read and answer persisted.
	hook := &answerDeliveryFailure{fail: true}
	queue.Client.(*redis.Client).AddHook(hook)
	answer := map[string]any{"tool_call_id": "q1", "answer": "选 A"}
	runID, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "u1", "q1", answer)
	if err == nil || runID == "" {
		t.Fatalf("expected delivery failure after durable answer, run=%q err=%v", runID, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) != 6 || history.Entries[5].Kind != "ask_user_answer" {
		t.Fatalf("answer not durable: %+v", history.Entries)
	}
	hook.fail = false
	count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "u1")
	if err != nil || count != 1 {
		t.Fatalf("recovery count=%d err=%v", count, err)
	}
	retried, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "u1", "q1", answer)
	if err != nil || retried != runID {
		t.Fatalf("retry run=%q err=%v", retried, err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(history.Entries) != 6 {
		t.Fatalf("duplicate answer: entries=%d err=%v", len(history.Entries), err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 10)
	if err != nil || len(claims) != 2 || claims[0].Request.RunID != runID || claims[1].Request.RunID != runID {
		t.Fatalf("pending deliveries: %+v err=%v", claims, err)
	}
}

func TestRecoverRunnerAnswerIgnoresRewoundAnswer(t *testing.T) {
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
	runID := answerRunID("q1", "answer")
	for _, entry := range []sessions.Entry{
		{Kind: "message", ID: "question", Message: json.RawMessage(`{"role":"assistant","content":"ask","tool_calls":[{"id":"q1"}]}`)},
		{Kind: "ask_user_answer", ID: "answer", ParentID: "question", Extra: map[string]json.RawMessage{
			"run_id": mustJSON(runID), "data": json.RawMessage(`{"tool_call_id":"q1","answer":"A"}`),
		}},
		{Kind: "rewind_marker", TargetID: "question"},
	} {
		if _, err := w.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
	if err != nil || count != 0 {
		t.Fatalf("rewound answer resubmitted: count=%d err=%v", count, err)
	}
}

func TestRunnerAnswerAfterRewindGetsNewRunID(t *testing.T) {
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
	pause := json.RawMessage(`{"tool_call_id":"q1"}`)
	start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"branch_tip":""}`))
	end, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: pause})
	for _, entry := range []sessions.Entry{start, {Kind: "message", ID: "question", Message: json.RawMessage(`{"role":"assistant","content":"ask","tool_calls":[{"id":"q1"}]}`)}, end} {
		if _, err := w.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	answer := map[string]any{"tool_call_id": "q1", "answer": "A"}
	first, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q1", answer)
	if err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	firstAnswer := history.Entries[len(history.Entries)-1]
	if first != answerRunID("q1", firstAnswer.ID) {
		t.Fatalf("first run ID %q does not match answer %q", first, firstAnswer.ID)
	}
	w, err = sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	resumeStart, _ := sessions.RunStartEntry(first, json.RawMessage(`{"branch_tip":"`+firstAnswer.ID+`"}`))
	resumeEnd, _ := sessions.RunEndEntry(first, sessions.RunOutcome{Status: "completed"})
	for _, entry := range []sessions.Entry{resumeStart, resumeEnd} {
		if _, err := w.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := w.TruncateTo(ctx, "question"); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q1", answer)
	if err != nil || second == first {
		t.Fatalf("reanswer run=%q first=%q err=%v", second, first, err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	secondAnswer := history.Entries[len(history.Entries)-1]
	if secondAnswer.Kind != "ask_user_answer" || second != answerRunID("q1", secondAnswer.ID) || secondAnswer.ID == firstAnswer.ID {
		t.Fatalf("second answer=%+v run=%q", secondAnswer, second)
	}
	count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
	if err != nil || count != 1 {
		t.Fatalf("recovery count=%d err=%v", count, err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 10)
	if err != nil || len(claims) != 3 || claims[1].Request.RunID != second || claims[2].Request.RunID != second {
		t.Fatalf("deliveries=%+v err=%v", claims, err)
	}
}

func TestRunnerAnswerResumesGoChildQuestion(t *testing.T) {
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
	start, _ := sessions.RunStartEntry("first", json.RawMessage(`{"branch_tip":""}`))
	childStart, _ := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: "first", LoopName: "agent:one", ParentLoopName: "root", Spec: json.RawMessage(`{"parent_tool_call_id":"fork-1"}`)})
	pauseData := json.RawMessage(`{"child_loop_name":"agent:one","child_pause_tool_call_id":"q-child","parent_fork_tool_call_id":"fork-1","pause_tool_data":{"name":"builtin:AskUserQuestion","tool_call_id":"q-child","source_loop":{"name":"agent:one"}}}`)
	end, _ := sessions.RunEndEntry("first", sessions.RunOutcome{Status: "waiting_for_input"})
	for _, entry := range []sessions.Entry{
		start,
		{Kind: "message", ID: "fork-call", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"fork-1"}]}`)},
		childStart,
		{Kind: "message", ID: "child-call", ParentID: "fork-call", LoopName: "agent:one", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"q-child"}]}`)},
		{Kind: "child_pause", LoopName: "root", Extra: map[string]json.RawMessage{"data": pauseData, "parent_tip": json.RawMessage(`"fork-call"`)}},
		end,
	} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	runID, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-child", map[string]any{"tool_call_id": "q-child", "answer": "yes"})
	if err != nil || runID == "" {
		t.Fatalf("child answer run=%q err=%v", runID, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	answer := history.Entries[len(history.Entries)-1]
	if answer.Kind != "ask_user_answer" || answer.LoopName != "agent:one" || answer.ParentID != "child-call" {
		t.Fatalf("child answer misplaced: %+v", answer)
	}
	if count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice"); err != nil || count != 1 {
		t.Fatalf("child recovery count=%d err=%v", count, err)
	}
	writer, err = sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	resumeStart, _ := sessions.RunStartEntry(runID, json.RawMessage(`{"branch_tip":"`+answer.ID+`"}`))
	childEnd, _ := sessions.LoopEntry("loop_ended", sessions.LoopBoundary{RunID: runID, LoopName: "agent:one", ParentLoopName: "root"})
	childEnd.Extra["parent_fork_tool_call_id"] = json.RawMessage(`"fork-1"`)
	resumeEnd, _ := sessions.RunEndEntry(runID, sessions.RunOutcome{Status: "completed"})
	for _, entry := range []sessions.Entry{resumeStart, childEnd,
		{Kind: "message", ID: "parent-result", ParentID: "fork-call", LoopName: "root", Message: json.RawMessage(`{"role":"tool","tool_call_id":"fork-1","content":"done"}`)},
		resumeEnd} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := writer.TruncateTo(ctx, "child-call"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-child", map[string]any{"tool_call_id": "q-child", "answer": "again"})
	if err != nil || second == runID {
		t.Fatalf("child reanswer run=%q first=%q err=%v", second, runID, err)
	}
}

func TestRunnerAnswerKeepsOldChildQuestionExpired(t *testing.T) {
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
	start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
	end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "waiting_for_input"})
	for _, entry := range []sessions.Entry{
		start,
		{Kind: "message", ID: "fork-call", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"fork-1"}]}`)},
		{Kind: "message", ID: "child-call", ParentID: "fork-call", LoopName: "agent:old", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"q-old"}]}`)},
		{Kind: "child_pause", LoopName: "root", Extra: map[string]json.RawMessage{
			"parent_tip": json.RawMessage(`"fork-call"`),
			"data":       json.RawMessage(`{"child_loop_name":"agent:old","child_pause_tool_call_id":"q-old","parent_fork_tool_call_id":"fork-1","pause_tool_data":{"tool_call_id":"q-old"}}`),
		}},
		end,
	} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	server := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: server.Addr()})}
	defer queue.Client.Close()
	_, err = SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-old", map[string]any{"tool_call_id": "q-old", "answer": "yes"})
	if !errors.Is(err, ErrOldChildQuestion) {
		t.Fatalf("old child error=%v", err)
	}
}

// Redis transport failure after a durable answer, rather than before backlog drain.
type answerDeliveryFailure struct{ fail bool }

func (h *answerDeliveryFailure) DialHook(next redis.DialHook) redis.DialHook {
	return func(ctx context.Context, network, addr string) (net.Conn, error) { return next(ctx, network, addr) }
}
func (h *answerDeliveryFailure) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if h.fail && (cmd.Name() == "evalsha" || cmd.Name() == "eval") {
			return errors.New("delivery unavailable")
		}
		return next(ctx, cmd)
	}
}
func (h *answerDeliveryFailure) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
