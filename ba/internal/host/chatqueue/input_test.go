package chatqueue

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/db"
)

func TestLostACKRestartKeepsFirstCapturedContextAndCompleteInput(t *testing.T) {
	s := queueFixture(t)
	var seq int
	var name, path string
	if err := s.DB.QueryRow(`PRAGMA database_list`).Scan(&seq, &name, &path); err != nil {
		t.Fatal(err)
	}
	dsn, err := db.SQLiteDSN(path)
	if err != nil {
		t.Fatal(err)
	}
	checkCapturedInput(t, s, func(old Store) Store {
		if err := old.DB.Close(); err != nil {
			t.Fatal(err)
		}
		reopened, err := sql.Open("sqlite", dsn)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { reopened.Close() })
		return Store{DB: reopened}
	})
}

func checkCapturedInput(t *testing.T, s Store, reopen func(Store) Store) {
	ctx := context.Background()
	message := json.RawMessage(`[{"type":"text","text":"检查这张图"},{"type":"image_url","image_url":{"url":"data:image/png;base64,aGVsbG8="}},{"type":"file","name":"report.txt","data":"c2F2ZWQ="}]`)
	options := json.RawMessage(`{"refs":[{"provider":"skill","id":"report","label":"报告"}],"context_attachments":[{"id":"source","label":"原始资料","content":"first"}]}`)
	// The transaction commits, but the caller never observes its acknowledgement.
	if _, err := s.EnqueueInput(ctx, "s1", "durable-request", message, options, json.RawMessage(`{"page":"first"}`), ""); err != nil {
		t.Fatal(err)
	}
	s = reopen(s)
	// A new SDK process reads a changed page. Derived data cannot change the
	// original business intent or replace its first accepted snapshot.
	snapshot, err := s.EnqueueInput(ctx, "s1", "durable-request", message, options, json.RawMessage(`{"page":"later"}`), "")
	if err != nil || snapshot.Revision != 1 || len(snapshot.Items) != 1 {
		t.Fatalf("duplicate input: %+v %v", snapshot, err)
	}
	receipt, err := s.Prepared(ctx, "s1", "durable-request")
	if err != nil || string(receipt.AppContext) != `{"page":"first"}` || !sameJSON(receipt.Message, message) {
		t.Fatalf("snapshot changed: %+v %v", receipt, err)
	}
	for _, changed := range []json.RawMessage{
		json.RawMessage(`{"refs":[{"provider":"skill","id":"different","label":"报告"}],"context_attachments":[{"id":"source","label":"原始资料","content":"first"}]}`),
		json.RawMessage(`{"refs":[{"provider":"skill","id":"report","label":"报告"}],"context_attachments":[{"id":"source","label":"原始资料","content":"changed"}]}`),
	} {
		_, err := s.EnqueueInput(ctx, "s1", "durable-request", message, changed, json.RawMessage(`{"page":"later"}`), "")
		var conflict *Conflict
		if !errors.As(err, &conflict) {
			t.Fatalf("changed explicit intent was accepted: %v", err)
		}
	}
	for _, resolution := range []string{"keep_replay", "continue_replay"} {
		sid := "replay-" + resolution
		original := json.RawMessage(`{"queue_when_running":false}`)
		if _, err := s.EnqueueInput(ctx, sid, "replay-request", message, original, nil, resolution); err != nil {
			t.Fatal(err)
		}
		s = reopen(s)
		// The caller restores only its own content/options/ID after a lost ACK.
		// Playback mode may already have changed; no SDK resolution is saved.
		if _, err := s.EnqueueInput(ctx, sid, "replay-request", message, original, nil, ""); err != nil {
			t.Fatal(err)
		}
		first, err := s.Prepared(ctx, sid, "replay-request")
		if err != nil || first.ReplayResolution != resolution {
			t.Fatalf("resolution replaced: %+v %v", first, err)
		}
		other := "continue_replay"
		if resolution == other {
			other = "keep_replay"
		}
		if _, err := s.EnqueueInput(ctx, sid, "replay-request", message, original, nil, other); err != nil {
			t.Fatal(err)
		}
		first, err = s.Prepared(ctx, sid, "replay-request")
		if err != nil || first.ReplayResolution != resolution {
			t.Fatalf("retry overwrote first resolution: %+v %v", first, err)
		}
		explicit := json.RawMessage(`{"replay_decision":"keep_replay"}`)
		if _, err := s.EnqueueInput(ctx, sid, "explicit", message, explicit, nil, ""); err != nil {
			t.Fatal(err)
		}
		_, err = s.EnqueueInput(ctx, sid, "explicit", message, json.RawMessage(`{"replay_decision":"continue_replay"}`), nil, "")
		var conflict *Conflict
		if !errors.As(err, &conflict) {
			t.Fatalf("explicit decision change accepted: %v", err)
		}
	}
	item, err := s.Claim(ctx, "s1")
	if err != nil || item == nil {
		t.Fatalf("missing input: %+v %v", item, err)
	}
	actual, err := receipt.CurrentMessage(item.Content)
	if err != nil || !sameJSON(actual, message) {
		t.Fatalf("multimodal input lost: %s %v", actual, err)
	}
	if next, err := s.Claim(ctx, "s1"); err != nil || next != nil {
		t.Fatalf("input claimed twice: %+v %v", next, err)
	}
}

func TestQueueEditPreservesMediaAndAcceptedIntent(t *testing.T) { checkQueueEdit(t, queueFixture(t)) }
func checkQueueEdit(t *testing.T, s Store) {
	ctx := context.Background()
	message := json.RawMessage(`[{"type":"text","text":"old"},{"type":"image_url","image_url":{"url":"https://example.test/image.png"}}]`)
	v, err := s.EnqueueInput(ctx, "s1", "r1", message, nil, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	v, err = s.Update(ctx, "s1", v.Items[0].ID, "new", v.Items[0].Version)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.EnqueueInput(ctx, "s1", "r1", message, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	retry, err := s.Snapshot(ctx, "s1")
	if err != nil || retry.Items[len(retry.Items)-1].Content != "new" {
		t.Fatalf("retry undid edit: %+v %v", retry, err)
	}

	original, err := s.Prepared(ctx, "s1", "r1")
	if err != nil || !sameJSON(original.Message, message) {
		t.Fatalf("accepted intent was edited: %+v %v", original, err)
	}
	current, err := original.CurrentMessage(v.Items[0].Content)
	expected := json.RawMessage(`[{"type":"text","text":"new"},{"type":"image_url","image_url":{"url":"https://example.test/image.png"}}]`)
	if err != nil || !sameJSON(current, expected) {
		t.Fatalf("media lost in edit: %s %v", current, err)
	}
}

func TestPostgresCompleteInputSnapshotsAndConcurrentRetries(t *testing.T) {
	raw := os.Getenv("BLADE_TEST_POSTGRES_URL")
	if raw == "" {
		t.Skip("set BLADE_TEST_POSTGRES_URL for PostgreSQL integration")
	}
	admin, err := sql.Open("pgx", raw)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := fmt.Sprintf("delivery_4458_%d", time.Now().UnixNano())
	if _, err = admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`)
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	query.Set("search_path", schema)
	parsed.RawQuery = query.Encode()
	connect := func() Store {
		database, err := sql.Open("pgx", parsed.String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { database.Close() })
		return Store{DB: database, Postgres: true}
	}
	s := connect()
	for _, statement := range []string{
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
	} {
		if _, err = s.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	checkCapturedInput(t, s, func(old Store) Store {
		if err := old.DB.Close(); err != nil {
			t.Fatal(err)
		}
		s = connect()
		return s
	})
	checkQueueEdit(t, s)
	checkBatchClaim(t, s)
	var group sync.WaitGroup
	failures := make(chan error, 16)
	for n := range 16 {
		group.Add(1)
		go func() {
			defer group.Done()
			_, err := s.EnqueueInput(context.Background(), "parallel", "same-request", json.RawMessage(`"same input"`), json.RawMessage(`{"refs":[{"provider":"skill","id":"report","label":"report"}]}`), json.RawMessage(fmt.Sprintf(`{"page":%d}`, n)), "")
			failures <- err
		}()
	}
	group.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := s.Snapshot(context.Background(), "parallel")
	if err != nil || snapshot.Revision != 1 || len(snapshot.Items) != 1 {
		t.Fatalf("concurrent retries duplicated input: %+v %v", snapshot, err)
	}
}

func TestBatchClaimSerializesCancellationAndConcurrentDispatch(t *testing.T) {
	checkBatchClaim(t, queueFixture(t))
}
func checkBatchClaim(t *testing.T, s Store) {
	ctx := context.Background()
	ids := []string{}
	for _, request := range []string{"leader", "follower", "cancel-before-claim"} {
		snapshot, err := s.EnqueueInput(ctx, "batch-transaction", request, json.RawMessage(`"input"`), json.RawMessage(`{"batch_key":"same"}`), nil, "")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, snapshot.Items[len(snapshot.Items)-1].ID)
	}
	if _, err := s.Cancel(ctx, "batch-transaction", ids[2], nil); err != nil {
		t.Fatal(err)
	}
	results := make(chan *Item, 2)
	failures := make(chan error, 2)
	for range 2 {
		go func() {
			item, err := s.ClaimBatch(ctx, "batch-transaction", ids[0], ids[1:])
			results <- item
			failures <- err
		}()
	}
	count := 0
	var leader *Item
	for range 2 {
		item := <-results
		if err := <-failures; err != nil {
			t.Fatal(err)
		}
		if item != nil {
			count++
			leader = item
		}
	}
	if count != 1 {
		t.Fatalf("concurrent leaders=%d", count)
	}
	follower, err := s.Item(ctx, "batch-transaction", ids[1])
	if err != nil {
		t.Fatal(err)
	}
	if follower.Status != Delivering || follower.RunID == nil || *follower.RunID != *leader.ExecutionID {
		t.Fatalf("partial binding: %+v %+v", leader, follower)
	}
	cancelled, err := s.Item(ctx, "batch-transaction", ids[2])
	if err != nil || cancelled.Status != Cancelled {
		t.Fatalf("cancelled input rebound: %+v %v", cancelled, err)
	}
	if _, err := s.Cancel(ctx, "batch-transaction", ids[1], nil); err == nil {
		t.Fatal("claimed follower was reported cancelled")
	}
	for _, request := range []string{"leader", "follower"} {
		receipt, err := s.Prepared(ctx, "batch-transaction", request)
		if err != nil || receipt.ExecutionID == nil || *receipt.ExecutionID != *leader.ExecutionID {
			t.Fatalf("receipt lost binding: %+v %v", receipt, err)
		}
	}
}
