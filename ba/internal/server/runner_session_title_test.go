package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

type titleQueryFunc func(context.Context, sessionTitleRequest, *sessionTitleResult) error

func (f titleQueryFunc) GenerateFinalization(ctx context.Context, input, output any) error {
	return f(ctx, input.(sessionTitleRequest), output.(*sessionTitleResult))
}

func titleFixture(t *testing.T, pg bool) consumer.Consumer {
	t.Helper()
	c, _ := finalizationFixtureDB(t, pg)
	for _, query := range []string{
		"ALTER TABLE sessions ADD COLUMN shared BOOLEAN NOT NULL DEFAULT TRUE",
		"ALTER TABLE sessions ADD COLUMN replay_state TEXT",
		"ALTER TABLE sessions ADD COLUMN parent_session_id TEXT",
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	return c
}

func appendTitleRecords(t *testing.T, c consumer.Consumer, records ...sessions.Entry) uint64 {
	t.Helper()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	written, err := w.AppendBatch(context.Background(), records)
	if err != nil {
		t.Fatal(err)
	}
	return written[len(written)-1].LogSeq
}

func titleStart(t *testing.T, rid, reason string, headless bool) sessions.Entry {
	t.Helper()
	spec := json.RawMessage(fmt.Sprintf(`{"model":"chosen-model","start_reason":%q,"headless":%t}`, reason, headless))
	start, err := sessions.RunStartEntry(rid, spec)
	if err != nil {
		t.Fatal(err)
	}
	return start
}

func titleMessage(rid, content string) sessions.Entry {
	return sessions.Entry{
		Kind: "message", ID: rid + "-input", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":` + content + `}`),
		Extra:   map[string]json.RawMessage{"input_run_id": json.RawMessage(fmt.Sprintf("%q", rid))},
	}
}

func TestSessionTitleFinishesAfterInterruptedRun(t *testing.T) {
	c := titleFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := make(chan sessionTitleRequest, 1)
	release := make(chan struct{})
	rooms := make(chan string, 3)
	query := titleQueryFunc(func(ctx context.Context, input sessionTitleRequest, output *sessionTitleResult) error {
		started <- input
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
		}
		output.Title = "季度报告"
		return nil
	})
	c = withSessionTitles(ctx, c, query, func(_ context.Context, event, room string, value any) error {
		payload := value.(map[string]any)
		if event != "session:updated" || payload["intent"] != "季度报告" || payload["session_id"] != "s1" {
			t.Errorf("event=%q payload=%v", event, payload)
		}
		rooms <- room
		return nil
	})

	// Run start and input arrive in different consumption batches.
	appendTitleRecords(t, c, titleStart(t, "r1", "user", false))
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	appendTitleRecords(t, c, titleMessage("r1", `[{"type":"text","text":"生成季度报告\n\n[附件: a.txt]\nfile body"}]`))
	consumeCtx, cancelConsume := context.WithCancel(ctx)
	defer cancelConsume()
	if err := c.Consume(consumeCtx, "s1"); err != nil {
		t.Fatal(err)
	}
	select {
	case input := <-started:
		if input != (sessionTitleRequest{"session_title", "s1", "r1", "chosen-model", "生成季度报告"}) {
			t.Fatalf("unexpected title input: %+v", input)
		}
	case <-ctx.Done():
		t.Fatal("Consume did not return and start title generation before the deadline")
	}
	cancelConsume()
	end, err := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "interrupted"})
	if err != nil {
		t.Fatal(err)
	}
	appendTitleRecords(t, c, end)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	close(release)
	for _, want := range []string{"s1", "s1:status", "s1:shared"} {
		select {
		case room := <-rooms:
			if room != want {
				t.Fatalf("room=%q want=%q", room, want)
			}
		case <-ctx.Done():
			t.Fatalf("missing broadcast to %s", want)
		}
	}
	var title, status string
	if err := c.DB.QueryRow(`SELECT intent,status FROM sessions`).Scan(&title, &status); err != nil {
		t.Fatal(err)
	}
	if title != "季度报告" || status != "interrupted" {
		t.Fatalf("title=%q status=%q", title, status)
	}
}

func TestSessionTitleManualRenameWins(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprintf("pg=%t", pg), func(t *testing.T) {
			c := titleFixture(t, pg)
			seq := appendTitleRecords(t, c, titleStart(t, "r1", "user", false), titleMessage("r1", `"first"`))
			query := titleQueryFunc(func(ctx context.Context, _ sessionTitleRequest, output *sessionTitleResult) error {
				output.Title = "automatic"
				_, err := c.DB.ExecContext(ctx, `UPDATE sessions SET intent='manual'`)
				return err
			})
			emit := func(context.Context, string, string, any) error {
				t.Error("broadcast after losing the CAS")
				return nil
			}
			if err := generateSessionTitle(context.Background(), c, query, emit, "s1", map[uint64]bool{seq: true}, &sync.Map{}); err != nil {
				t.Fatal(err)
			}
			var title string
			if err := c.DB.QueryRow(`SELECT intent FROM sessions`).Scan(&title); err != nil || title != "manual" {
				t.Fatalf("title=%q err=%v", title, err)
			}
		})
	}
}

func TestSessionTitleOnlyAttemptsFirstEligibleInput(t *testing.T) {
	for _, name := range []string{"attachments", "child", "headless", "replay", "replay-fallback", "imported", "legacy-marker"} {
		t.Run(name, func(t *testing.T) {
			c := titleFixture(t, false)
			var update string
			var prefix []sessions.Entry
			reason := "user"
			switch name {
			case "child":
				update = `UPDATE sessions SET parent_session_id='parent'`
			case "replay":
				update = `UPDATE sessions SET replay_state='{"status":"replay"}'`
			case "replay-fallback":
				reason = "replay-fallback"
			case "imported":
				w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				archive := []byte(`{"kind":"session_header","id":"source"}` + "\n" +
					`{"kind":"message","id":"imported","message":{"role":"user","content":"old"}}` + "\n")
				_, err = w.ImportHistory(context.Background(), archive, nil)
				w.Close()
				if err != nil {
					t.Fatal(err)
				}
			case "legacy-marker":
				prefix = append(prefix, sessions.Entry{Kind: "post_chat_followup", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"auto_title_generated":true}`)}})
			}
			if update != "" {
				if _, err := c.DB.Exec(update); err != nil {
					t.Fatal(err)
				}
			}
			calls := 0
			query := titleQueryFunc(func(_ context.Context, input sessionTitleRequest, _ *sessionTitleResult) error {
				calls++
				if input.Prompt != "first real text" {
					t.Errorf("unexpected title input: %+v", input)
				}
				return nil // A failed attempt leaves the title empty.
			})
			check := func(seq uint64, want int) {
				t.Helper()
				if err := generateSessionTitle(context.Background(), c, query, nil, "s1", map[uint64]bool{seq: true}, &sync.Map{}); err != nil {
					t.Fatal(err)
				}
				if calls != want {
					t.Fatalf("model calls=%d want=%d", calls, want)
				}
			}
			content := `"first real text"`
			if name == "attachments" {
				content = `[{"type":"image_url","image_url":{"url":"uploaded"}},{"type":"text","text":"[上下文: 页面]\n摘要"},{"type":"text","text":"[附件: a.txt] 已上传到工作区路径: /workspace/a.txt"}]`
			}
			prefix = append(prefix, titleStart(t, "r1", reason, name == "headless"), titleMessage("r1", content))
			check(appendTitleRecords(t, c, prefix...), 0)
			if name == "attachments" {
				check(appendTitleRecords(t, c, titleStart(t, "r2", "user", false), titleMessage("r2", `"first real text"`)), 1)
				check(appendTitleRecords(t, c, titleStart(t, "r3", "user", false), titleMessage("r3", `"later text"`)), 1)
			}
		})
	}
}

func TestSessionTitleQueuesBeyondActiveWorkers(t *testing.T) {
	c := titleFixture(t, false)
	c.DB.SetMaxOpenConns(1)
	for _, sid := range []string{"s2", "s3", "s4", "s5"} {
		for _, sub := range []string{".blade/history", "workspace"} {
			if err := os.MkdirAll(filepath.Join(c.Workspace, sid, sub), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := c.DB.Exec(`INSERT INTO sessions (id, user_id, status, updated_at, intent, shared) VALUES (?, 'u', 'created', '', '', 0)`, sid); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := make(chan string, 5)
	release := make(chan struct{})
	titled := make(chan string, 5)
	query := titleQueryFunc(func(ctx context.Context, input sessionTitleRequest, output *sessionTitleResult) error {
		started <- input.SessionID
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
		}
		output.Title = "标题-" + input.SessionID
		return nil
	})
	c = withSessionTitles(ctx, c, query, func(_ context.Context, _ string, room string, _ any) error {
		if len(room) == 2 {
			titled <- room
		}
		return nil
	})
	for _, sid := range []string{"s1", "s2", "s3", "s4", "s5"} {
		w, err := sessions.OpenWriter(c.Workspace, sid, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.AppendBatch(ctx, []sessions.Entry{titleStart(t, "r-"+sid, "user", false), titleMessage("r-"+sid, `"prompt `+sid+`"`)}); err != nil {
			w.Close()
			t.Fatal(err)
		}
		w.Close()
		if err := c.Consume(ctx, sid); err != nil {
			t.Fatal(err)
		}
	}
	for range 4 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("expected 4 active title workers")
		}
	}
	close(release)
	got := map[string]bool{}
	for range 5 {
		select {
		case sid := <-titled:
			got[sid] = true
		case <-ctx.Done():
			t.Fatalf("only %d/5 sessions titled: %v", len(got), got)
		}
	}
}
