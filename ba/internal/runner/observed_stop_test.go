package runner

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/redis/go-redis/v9"
)

func observedStopFixture(t *testing.T) (Redis, *RunHandle, string) {
	t.Helper()
	queue, closeRedis := redisFixture(t)
	t.Cleanup(closeRedis)
	workspace, _ := historyFixture(t)
	ctx := context.Background()
	if _, err := queue.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner", 1, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"u1"}`))
	if err != nil || handle == nil {
		t.Fatalf("handle=%v err=%v", handle, err)
	}
	t.Cleanup(func() { _ = handle.Close(ctx) })
	return queue, handle, workspace
}

func observeStop(t *testing.T, handle *RunHandle, kind string) PendingCommand {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	canceled := false
	pending := handle.WatchStop(ctx, "r1", func() bool { return kind == "CancelCompaction" }, func() { canceled = true })
	if pending == nil || !canceled {
		t.Fatal("queued stop was not observed and applied to cancellation")
	}
	return *pending
}

func TestObservedStopRecordsOnlyAppliedCommand(t *testing.T) {
	for _, kind := range []string{"StopRun", "CancelCompaction"} {
		t.Run(kind, func(t *testing.T) {
			queue, handle, workspace := observedStopFixture(t)
			ctx := context.Background()
			commands := []Command{
				{ID: "supplement", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"r1","message":"keep queued"}`)},
				{ID: "foreign", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"other"}`)},
				{ID: "observed", Kind: kind, Payload: json.RawMessage(`{"run_id":"r1"}`)},
				{ID: "unobserved", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)},
			}
			for _, command := range commands {
				if _, err := queue.SendCommand(ctx, "s1", command); err != nil {
					t.Fatal(err)
				}
			}
			pending := observeStop(t, handle, kind)
			if pending.Command.ID != "observed" {
				t.Fatalf("observed=%s", pending.Command.ID)
			}
			for range 2 {
				if err := handle.RecordObservedStop(ctx, pending); err != nil {
					t.Fatal(err)
				}
			}
			if err := handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"}); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil || len(history.Entries) != 3 {
				t.Fatalf("history=%v err=%v", history.Entries, err)
			}
			receipt := history.Entries[1]
			if receipt.Kind != "run_command" || string(receipt.Extra["command_id"]) != `"observed"` || string(receipt.Extra["run_id"]) != `"r1"` || history.Entries[2].Kind != "run_end" {
				t.Fatalf("unexpected terminal ordering: %+v", history.Entries)
			}
			left, err := queue.readCommands(ctx, "s1")
			if err != nil || len(left) != 3 || left[0].Command.ID != "supplement" || left[1].Command.ID != "foreign" || left[2].Command.ID != "unobserved" {
				t.Fatalf("unrelated commands changed: %+v err=%v", left, err)
			}
		})
	}
}

func TestObservedStopAlreadyDrainedDoesNotDuplicateReceipt(t *testing.T) {
	queue, handle, _ := observedStopFixture(t)
	ctx := context.Background()
	if _, err := queue.SendCommand(ctx, "s1", Command{ID: "observed", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	pending := observeStop(t, handle, "StopRun")
	if _, stopped, err := handle.DrainRunCommands(ctx, "r1", "", false); err != nil || !stopped {
		t.Fatalf("stopped=%v err=%v", stopped, err)
	}
	if err := handle.RecordObservedStop(ctx, pending); err != nil {
		t.Fatal(err)
	}
	entries, err := handle.Entries()
	if err != nil || len(entries) != 2 || queue.Client.XLen(ctx, commandKey("s1")).Val() != 0 {
		t.Fatalf("duplicate receipt: entries=%v err=%v", entries, err)
	}
}

type observedStopAckFailure struct{ redis.UniversalClient }

var errObservedStopAck = errors.New("synthetic stop acknowledgment failure")

func (c observedStopAckFailure) XDel(context.Context, string, ...string) *redis.IntCmd {
	return redis.NewIntResult(0, errObservedStopAck)
}

func TestObservedStopAckFailureKeepsReceiptAndCommand(t *testing.T) {
	queue, handle, _ := observedStopFixture(t)
	ctx := context.Background()
	if _, err := queue.SendCommand(ctx, "s1", Command{ID: "observed", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	pending := observeStop(t, handle, "StopRun")
	handle.lease.Redis.Client = observedStopAckFailure{queue.Client}
	if err := handle.RecordObservedStop(ctx, pending); !errors.Is(err, errObservedStopAck) {
		t.Fatalf("ack failure lost: %v", err)
	}
	entries, err := handle.Entries()
	if err != nil || len(entries) != 2 || entries[1].Kind != "run_command" || queue.Client.XLen(ctx, commandKey("s1")).Val() != 1 {
		t.Fatalf("ack before durable receipt: entries=%v err=%v", entries, err)
	}
	handle.lease.Redis.Client = queue.Client
	if err := handle.RecordObservedStop(ctx, pending); err != nil {
		t.Fatal(err)
	}
	entries, err = handle.Entries()
	if err != nil || len(entries) != 2 || queue.Client.XLen(ctx, commandKey("s1")).Val() != 0 {
		t.Fatalf("ack retry duplicated receipt: entries=%v err=%v", entries, err)
	}
}

func TestObservedStopHistoryFailureDoesNotAck(t *testing.T) {
	queue, handle, workspace := observedStopFixture(t)
	ctx := context.Background()
	if _, err := queue.SendCommand(ctx, "s1", Command{ID: "observed", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		t.Fatal(err)
	}
	pending := observeStop(t, handle, "StopRun")
	if err := handle.writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := handle.RecordObservedStop(ctx, pending); err == nil {
		t.Fatal("closed history was falsely acknowledged")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(history.Entries) != 1 || queue.Client.XLen(ctx, commandKey("s1")).Val() != 1 {
		t.Fatalf("history failure fabricated receipt/ack: %+v err=%v", history.Entries, err)
	}
}

func TestObservedStopRejectsUnrelatedCommands(t *testing.T) {
	for _, kind := range []string{"AppendInput", "AppendRecord", "Truncate", "other-run", "missing-entry", "invalid-payload"} {
		t.Run(kind, func(t *testing.T) {
			queue, handle, _ := observedStopFixture(t)
			pending := PendingCommand{ID: "entry", Command: Command{ID: "command", Kind: kind, Payload: json.RawMessage(`{"run_id":"r1"}`)}}
			switch kind {
			case "other-run":
				pending.Command.Kind, pending.Command.Payload = "StopRun", json.RawMessage(`{"run_id":"r2"}`)
			case "missing-entry":
				pending.Command.Kind, pending.ID = "StopRun", ""
			case "invalid-payload":
				pending.Command.Kind, pending.Command.Payload = "StopRun", json.RawMessage(`{`)
			}
			if err := handle.RecordObservedStop(context.Background(), pending); err == nil {
				t.Fatal("unrelated command accepted")
			}
			entries, err := handle.Entries()
			if err != nil || len(entries) != 1 || queue.Client.XLen(context.Background(), commandKey("s1")).Val() != 0 {
				t.Fatalf("unexpected mutation: entries=%v err=%v", entries, err)
			}
		})
	}
}
