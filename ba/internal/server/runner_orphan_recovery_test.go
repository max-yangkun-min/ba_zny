package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/redis/go-redis/v9"
)

func recoverableOrphanFixture(t *testing.T, action string) (consumer.Consumer, runner.HistoryWrites) {
	t.Helper()
	c, writes := finalizationFixture(t)
	w, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })
	start, _ := sessions.RunStartEntry("recoverable", json.RawMessage(`{"session_id":"s1","user_id":"alice","branch_tip":""}`))
	start.Extra["recovery_request"], _ = json.Marshal(runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "recoverable", Kind: "start"})
	if _, err = w.Append(context.Background(), start); err != nil {
		t.Fatal(err)
	}
	var control sessions.Entry
	switch action {
	case "stop":
		control = sessions.Entry{Kind: "run_command", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"recoverable"`)}}
	case "wait":
		control = sessions.Entry{Kind: "message", ID: "question", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"","_pause_tool_data":{"tool_call_id":"q1","name":"AskUserQuestion"}}`)}
	}
	if control.Kind != "" {
		if _, err = w.Append(context.Background(), control); err != nil {
			t.Fatal(err)
		}
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	if err = writes.Queue.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	return c, writes
}

func TestRunnerOrphanRecoveryFirstScanAndRedelivery(t *testing.T) {
	for _, action := range []string{"continue", "stop", "wait"} {
		t.Run(action, func(t *testing.T) {
			c, writes := recoverableOrphanFixture(t, action)
			ctx := context.Background()
			maintenance := &RunnerMaintenance{Consumer: c, Writes: writes}
			now := time.Now()
			check := func(offset time.Duration, want, queued int) {
				t.Helper()
				count, err := maintenance.DetectOrphans(ctx, now.Add(offset))
				if err != nil || count != want || len(pendingQueueRuns(t, writes.Queue)) != queued {
					t.Fatalf("at %s: sends=%d want=%d queued=%d err=%v", offset, count, want, len(pendingQueueRuns(t, writes.Queue)), err)
				}
			}
			check(0, 1, 1)
			history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
			if err != nil || string(runner.RecoveryIntent(history)) != action {
				t.Fatalf("maintenance changed control intent: %s %v", runner.RecoveryIntent(history), err)
			}
			check(time.Second, 0, 1)
			claims, err := writes.Queue.ClaimNew(ctx, "lost-delivery", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			if err = writes.Queue.AckRun(ctx, claims[0].ID); err != nil {
				t.Fatal(err)
			}
			// Losing a successful delivery cannot leave the prefix suppressed forever.
			check(2*time.Minute, 1, 1)
			w, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			_, err = w.Append(ctx, sessions.Entry{Kind: "run_command", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"recoverable"`)}})
			closeErr := w.Close()
			if err != nil || closeErr != nil {
				t.Fatal(err, closeErr)
			}
			// Changed history invalidates the previously queued claim: do not wait for its cooldown.
			check(121*time.Second, 1, 2)
			maintenance = &RunnerMaintenance{Consumer: c, Writes: writes}
			check(122*time.Second, 1, 3)
			history, err = sessions.ReadRootHistoryAt(c.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range history.Entries {
				if entry.Kind == "run_end" {
					t.Fatal("maintenance ended a recoverable run")
				}
			}
			queued := pendingQueueRuns(t, writes.Queue)
			if queued[1].HandoffLogSeq <= queued[0].HandoffLogSeq || queued[2].HandoffLogSeq != queued[1].HandoffLogSeq {
				t.Fatalf("incorrect recovery prefixes: %+v", queued)
			}
			finishOrphanStopOnce(t, c, writes)
		})
	}
}

type orphanRecoverySendFailure struct {
	answerDeliveryFailure
	lostReply bool
}

func (h *orphanRecoverySendFailure) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if h.fail && h.lostReply && (cmd.Name() == "evalsha" || cmd.Name() == "eval") {
			if err := next(ctx, cmd); err != nil {
				return err
			}
			return errors.New("recovery send reply lost")
		}
		return h.answerDeliveryFailure.ProcessHook(next)(ctx, cmd)
	}
}

func TestRunnerOrphanRecoveryFailedSendRetriesNextScan(t *testing.T) {
	for _, lostReply := range []bool{false, true} {
		name := "not-sent"
		if lostReply {
			name = "reply-lost"
		}
		t.Run(name, func(t *testing.T) {
			c, writes := recoverableOrphanFixture(t, "stop")
			hook := &orphanRecoverySendFailure{answerDeliveryFailure: answerDeliveryFailure{fail: true}, lostReply: lostReply}
			writes.Queue.Client.(*redis.Client).AddHook(hook)
			maintenance := RunnerMaintenance{Consumer: c, Writes: writes}
			now := time.Now()
			if n, err := maintenance.DetectOrphans(context.Background(), now); err == nil || n != 0 {
				t.Fatalf("send failure was swallowed: n=%d err=%v", n, err)
			}
			hook.fail = false
			if n, err := maintenance.DetectOrphans(context.Background(), now.Add(time.Second)); err != nil || n != 1 {
				t.Fatalf("failed send started a cooldown: n=%d err=%v", n, err)
			}
			finishOrphanStopOnce(t, c, writes)
		})
	}
}

// All claims pass through the production Engine. Nil execution dependencies
// also assert that the control-only recovery does not call the model or sandbox.
func finishOrphanStopOnce(t *testing.T, c consumer.Consumer, writes runner.HistoryWrites, claims ...runner.PendingRun) {
	t.Helper()
	ctx := context.Background()
	var err error
	if len(claims) == 0 {
		claims, err = writes.Queue.ClaimNew(ctx, "recovery", 10)
	}
	if err != nil || len(claims) == 0 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	engine := loop.Engine{Redis: writes.Queue, Workspace: c.Workspace, RunnerID: "recovery", UserLimit: 2}
	for _, claim := range claims {
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range history.Entries {
		counts[entry.Kind]++
	}
	end := sessions.ActiveBusinessRun(history)
	if counts["run_start"] != 1 || counts["run_end"] != 1 || end == nil || sessions.BusinessRunStatus(*end) != "interrupted" {
		t.Fatalf("duplicate or lost terminal: counts=%v end=%+v", counts, end)
	}
	var status string
	if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "interrupted" {
		t.Fatalf("terminal projection: status=%s err=%v", status, err)
	}
	if queued := pendingQueueRuns(t, writes.Queue); len(queued) != 0 {
		t.Fatalf("duplicate claims were not acknowledged: %+v", queued)
	}
	w, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatalf("recovery kept the history lock: %v", err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestRunnerOrphanRecoveryStillChecksLeaseAndQuota(t *testing.T) {
	for _, gate := range []string{"lease", "quota"} {
		t.Run(gate, func(t *testing.T) {
			c, writes := recoverableOrphanFixture(t, "stop")
			ctx := context.Background()
			blockedSession, want := "s1", runner.ErrLeaseHeld
			if gate == "quota" {
				blockedSession, want = "another-session", runner.ErrUserLimit
			}
			if err := writes.Queue.Heartbeat(ctx, "live-runner"); err != nil {
				t.Fatal(err)
			}
			blocker := runner.Lease{Redis: writes.Queue, SessionID: blockedSession, UserID: "alice", RunnerID: "live-runner"}
			if err := blocker.Acquire(ctx, 1); err != nil {
				t.Fatal(err)
			}
			maintenance := RunnerMaintenance{Consumer: c, Writes: writes}
			if n, err := maintenance.DetectOrphans(ctx, time.Now()); err != nil || n != 1 {
				t.Fatalf("scan: n=%d err=%v", n, err)
			}
			claims, err := writes.Queue.ClaimNew(ctx, "recovery", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			engine := loop.Engine{Redis: writes.Queue, Workspace: c.Workspace, RunnerID: "recovery", UserLimit: 1}
			if err := engine.Run(ctx, claims[0]); !errors.Is(err, want) {
				t.Fatalf("recovery bypassed %s: %v", gate, err)
			}
			history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
			if err != nil || sessions.ActiveBusinessRun(history).Kind != "run_start" {
				t.Fatalf("blocked claim ended the business run: %v", err)
			}
			if err := blocker.Release(ctx); err != nil {
				t.Fatal(err)
			}
			finishOrphanStopOnce(t, c, writes, claims...)
		})
	}
}

func TestRunnerOrphanRecoveryInternalTick(t *testing.T) {
	c, writes := recoverableOrphanFixture(t, "continue")
	mux := http.NewServeMux()
	RegisterRunnerMaintenanceHandlers(mux, c, writes, &consumer.Finalizer{Consumer: c})
	for _, path := range []string{"activate", "tick", "tick"} {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/maintenance/"+path, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, response.Code, response.Body.String())
		}
	}
	if queued := pendingQueueRuns(t, writes.Queue); len(queued) != 1 || queued[0].Kind != "recover" {
		t.Fatalf("tick did not queue one recovery: %+v", queued)
	}
}

func TestRunnerMaintenanceRetainedControlsDoNotBlockOtherSessions(t *testing.T) {
	c, writes := recoverableOrphanFixture(t, "stop")
	ctx := context.Background()
	legacy := filepath.Join(c.Workspace, "a-deleted", ".blade")
	if err := os.MkdirAll(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	// Match preview-app: no DB row or workspace, but a retained StopRun stream.
	if _, err := writes.Queue.SendCommand(ctx, "a-deleted", runner.Command{ID: "stop", Kind: "StopRun"}); err != nil {
		t.Fatal(err)
	}
	// The history command is on the next XREAD page, behind retained controls.
	for i := 0; i < 105; i++ {
		if _, err := writes.Queue.SendCommand(ctx, "s1", runner.Command{ID: "stop", Kind: "StopRun"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := writes.Queue.SendCommand(ctx, "s1", runner.Command{ID: "followup", Kind: "AppendRecord", Payload: json.RawMessage(`{"record":{"kind":"console_selection","id":"followup"}}`)}); err != nil {
		t.Fatal(err)
	}
	m := RunnerMaintenance{Consumer: c, Writes: writes}
	if err := m.DrainIdle(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil || len(history.Entries) == 0 || history.Entries[len(history.Entries)-1].ID != "followup" {
		t.Fatalf("unrelated history write did not drain: %+v %v", history, err)
	}
	if n, err := m.DetectOrphans(ctx, time.Now()); err != nil || n != 1 {
		t.Fatalf("unrelated recovery: n=%d err=%v", n, err)
	}
	finishOrphanStopOnce(t, c, writes)
	if count, err := writes.Queue.Client.XLen(ctx, "sess:{a-deleted}:cmd").Result(); err != nil || count != 1 {
		t.Fatalf("retained control was removed: count=%d err=%v", count, err)
	}
	if entries, err := os.ReadDir(legacy); err != nil || len(entries) != 0 {
		t.Fatalf("retired history was touched: %v %v", entries, err)
	}
	// Real history writes to an unavailable history must still fail visibly.
	if _, err := writes.Queue.SendCommand(ctx, "a-deleted", runner.Command{ID: "write", Kind: "AppendRecord"}); err != nil {
		t.Fatal(err)
	}
	if err := m.DrainIdle(ctx); !errors.Is(err, sessions.ErrLegacySessionLayout) || !strings.Contains(err.Error(), "drain idle session a-deleted") {
		t.Fatalf("lost history failure or session identity: %v", err)
	}
}
