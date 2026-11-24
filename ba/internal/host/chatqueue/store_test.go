package chatqueue

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/db"
)

func queueFixture(t *testing.T) Store {
	t.Helper()
	dsn, e := db.SQLiteDSN(filepath.Join(t.TempDir(), "queue.db"))
	if e != nil {
		t.Fatal(e)
	}
	database, e := sql.Open("sqlite", dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { database.Close() })
	for _, query := range []string{
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
	} {
		if _, e = database.Exec(query); e != nil {
			t.Fatal(e)
		}
	}
	return Store{DB: database}
}
func ptr[T any](v T) *T { return &v }

func TestConcurrentPreparedRetryKeepsOneImmutableReceipt(t *testing.T) {
	s := queueFixture(t)
	ctx := context.Background()
	request := "input-1"
	var wg sync.WaitGroup
	failures := make(chan error, 12)
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, e := s.Enqueue(ctx, "s1", "你好", &request, json.RawMessage(`{"model":"m","nested":{"n":9007199254740993,"rate":1e-7}}`))
			failures <- e
		}()
	}
	wg.Wait()
	close(failures)
	for e := range failures {
		if e != nil {
			t.Fatal(e)
		}
	}
	v, e := s.Snapshot(ctx, "s1")
	if e != nil || v.Revision != 1 || len(v.Items) != 1 {
		t.Fatalf("%+v %v", v, e)
	}
	r, e := s.Prepared(ctx, "s1", request)
	if e != nil || r.Status != "accepted" || r.ItemID != v.Items[0].ID {
		t.Fatalf("%+v %v", r, e)
	}
	if _, e = s.DB.Exec(`UPDATE prepared_chat_requests SET payload=?`, `{"message":"\u4f60\u597d","options":{"nested":{"n":9007199254740993,"rate":1e-07},"model":"m"}}`); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Enqueue(ctx, "s1", "你好", &request, json.RawMessage(`{"model":"m","nested":{"n":9007199254740993,"rate":1e-7}}`)); e != nil {
		t.Fatal(e)
	}
	_, e = s.Enqueue(ctx, "s1", "你好", &request, json.RawMessage(`{"model":"m","nested":{"n":9007199254740992,"rate":1e-7}}`))
	var conflict *Conflict
	if !errors.As(e, &conflict) {
		t.Fatalf("changed input was accepted: %v", e)
	}
}
func TestLateReceiptWinsOverFailedSendCompensation(t *testing.T) {
	for _, rejected := range []bool{false, true} {
		t.Run(map[bool]string{false: "uncertain", true: "rejected"}[rejected], func(t *testing.T) {
			s := queueFixture(t)
			ctx := context.Background()
			v, e := s.Enqueue(ctx, "s1", "work", nil, nil)
			if e != nil {
				t.Fatal(e)
			}
			i, e := s.Claim(ctx, "s1")
			if e != nil || i == nil {
				t.Fatalf("%+v %v", i, e)
			}
			if _, e = s.DB.Exec(`UPDATE queued_chat_messages SET status='consumed',version=version+1 WHERE id=?`, i.ID); e != nil {
				t.Fatal(e)
			}
			after, changed, e := s.RecoverAttempt(ctx, *i, "lost reply", rejected)
			if e != nil || changed || len(after.Items) != 0 || after.Revision != v.Revision+1 {
				t.Fatalf("%+v changed=%v err=%v", after, changed, e)
			}
			if got, e := s.Item(ctx, "s1", i.ID); e != nil || got.Status != Consumed {
				t.Fatalf("%+v %v", got, e)
			}
		})
	}
}
func TestUncertainAttemptRetriesSameIdentityOnlyOnce(t *testing.T) {
	s := queueFixture(t)
	ctx := context.Background()
	if _, e := s.Enqueue(ctx, "s1", "work", nil, nil); e != nil {
		t.Fatal(e)
	}
	i, e := s.Claim(ctx, "s1")
	if e != nil || i == nil {
		t.Fatal(e)
	}
	_, changed, e := s.RecoverAttempt(ctx, *i, "lost reply", false)
	if e != nil || !changed {
		t.Fatal(e)
	}
	old, e := s.Item(ctx, "s1", i.ID)
	if e != nil {
		t.Fatal(e)
	}
	retried, e := s.RetryAttempt(ctx, old)
	if e != nil || retried == nil || *retried.ExecutionID != *i.ExecutionID {
		t.Fatalf("%+v %v", retried, e)
	}
	if again, e := s.RetryAttempt(ctx, old); e != nil || again != nil {
		t.Fatalf("old retry won: %+v %v", again, e)
	}
	_, changed, e = s.RecoverAttempt(ctx, *i, "late failure", true)
	if e != nil || changed {
		t.Fatalf("old compensation won: %v %v", changed, e)
	}
}
func TestVersionedEditKeepsOriginalRequestIdentity(t *testing.T) {
	s := queueFixture(t)
	ctx := context.Background()
	v, e := s.Enqueue(ctx, "s1", "work", ptr("r1"), json.RawMessage(`{}`))
	if e != nil {
		t.Fatal(e)
	}
	i := v.Items[0]
	v, e = s.Update(ctx, "s1", i.ID, "changed", i.Version)
	if e != nil {
		t.Fatal(e)
	}
	i = v.Items[0]
	// Retrying the originally accepted input returns its receipt, never undoing
	// a separate versioned queue edit.
	if _, e = s.Enqueue(ctx, "s1", "work", ptr("r1"), json.RawMessage(`{}`)); e != nil {
		t.Fatal(e)
	}
	raw, e := s.Prepared(ctx, "s1", "r1")
	if e != nil || string(raw.Message) != `"work"` {
		t.Fatalf("original input changed: %+v %v", raw, e)
	}
	actual, e := raw.CurrentMessage(i.Content)
	if e != nil || string(actual) != `"changed"` {
		t.Fatalf("queue edit was lost: %s %v", actual, e)
	}

	if _, e = s.Deliver(ctx, "s1", i.ID, i.Version, ptr("run1")); e != nil {
		t.Fatal(e)
	}
	r, e := s.Prepared(ctx, "s1", "r1")
	if e != nil || r.Status != "accepted" || r.QueueStatus != Delivering || r.ExecutionID == nil || *r.ExecutionID != "run1" {
		t.Fatalf("delivery lost receipt: %+v %v", r, e)
	}
}
func TestQueueMutationChecksVersionsAndPreservesOtherSessions(t *testing.T) {
	s := queueFixture(t)
	ctx := context.Background()
	a, e := s.Enqueue(ctx, "s1", "a", nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	b, e := s.Enqueue(ctx, "s1", "b", nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Enqueue(ctx, "s2", "private", nil, nil); e != nil {
		t.Fatal(e)
	}
	_, e = s.Reorder(ctx, "s1", a.Revision, []string{b.Items[1].ID, b.Items[0].ID})
	var conflict *Conflict
	if !errors.As(e, &conflict) {
		t.Fatalf("stale reorder accepted: %v", e)
	}
	ordered, e := s.Reorder(ctx, "s1", b.Revision, []string{b.Items[1].ID, b.Items[0].ID})
	if e != nil || ordered.Items[0].Content != "b" {
		t.Fatalf("%+v %v", ordered, e)
	}
	if _, e = s.Pause(ctx, "s1", true, ptr("user_stop"), true); e != nil {
		t.Fatal(e)
	}
	if i, e := s.Claim(ctx, "s1"); e != nil || i != nil {
		t.Fatalf("paused queue claimed: %+v %v", i, e)
	}
	if _, e = s.Pause(ctx, "s1", false, nil, false); e != nil {
		t.Fatal(e)
	}
	i, e := s.Claim(ctx, "s1")
	if e != nil || i == nil || i.Content != "b" {
		t.Fatalf("%+v %v", i, e)
	}
	if _, e = s.Cancel(ctx, "s2", i.ID, nil); !errors.As(e, &conflict) {
		t.Fatalf("cross-session cancel: %v", e)
	}
	// A paused claim still needs reconciliation. A paused pending-only queue does not.
	for _, sid := range []string{"s1", "s2"} {
		if _, e = s.Pause(ctx, sid, true, ptr("user_stop"), true); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = s.Enqueue(ctx, "s3", "ready", nil, nil); e != nil {
		t.Fatal(e)
	}
	sessions, e := s.RecoverableSessions(ctx)
	if e != nil || len(sessions) != 2 || sessions[0] != "s1" || sessions[1] != "s3" {
		t.Fatalf("%v %v", sessions, e)
	}
}

func TestConcurrentDispatchersCannotClaimDifferentInputsForOneSession(t *testing.T) {
	store := queueFixture(t)
	ctx := context.Background()
	for _, message := range []string{"first", "second"} {
		if _, err := store.Enqueue(ctx, "s1", message, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	results := make(chan *Item, 10)
	failures := make(chan error, 10)
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			independent := Store{DB: store.DB}
			item, err := independent.Claim(ctx, "s1")
			results <- item
			failures <- err
		}()
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	var winner *Item
	count := 0
	for item := range results {
		if item != nil {
			count++
			winner = item
		}
	}
	if count != 1 || winner.Content != "first" {
		t.Fatalf("%d claims: %+v", count, winner)
	}
	if err := store.FinishClaim(ctx, "s1", winner.ID); err != nil {
		t.Fatal(err)
	}
	next, err := store.Claim(ctx, "s1")
	if err != nil || next == nil || next.Content != "second" {
		t.Fatalf("next=%+v err=%v", next, err)
	}
}

func TestPreparedAttestationSharesImmutableQueueTransaction(t *testing.T) {
	s := queueFixture(t)
	if _, e := s.DB.Exec("CREATE TABLE attestations(item TEXT PRIMARY KEY)"); e != nil {
		t.Fatal(e)
	}
	count := 0
	s.OnPrepared = func(ctx context.Context, w PreparedWriter, session, request, item string) error {
		count++
		_, e := w.ExecContext(ctx, "INSERT INTO attestations VALUES(?) ON CONFLICT DO NOTHING", item)
		return e
	}
	ctx := context.Background()
	request := "r"
	for range 2 {
		if _, e := s.Enqueue(ctx, "s", "original", &request, json.RawMessage(`{}`)); e != nil {
			t.Fatal(e)
		}
	}
	if count != 2 {
		t.Fatal("retry missing attestation", count)
	}
	if _, e := s.Enqueue(ctx, "s", "forged changed content", &request, json.RawMessage(`{}`)); e == nil {
		t.Fatal("changed payload accepted")
	}
	if count != 2 {
		t.Fatal("attested conflicting input")
	}
	s.OnPrepared = func(context.Context, PreparedWriter, string, string, string) error {
		return errors.New("attestation failed")
	}
	other := "other"
	if _, e := s.Enqueue(ctx, "s", "unbound", &other, json.RawMessage(`{}`)); e == nil {
		t.Fatal("binding failure accepted")
	}
	var n int
	if e := s.DB.QueryRow("SELECT count(*) FROM queued_chat_messages").Scan(&n); e != nil || n != 1 {
		t.Fatal("failed binding leaked queue item", n, e)
	}
}

func TestIdleAfterRunKeepsUnconsumedInputsBusy(t *testing.T) {
	s := queueFixture(t)
	ctx := context.Background()
	check := func(request string, want bool) {
		t.Helper()
		got, err := s.IdleAfterRun(ctx, "s1", "run1", request)
		if err != nil || got != want {
			t.Fatalf("idle=%v want=%v err=%v", got, want, err)
		}
	}
	check("", true)
	request := "request1"
	if _, err := s.Enqueue(ctx, "s1", "first", &request, nil); err != nil {
		t.Fatal(err)
	}
	check(request, false)
	if _, err := s.DB.Exec(`UPDATE queued_chat_messages SET status='claimed',execution_id='run1'`); err != nil {
		t.Fatal(err)
	}
	check("", false) // run identity alone is not consumption evidence.
	check("other-request", false)
	check(request, true)
	for _, status := range []string{"pending", "delivering"} {
		if _, err := s.DB.Exec(`UPDATE queued_chat_messages SET status=?`, status); err != nil {
			t.Fatal(err)
		}
		check(request, false)
	}
	if _, err := s.DB.Exec(`UPDATE queued_chat_messages SET status='claimed',execution_id='another-run'`); err != nil {
		t.Fatal(err)
	}
	check(request, false)
	if _, err := s.DB.Exec(`UPDATE queued_chat_messages SET status='consumed'`); err != nil {
		t.Fatal(err)
	}
	check(request, true)
}
