package runner

import (
	"context"

	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/redis/go-redis/v9"
)

func TestPreparedDigestChangesAfterDrainOrReclaim(t *testing.T) {
	for _, mutation := range []string{"append", "truncate", "reclaim"} {
		t.Run(mutation, func(t *testing.T) {
			ctx := t.Context()
			queue, closeQueue := redisFixture(t)
			defer closeQueue()
			workspace, root := historyFixture(t)
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			entries := []sessions.Entry{{Kind: "message", ID: "u"}}
			if mutation == "reclaim" {
				entries = append(entries, sessions.Entry{Kind: "compaction", Extra: map[string]json.RawMessage{
					"run_id": quoted("r"), "data": json.RawMessage(`{"compaction_id":"c","status":"streaming"}`),
				}})
			}
			if _, err = writer.AppendBatch(ctx, entries); err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(root, "session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			stale := fmt.Sprintf("%x", sha256.Sum256(raw))
			if mutation != "reclaim" {
				kind := "AppendRecord"
				write := HistoryWrite{Record: sessions.Entry{Kind: "context", ID: "other", ParentID: "u"}}
				if mutation == "truncate" {
					kind = "Truncate"
					write = HistoryWrite{TargetID: "u"}
				}
				payload, err := json.Marshal(write)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := queue.SendCommand(ctx, "s1", Command{ID: "move", Kind: kind, Payload: payload}); err != nil {
					t.Fatal(err)
				}
			}
			claim := PendingRun{Request: RunRequest{SessionID: "s1", UserID: "u", RunID: "r", Kind: "start"}, Reclaimed: mutation == "reclaim"}
			handle, err := queue.StartClaim(ctx, workspace, "runner", 1, claim, json.RawMessage(`{"session_id":"s1","user_id":"u"}`),
				func(_ context.Context, _ []sessions.Entry, locked *sessions.Writer) error {
					return locked.ValidatePreparedHistory(workspace, stale)
				})
			if handle != nil || !errors.Is(err, sessions.ErrHistoryChanged) {
				t.Fatalf("stale preparation admitted: handle=%v err=%v", handle, err)
			}
		})
	}
}

func TestPreparationProbePreservesLeaseAndSettlementSemantics(t *testing.T) {
	ctx := t.Context()
	queue, closeQueue := redisFixture(t)
	defer closeQueue()
	workspace, _ := historyFixture(t)
	key := userLeaseKey("u")
	now := time.Now()
	if err := queue.Client.ZAdd(ctx, key,
		redis.Z{Member: "busy", Score: float64(now.Add(time.Minute).UnixMilli())},
		redis.Z{Member: "expired", Score: float64(now.Add(-time.Minute).UnixMilli())}).Err(); err != nil {
		t.Fatal(err)
	}
	check := func(id, kind string, reclaimed bool, expected *uint64, limit int, wantBusy bool) {
		t.Helper()
		claim := PendingRun{Request: RunRequest{SessionID: "s1", UserID: "u", RunID: id, Kind: kind, ExpectedAdmissionLogSeq: expected,
			Input: &ChatInput{Message: json.RawMessage(`"input"`)}}, Reclaimed: reclaimed}
		timeout, settled, err := queue.BeginPreparationWithLimit(ctx, workspace, claim, limit)
		if settled || wantBusy && !errors.Is(err, ErrUserLimit) || !wantBusy && (err != nil || timeout <= 0) {
			t.Fatalf("claim=%+v timeout=%s settled=%v err=%v", claim, timeout, settled, err)
		}
		if wantBusy && queue.Client.Exists(ctx, preparationBudgetKey(id)).Val() != 0 {
			t.Fatal("capacity wait reserved preparation budget")
		}
	}
	check("full", "start", false, nil, 1, true)
	check("expired", "start", false, nil, 2, false)
	check("resume", "resume", false, nil, 1, false)
	check("recover", "recover", false, nil, 1, false)
	check("reclaimed", "start", true, nil, 1, false)
	stale := uint64(5)
	check("stale", "start", false, &stale, 1, false)
	if err := queue.Client.ZAdd(ctx, key, redis.Z{Member: "s1", Score: float64(now.Add(time.Minute).UnixMilli())}).Err(); err != nil {
		t.Fatal(err)
	}
	check("same", "start", false, nil, 1, false)
}
