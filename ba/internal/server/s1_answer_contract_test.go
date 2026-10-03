package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func s1AnswerFixture(t *testing.T) (string, runner.Redis) {
	t.Helper()
	workspace := t.TempDir()
	mini := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: mini.Addr()})}
	t.Cleanup(func() { _ = queue.Client.Close() })
	if err := queue.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, sid := range []string{"s1", "s2"} {
		for _, suffix := range []string{".blade/history", "workspace"} {
			if err := os.MkdirAll(filepath.Join(workspace, sid, suffix), 0700); err != nil {
				t.Fatal(err)
			}
		}
		w, err := sessions.OpenWriter(workspace, sid, nil)
		if err != nil {
			t.Fatal(err)
		}
		start, _ := sessions.RunStartEntry("paused-"+sid, json.RawMessage(`{"branch_tip":""}`))
		message, _ := json.Marshal(map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{"id": "q-" + sid, "type": "function", "function": map[string]any{"name": "AskUserQuestion", "arguments": `{"questions":[{"question":"Choose?","options":["A","B"]}]}`}}}})
		pause, _ := json.Marshal(map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": "q-" + sid})
		end, _ := sessions.RunEndEntry("paused-"+sid, sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "paused", PauseToolData: pause})
		for _, entry := range []sessions.Entry{start, {Kind: "message", ID: "question-" + sid, LoopName: "root", Message: message}, end} {
			if _, err := w.Append(context.Background(), entry); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
	}
	return workspace, queue
}

func TestS1RootAnswerKeepsPersistedIdentityAndStructuredData(t *testing.T) {
	workspace, queue := s1AnswerFixture(t)
	ctx := context.Background()
	answer := map[string]any{"tool_call_id": "q-s1", "selections": map[string]any{"0": []any{float64(0)}}, "custom": map[string]any{}, "answer": "关于需要确认的问题，用户的回答如下：\n- Choose? -> A"}
	runID, err := SubmitRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-s1", answer)
	if err != nil || runID == "" {
		t.Fatalf("run=%s err=%v", runID, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	entry := history.Entries[len(history.Entries)-1]
	if entry.Kind != "ask_user_answer" || entry.ID == "" || entry.ParentID != "question-s1" || entry.LoopName != "root" {
		t.Fatalf("entry=%+v", entry)
	}
	var data map[string]any
	_ = json.Unmarshal(entry.Extra["data"], &data)
	if !reflect.DeepEqual(data, answer) {
		t.Fatalf("data=%v want=%v", data, answer)
	}
	raw, _ := json.Marshal(entry)
	var record map[string]any
	_ = json.Unmarshal(raw, &record)
	events := projections.EventsFromRecord(record)
	if len(events) != 1 || events[0].Type != "loop:ask_user_answer" || events[0].Payload["entry_id"] != entry.ID || !reflect.DeepEqual(events[0].Payload["answer_data"], data) {
		t.Fatalf("answer event=%+v", events)
	}
	reader := RunnerLogReader{Workspace: workspace, SessionID: "s1"}
	records, err := reader.Read(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	wire, _ := json.Marshal(records)
	if !strings.Contains(string(wire), "turn:snapshot") || !strings.Contains(string(wire), entry.ID) || !strings.Contains(string(wire), `"selections":{"0":[0]}`) {
		t.Fatalf("answer missing from real R5 snapshot: %s", wire)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 || claims[0].Request.Input.StartReason != "ask-user-resume" {
		t.Fatalf("claims=%+v err=%v", claims, err)
	}
}

func TestS1AnswerRejectsForeignStaleAndMismatchedQuestionWithoutWrite(t *testing.T) {
	for _, kind := range []string{"foreign", "stale", "mismatched", "empty-id"} {
		t.Run(kind, func(t *testing.T) {
			workspace, queue := s1AnswerFixture(t)
			before, err := os.ReadFile(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			id := "q-s1"
			answerID := id
			switch kind {
			case "foreign":
				id, answerID = "q-s2", "q-s2"
			case "stale":
				id, answerID = "old-question", "old-question"
			case "mismatched":
				answerID = "q-s2"
			case "empty-id":
				id, answerID = "", ""
			}
			_, err = SubmitRunnerAnswer(context.Background(), workspace, queue, "s1", "alice", id, map[string]any{"tool_call_id": answerID, "answer": "yes"})
			if err == nil {
				t.Fatal("invalid question accepted")
			}
			after, readErr := os.ReadFile(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if readErr != nil || string(after) != string(before) {
				t.Fatalf("rejected answer mutated history: %v", readErr)
			}
			claims, claimErr := queue.ClaimNew(context.Background(), "runner", 10)
			if claimErr != nil || len(claims) != 0 {
				t.Fatalf("rejected answer started work: %v %v", claims, claimErr)
			}
		})
	}
}
