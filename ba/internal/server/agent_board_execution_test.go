package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func boardQueueFixture(t *testing.T, pg bool) (*queueDispatcher, consumer.Consumer) {
	t.Helper()
	d, c := subagentQueueFixture(t, pg)
	for _, query := range []string{
		"ALTER TABLE sessions ADD COLUMN is_headless BOOLEAN DEFAULT FALSE",
		"UPDATE sessions SET subagent_readonly=FALSE WHERE id='s1'",
		"CREATE TABLE agent_board_project(id INT PRIMARY KEY,user_id TEXT,owner_session_id TEXT,updated_at TEXT)",
		"INSERT INTO agent_board_project VALUES(1,'u','parent','')",
		"CREATE TABLE agent_board_project_member(project_id INT,user_id TEXT)",
		"INSERT INTO agent_board_project_member VALUES(1,'u')",
		"CREATE TABLE agent_board_task(id INT PRIMARY KEY,project_id INT,active_run_id INT,session_id TEXT,title TEXT,status TEXT,assignee_type TEXT,origin_session_id TEXT,solution_id TEXT,biz_role_id TEXT,execution_json TEXT,updated_at TEXT)",
		"INSERT INTO agent_board_task(id,project_id,title,status,assignee_type,origin_session_id) VALUES (1,1,'task one','todo','agent','parent'),(2,1,'task two','todo','agent',NULL),(3,1,'task three','todo','agent',NULL)",
		"CREATE TABLE agent_board_task_run(id INTEGER PRIMARY KEY,project_id INT,task_id INT,generation INT,state TEXT,instruction TEXT,session_id TEXT,solution_id TEXT,biz_role_id TEXT,origin_session_id TEXT,execution_json TEXT,error TEXT,runner_run_id TEXT,created_at TEXT,updated_at TEXT,UNIQUE(task_id,generation))",
		"CREATE TABLE agent_board_session(project_id INT,session_id TEXT UNIQUE,session_type TEXT,label TEXT,solution_id TEXT,biz_role_id TEXT,created_at TEXT,board_task_id INT,board_task_origin_session_id TEXT)",
		"CREATE TABLE agent_board_task_event(project_id INT,task_id INT,session_id TEXT,source_id TEXT,kind TEXT,description TEXT,err_msg TEXT,actor TEXT,payload_json TEXT,created_at TEXT,run_id INT)",
	} {
		if pg && strings.HasPrefix(query, "CREATE TABLE agent_board_task_run") {
			query = strings.Replace(query, "id INTEGER PRIMARY KEY", "id BIGSERIAL PRIMARY KEY", 1)
		}
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	c = withBoardExecution(c, d.business.notify, nil)
	d.business.reconcile = c.Consume
	return d, c
}

func dispatchBoardFixture(t *testing.T, d *queueDispatcher, id int64, sid, mode string, previous *int64) (int64, error) {
	t.Helper()
	raw, _ := json.Marshal(map[string]string{"mode": mode})
	return d.business.dispatchBoard(context.Background(), boardDispatch{
		TaskID: id, ProjectID: 1, SessionID: sid, Previous: previous, Actor: "u", Message: "do board work", Workspace: raw,
	})
}

func boardStatus(t *testing.T, c consumer.Consumer, id int64, want string) {
	t.Helper()
	var status string
	if err := c.DB.QueryRow("SELECT status FROM agent_board_task WHERE id="+sqlBind(c.Postgres, 1), id).Scan(&status); err != nil || status != want {
		t.Fatalf("status of %d = %s, want %s: %v", id, status, want, err)
	}
}

func TestBoardDispatchAndTerminalShareDurableQueue(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) {
			d, c := boardQueueFixture(t, pg)
			ctx := context.Background()
			binding, err := dispatchBoardFixture(t, d, 1, "s1", "git_worktree", nil)
			if err != nil {
				t.Fatal(err)
			}
			boardStatus(t, c, 1, "todo")
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			runSubagentQueueClaim(t, ctx, d, func(_ context.Context, r llm.Request) (llm.Message, error) {
				return llm.Message{Role: "assistant", Content: "board result"}, nil
			})
			apply := c.ApplyTx
			broken := c
			broken.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, read func() (sessions.History, error)) error {
				if err := apply(ctx, tx, sid, entry, read); err != nil {
					return err
				}
				if entry.Kind == "run_end" {
					return errors.New("injected cursor write failure")
				}
				return nil
			}
			if err = broken.Consume(ctx, "s1"); err == nil {
				t.Fatal("expected rollback")
			}
			boardStatus(t, c, 1, "todo")
			snapshot, _ := d.business.store.Snapshot(ctx, "parent")
			if len(snapshot.Items) != 0 {
				t.Fatal("notification escaped rollback")
			}
			for range 2 {
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
			}
			boardStatus(t, c, 1, "ended")
			snapshot, _ = d.business.store.Snapshot(ctx, "parent")
			if len(snapshot.Items) != 1 || !strings.Contains(snapshot.Items[0].Content, "board result") {
				t.Fatalf("expected one notification for equal parent and origin: %+v", snapshot.Items)
			}
			receipt, err := d.business.store.Prepared(ctx, "parent", *snapshot.Items[0].RequestID)
			source := queuedInputSource(snapshot.Items[0], receipt.Options)
			if err != nil || source == nil || source.Kind != "board" || source.ProjectID != 1 || source.TaskID != "1" {
				t.Fatalf("bad receipt: %+v / %+v / %v", receipt, source, err)
			}
			next, err := dispatchBoardFixture(t, d, 1, "s1", "git_worktree", &binding)
			if err != nil || next <= binding {
				t.Fatalf("follow-up %d: %v", next, err)
			}
			if _, err = dispatchBoardFixture(t, d, 1, "s1", "git_worktree", &binding); !errors.Is(err, errBoardChanged) {
				t.Fatalf("old generation accepted again: %v", err)
			}
			items, err := d.business.store.Snapshot(ctx, "s1")
			if err != nil || len(items.Items) != 1 {
				t.Fatalf("queued follow-up: %+v %v", items, err)
			}
			handled, err := d.business.settleUnstartedBoard(ctx, items.Items[0], "cancelled")
			if err != nil || !handled {
				t.Fatalf("cancelled follow-up: %v", err)
			}
			boardStatus(t, c, 1, "ended")
			snapshot, _ = d.business.store.Snapshot(ctx, "parent")
			if len(snapshot.Items) != 2 {
				t.Fatalf("cancellation lost the notification: %+v", snapshot.Items)
			}
			if _, err = dispatchBoardFixture(t, d, 1, "s1", "git_worktree", &next); err != nil {
				t.Fatal(err)
			}
			d.prepare = func(context.Context, any, any) error {
				return &serverapi.StatusError{Code: 422, Body: `{"detail":"model configuration rejected"}`}
			}
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			boardStatus(t, c, 1, "ended")
			snapshot, _ = d.business.store.Snapshot(ctx, "parent")
			if len(snapshot.Items) != 3 || !strings.Contains(snapshot.Items[2].Content, "model configuration rejected") {
				t.Fatalf("pre-admission failure lost its reason: %+v", snapshot.Items)
			}

		})
	}
}

func TestBoardDispatchSerializesOnlySharedWorkspaces(t *testing.T) {
	d, c := boardQueueFixture(t, false)
	ctx := context.Background()
	for _, query := range []string{
		"INSERT INTO sessions(id,user_id,status,updated_at) VALUES('s2','u','created',''),('s3','u','created','')",
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := dispatchBoardFixture(t, d, 1, "s1", "shared_workspace", nil); err != nil {
		t.Fatal(err)
	}
	failed, err := dispatchBoardFixture(t, d, 2, "s2", "shared_workspace", nil)
	if err != nil {
		t.Fatalf("new card lost on shared conflict: %v", err)
	}
	boardStatus(t, c, 2, "ended")
	var state, reason string
	if err := c.DB.QueryRow("SELECT state,error FROM agent_board_task_run WHERE id=?", failed).Scan(&state, &reason); err != nil ||
		state != "failed" || reason != errBoardShared.Error() {
		t.Fatalf("shared conflict outcome = %q, %q: %v", state, reason, err)
	}
	if snapshot, err := d.business.store.Snapshot(ctx, "s2"); err != nil || len(snapshot.Items) != 0 {
		t.Fatalf("shared conflict enqueued work: %+v, %v", snapshot.Items, err)
	}
	if _, err := dispatchBoardFixture(t, d, 2, "s2", "shared_workspace", &failed); !errors.Is(err, errBoardShared) {
		t.Fatalf("follow-up bypassed shared conflict: %v", err)
	}
	if _, err := dispatchBoardFixture(t, d, 3, "s3", "git_worktree", nil); err != nil {
		t.Fatal(err)
	}
	first, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || len(first.Items) != 1 {
		t.Fatalf("first task queue = %+v: %v", first.Items, err)
	}
	if handled, err := d.business.settleUnstartedBoard(ctx, first.Items[0], "cancelled"); err != nil || !handled {
		t.Fatalf("release shared workspace: handled=%v, %v", handled, err)
	}
	if next, err := dispatchBoardFixture(t, d, 2, "s2", "shared_workspace", &failed); err != nil || next <= failed {
		t.Fatalf("same card could not retry: generation=%d, %v", next, err)
	}
	if snapshot, err := d.business.store.Snapshot(ctx, "s2"); err != nil || len(snapshot.Items) != 1 {
		t.Fatalf("retry queue = %+v: %v", snapshot.Items, err)
	}
}

func TestBoardWorkspaceGuardFencesAcceptanceAndPreservesQueue(t *testing.T) {
	d, c := boardQueueFixture(t, false)
	ctx := context.Background()
	if _, err := d.business.store.FenceWorkspaceCleanup(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if _, err := dispatchBoardFixture(t, d, 1, "s1", "git_worktree", nil); !errors.Is(err, chatqueue.ErrSessionDeleting) {
		t.Fatalf("admitted during cleanup: %v", err)
	}
	if err := d.business.store.RestoreWorkspaceQueue(ctx, "s1", chatqueue.State{}); err != nil {
		t.Fatal(err)
	}
	if _, err := dispatchBoardFixture(t, d, 1, "s1", "git_worktree", nil); err != nil {
		t.Fatal(err)
	}
	runtime := &chatRuntime{business: d.business, queue: d.queue}
	writes := runner.HistoryWrites{Workspace: c.Workspace, Queue: d.queue}
	err := withIdleWorkspace(ctx, "s1", "u", runtime, writes, c, nil, false, false, func(*sessions.Writer) (bool, error) {
		t.Fatal("removed workspace with a durable pending request")
		return false, nil
	})
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		t.Fatalf("cleanup error: %v", err)
	}
	snapshot, _ := d.business.store.Snapshot(ctx, "s1")
	if snapshot.Paused || len(snapshot.Items) != 1 {
		t.Fatalf("cleanup lost original queue state: %+v", snapshot)
	}
}

func TestBoardWorkspaceGuardRefusesLeaseAndLiveCommand(t *testing.T) {
	d, c := boardQueueFixture(t, false)
	ctx := context.Background()
	writes := runner.HistoryWrites{Workspace: c.Workspace, Queue: d.queue}
	runtime := &chatRuntime{business: d.business, queue: d.queue}
	reader := &fakeSessionOwnerReader{sessions: map[string]*sessions.Session{"s1": {ID: "s1", UserID: sessionUserID("u")}}}
	resolver, err := newSessionVersionPathResolverWithOptions(reader, c.Workspace, sessionVersionResolverOptions{})
	if err != nil {
		t.Fatal(err)
	}
	bg := &sessionBackground{versions: resolver}
	called := false
	cleanup := func() error {
		return withIdleWorkspace(ctx, "s1", "u", runtime, writes, c, bg, true, false, func(*sessions.Writer) (bool, error) {
			called = true
			return false, nil
		})
	}
	if err := d.queue.Client.Set(ctx, "sess:{s1}:lease", "runner|u", 0).Err(); err != nil {
		t.Fatal(err)
	}
	if err := cleanup(); !errors.Is(err, sessions.ErrHistoryBusy) || called {
		t.Fatalf("cleanup used active lease: %v", err)
	}
	if err := d.queue.Client.Del(ctx, "sess:{s1}:lease").Err(); err != nil {
		t.Fatal(err)
	}
	task := backgroundNoticeFixture(t, c.Workspace, "s1", "")
	if err := cleanup(); !errors.Is(err, sessions.ErrHistoryBusy) || called {
		t.Fatalf("cleanup used live command: %v", err)
	}
	if err := os.WriteFile(filepath.Join(task.HostRoot, task.TaskID, "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cleanup(); err != nil || !called {
		t.Fatalf("idle cleanup did not run: %v", err)
	}
}
