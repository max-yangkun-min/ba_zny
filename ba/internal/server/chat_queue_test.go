package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestGoQueueEventsUseOwnerAuthorizationAndCommittedSnapshots(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	createChatQueueTables(t, c.DB)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	store := chatqueue.Store{DB: c.DB}
	request := "prepared"
	prepared, e := store.Enqueue(ctx, "s1", "private input", &request, json.RawMessage(`{"model":"private-model"}`))
	if e != nil {
		t.Fatal(e)
	}
	draft, e := store.Enqueue(ctx, "s1", "draft", nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	broadcasts := 0
	licenseCalls := 0
	var licenseErr error
	handlers := (queueBusiness{store: store, workspace: t.TempDir(), license: func(_ context.Context, id socketiogateway.Identity) error {
		licenseCalls++
		if id.UserID != "owner" {
			return errors.New("viewer license must not be checked")
		}
		return licenseErr
	}, notify: func(context.Context, string) error { return errors.New("notification unavailable") }, access: func(_ context.Context, user, sid string) (string, error) {
		if user == "owner" && sid == "s1" {
			return "owner", nil
		}
		return "viewer", nil
	}, broadcast: func(_ context.Context, event, room string, payload any) error {
		broadcasts++
		current, e := store.Snapshot(ctx, "s1")
		if e != nil {
			t.Fatal(e)
		}
		if current.Revision != payload.(chatqueue.Snapshot).Revision {
			t.Error("broadcast before commit")
		}
		return errors.New("relay unavailable")
	}}).handlers()
	call := func(user, event string, payload map[string]any) any {
		t.Helper()
		v, e := handlers[event](ctx, socketiogateway.Identity{UserID: user}, []any{payload})
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	denied := call("viewer", "chat:queue:list", map[string]any{"session_id": "s1"}).(map[string]any)
	if denied["status"] != "error" || denied["code"] != "access_denied" || denied["items"] != nil || denied["message"] != "Access denied" || licenseCalls != 0 {
		t.Fatalf("private queue leaked: %v", denied)
	}
	invalid := call("owner", "chat:append", map[string]any{"session_id": "s1", "client_request_id": "invalid", "message": "hello", "options": map[string]any{"mode": "invalid"}}).(map[string]any)
	if invalid["status"] != "rejected" {
		t.Fatalf("permanent validation failure must not ask SDK to retry: %v", invalid)
	}
	missing, e := store.Prepared(ctx, "s1", "invalid")
	if e != nil || missing.Status != "not_found" || licenseCalls != 0 {
		t.Fatalf("rejected input reached queue: %+v %v", missing, e)
	}

	receipt := call("owner", "chat:queue:request", map[string]any{"session_id": "s1", "client_request_id": request}).(chatqueue.Receipt)
	if receipt.Status != "accepted" || receipt.Options != nil || receipt.ItemID != prepared.Items[0].ID || licenseCalls != 1 {
		t.Fatalf("unexpected receipt %+v", receipt)
	}
	item := draft.Items[1]
	response := call("owner", "chat:queue:update", map[string]any{"session_id": "s1", "item_id": item.ID, "expected_version": item.Version, "message": "updated"}).(map[string]any)
	if response["status"] != "ok" || broadcasts != 1 {
		t.Fatalf("broadcast failure changed committed result: %v", response)
	}
	response = call("owner", "chat:queue:update", map[string]any{"session_id": "s1", "item_id": item.ID, "expected_version": item.Version, "message": "stale"}).(map[string]any)
	if response["status"] != "conflict" || broadcasts != 1 {
		t.Fatalf("stale edit changed queue: %v", response)
	}
	response = call("owner", "chat:append", map[string]any{"session_id": "s1", "client_request_id": "accepted-before-notify", "message": "durable", "options": map[string]any{}}).(map[string]any)
	if response["status"] != "ok" || response["delivery"].(chatqueue.Receipt).Status != "accepted" {
		t.Fatalf("notification failure changed reception: %v", response)
	}

	// Denial now cannot negate the committed input whose ACK may have been lost.
	for _, sid := range []string{"s1", "missing"} {
		blocked := call("viewer", "chat:append", map[string]any{"session_id": sid, "client_request_id": "accepted-before-notify", "message": "durable", "options": map[string]any{}}).(map[string]any)
		if blocked["status"] != "error" || blocked["code"] != "access_denied" {
			t.Fatalf("access loss must not negate a previous delivery: %v", blocked)
		}
	}
	licenseErr = &auth.UpstreamError{Status: http.StatusForbidden}
	blocked := call("owner", "chat:append", map[string]any{"session_id": "s1", "client_request_id": "accepted-before-notify", "message": "durable", "options": map[string]any{}}).(map[string]any)
	if blocked["status"] != "error" || blocked["code"] != "license_denied" {
		t.Fatalf("license denial must stop local retries without negating delivery: %v", blocked)
	}
	committed, err := store.Prepared(ctx, "s1", "accepted-before-notify")
	if err != nil || committed.Status != "accepted" {
		t.Fatalf("business denial changed prior receipt: %+v %v", committed, err)
	}
	for _, temporary := range []error{&auth.UpstreamError{Status: http.StatusServiceUnavailable}, errors.New("database unavailable")} {
		licenseErr = temporary
		_, err := handlers["chat:append"](ctx, socketiogateway.Identity{UserID: "owner"}, []any{map[string]any{"session_id": "s1", "client_request_id": "transient", "message": "durable", "options": map[string]any{}}})
		if !errors.Is(err, temporary) {
			t.Fatalf("transient error must remain retryable: %v", err)
		}
	}

}

// SQLite serializes all writers and cannot expose PostgreSQL row/advisory
// lock interactions between the receiver and Go's history receipt consumer.
func TestPostgresQueueConcurrentReceiversAndReceiptSettlement(t *testing.T) {
	c, writes := finalizationFixtureDB(t, true)
	ctx := context.Background()
	for _, query := range []string{
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	store := chatqueue.Store{DB: c.DB, Postgres: true}
	request := "same-request"
	var wg sync.WaitGroup
	failures := make(chan error, 20)
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := store.Enqueue(ctx, "s1", "once", &request, json.RawMessage(`{}`))
			failures <- err
		}()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := store.Snapshot(ctx, "s1")
	if err != nil || snapshot.Revision != 1 || len(snapshot.Items) != 1 {
		t.Fatalf("%+v %v", snapshot, err)
	}
	claim, err := store.Claim(ctx, "s1")
	if err != nil || claim == nil {
		t.Fatalf("%+v %v", claim, err)
	}
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "accepted-input", Message: json.RawMessage(`{"role":"user","content":"once"}`), Extra: map[string]json.RawMessage{"command_id": json.RawMessage(`"` + claim.ID + `"`)}})
	writer.Close()
	if err != nil {
		t.Fatal(err)
	}
	c = WithRunnerQueueSettlement(c)
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	_, changed, err := store.RecoverAttempt(ctx, *claim, "old rejection", true)
	if err != nil || changed {
		t.Fatalf("late rejection changed receipt: %v %v", changed, err)
	}
}

func TestQueueReadAndEditThroughPublicSocketNeverCallRetiredOwner(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	for _, query := range []string{
		`ALTER TABLE sessions ADD COLUMN replay_state TEXT`,
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	store := chatqueue.Store{DB: c.DB}
	request := strings.Repeat("请求", 40)
	if _, err := store.Enqueue(ctx, "s1", "prepared", &request, json.RawMessage(`{"model":"private-model"}`)); err != nil {
		t.Fatal(err)
	}
	snapshot, err := store.Enqueue(ctx, "s1", "draft", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	draft := snapshot.Items[1]
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/socket/connect" {
			json.NewEncoder(w).Encode(map[string]any{"generation": "test", "session": map[string]any{"user_id": "owner"}})
			return
		}
		if r.URL.Path != "/api/internal/socket/call" && r.URL.Path != "/api/internal/socket/heartbeat" {
			t.Errorf("queue event reached Python: %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer worker.Close()
	options := redis.Options{Addr: writes.Queue.Client.(*redis.Client).Options().Addr}
	gateway, err := socketiogateway.New(ctx, &options, []string{worker.URL}, nil, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "owner", Token: "fixture"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close()
	gateway.ConfigureSession(nil, nil, func(context.Context, string) (string, error) {
		return "", errors.New("retired owner must not be queried")
	}, &options)
	gateway.ConfigureBusiness((queueBusiness{store: store, workspace: writes.Workspace,
		control: func(context.Context, string) (runnerControlState, error) {
			return runnerControlState{RunID: "r1", Status: "running", Source: "runner"}, nil
		},
		reconcile: func(context.Context, string) error { return nil },
		command: func(ctx context.Context, sid string, cmd runner.Command) error {
			_, err := writes.Queue.SendCommand(ctx, sid, cmd)
			return err
		},
		access: func(context.Context, string, string) (string, error) { return "owner", nil }, broadcast: gateway.EmitRoom}).handlers())
	server := httptest.NewServer(gateway.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	call := func(event string, payload map[string]any) map[string]any {
		t.Helper()
		body, err := json.Marshal([]any{event, payload})
		if err != nil {
			t.Fatal(err)
		}
		if err = conn.WriteMessage(websocket.TextMessage, append([]byte("421"), body...)); err != nil {
			t.Fatal(err)
		}
		_, frame, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(string(frame), "431[") {
			t.Fatalf("unexpected ACK %s", frame)
		}
		var values []map[string]any
		if err = json.Unmarshal(frame[3:], &values); err != nil || len(values) != 1 {
			t.Fatalf("invalid ACK %s %v", frame, err)
		}
		return values[0]
	}
	response := call("chat:queue:list", map[string]any{"session_id": "s1"})
	items, ok := response["items"].([]any)
	if response["status"] != "ok" || !ok || len(items) != 2 {
		t.Fatalf("invalid snapshot %v", response)
	}
	for _, raw := range items {
		item := raw.(map[string]any)
		if _, ok := item["position"].(float64); !ok {
			t.Error("SDK requires a numeric queue item position")
		}
		for _, key := range []string{"execution_id", "client_request_id", "options"} {
			if _, ok := item[key]; ok {
				t.Errorf("internal field leaked: %s", key)
			}
		}
	}
	response = call("chat:queue:update", map[string]any{"session_id": "s1", "item_id": draft.ID, "expected_version": draft.Version, "message": "changed"})
	if response["status"] != "ok" {
		t.Fatalf("edit failed %v", response)
	}
	response = call("chat:queue:request", map[string]any{"session_id": "s1", "client_request_id": request})
	if response["status"] != "accepted" || response["options"] != nil {
		t.Fatalf("invalid receipt %v", response)
	}
	contextRoot := filepath.Join(writes.Workspace, ".resource-meta", "s1", "channel-context")
	if err = os.MkdirAll(contextRoot, 0700); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(request))
	contextPath := filepath.Join(contextRoot, hex.EncodeToString(digest[:])+".json")
	if err = os.WriteFile(contextPath, []byte(`{"context":{"channel":"test"},"queued":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	prepared := snapshot.Items[0]
	response = call("chat:queue:cancel", map[string]any{"session_id": "s1", "item_id": prepared.ID, "expected_version": prepared.Version})
	if response["status"] != "ok" {
		t.Fatalf("cancel failed %v", response)
	}
	if _, err = os.Stat(contextPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancel retained request context: %v", err)
	}
	response = call("chat:queue:request", map[string]any{"session_id": "s1", "client_request_id": request})
	if response["status"] != "accepted" || response["queue_status"] != "cancelled" {
		t.Fatalf("cancel lost immutable receipt %v", response)
	}

	if err = os.WriteFile(contextPath, []byte(`{"context":{"channel":"test"},"queued":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	response = call("chat:append", map[string]any{"session_id": "s1", "client_request_id": request, "message": "prepared", "options": map[string]any{"model": "private-model"}})
	if response["status"] != "ok" || response["delivery"].(map[string]any)["queue_status"] != "cancelled" {
		t.Fatalf("retry changed accepted input: %v", response)
	}
	if _, err = os.Stat(contextPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("retry resurrected channel context: %v", err)
	}
	response = call("chat:append", map[string]any{"session_id": "s1", "client_request_id": "new-request", "message": "new input", "options": map[string]any{}})
	if response["status"] != "ok" || response["delivery"].(map[string]any)["status"] != "accepted" {
		t.Fatalf("new input not received: %v", response)
	}

	reason := "user_stop"
	if _, err = store.Pause(ctx, "s1", true, &reason, false); err != nil {
		t.Fatal(err)
	}
	response = call("chat:queue:resume", map[string]any{"session_id": "s1"})
	if response["status"] != "ok" || response["paused"] != false {
		t.Fatalf("resume did not persist %v", response)
	}

	response = call("chat:queue:deliver", map[string]any{"session_id": "s1", "item_id": draft.ID, "expected_version": draft.Version + 1})
	if response["status"] != "ok" {
		t.Fatalf("deliver failed %v", response)
	}
	current, err := store.Item(ctx, "s1", draft.ID)
	if err != nil || current.Status != chatqueue.Delivering || current.RunID == nil || *current.RunID != "r1" {
		t.Fatalf("delivery not recorded: %+v %v", current, err)
	}
	commands, err := writes.Queue.Client.XRange(ctx, "sess:{s1}:cmd", "-", "+").Result()
	if err != nil || len(commands) != 1 {
		t.Fatalf("command not published: %+v %v", commands, err)
	}
	var command runner.Command
	if err = json.Unmarshal([]byte(commands[0].Values["payload"].(string)), &command); err != nil || command.ID != draft.ID {
		t.Fatalf("wrong receipt key %+v %v", command, err)
	}
}

func createChatQueueTables(t *testing.T, database *sql.DB) {
	t.Helper()
	for _, query := range []string{
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
	} {
		if _, e := database.Exec(query); e != nil {
			t.Fatal(e)
		}
	}
}
