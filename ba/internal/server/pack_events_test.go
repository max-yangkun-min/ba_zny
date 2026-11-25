package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
	"github.com/blade-hq/blade-agent/ba/internal/packfn"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func eventFixture(t *testing.T, d *queueDispatcher) *packEventService {
	t.Helper()
	for _, ddl := range []string{
		`CREATE TABLE IF NOT EXISTS user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`,
		`CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`,
		`CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`,
		`CREATE TABLE pack_event(id TEXT PRIMARY KEY,user_id TEXT,pack TEXT,version TEXT,dedupe_key TEXT,type TEXT,payload TEXT,status TEXT,reason TEXT,planned BOOLEAN,created_at TEXT,UNIQUE(user_id,pack,dedupe_key))`,
		`CREATE TABLE pack_route(user_id TEXT,pack TEXT,tag TEXT,session_id TEXT,title TEXT,ready BOOLEAN,PRIMARY KEY(user_id,pack,tag,session_id))`,
		`CREATE TABLE pack_delivery(event_id TEXT,session_id TEXT,request_id TEXT,message TEXT,status TEXT,source TEXT,PRIMARY KEY(event_id,session_id))`,
		`CREATE TABLE pack_daily_limit(user_id TEXT,pack TEXT,day TEXT,wakeups INTEGER,PRIMARY KEY(user_id,pack,day))`,
		`CREATE TABLE pack_tag_limit(user_id TEXT,pack TEXT,tag TEXT,turns INTEGER,user_marks TEXT,PRIMARY KEY(user_id,pack,tag))`,
	} {
		if _, err := d.business.store.DB.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	ps, err := pack.New(d.business.store.DB, d.business.store.Postgres, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	_, err = ps.SaveFixture(context.Background(), "u", []byte(`{"name":"cases","version":"1","title":"案件台","triggers":[{"id":"court","on":"event:mail","function":"fn.js","deliver":{"missing":"create","session_title":"案件","busy":"queue"}}]}`), map[string]string{"fn.js": `export default () => ({match:true,tag:"case:1234",message:"法院传票"})`})
	if err != nil {
		t.Fatal(err)
	}
	s := packevents.Store{Store: packstate.Store{DB: d.business.store.DB, Postgres: d.business.store.Postgres}}
	if err = s.BindRoute(context.Background(), "u", "cases", "case:1234", "s1"); err != nil {
		t.Fatal(err)
	}
	d.packSource = s.SourceForRequest
	if err = packfn.Warmup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return &packEventService{store: s, queue: d.business.store, auth: extraAuthClient(t, "u"), history: d.history, create: func(context.Context, string, string, string) error {
		t.Fatal("existing tag called Python creation")
		return nil
	}}
}

func TestPackEventHTTPQueueRunnerHistoryAndNextInput(t *testing.T) {
	testPackEventHTTPQueueRunnerHistoryAndNextInput(t, "")
}

// Explicit cross-language contract check: configure the repository venv Python.
// Default Go unit tests stay independent of Python installations.
func TestPackEventPythonPreparationContract(t *testing.T) {
	python := os.Getenv("PACK_TEST_PYTHON")
	if python == "" {
		t.Skip("set PACK_TEST_PYTHON to the repository venv Python")
	}
	testPackEventHTTPQueueRunnerHistoryAndNextInput(t, python)
}

func testPackEventHTTPQueueRunnerHistoryAndNextInput(t *testing.T, python string) {
	d, writes := dispatchFixture(t)
	if python != "" {
		prepare := d.prepare
		d.prepare = func(ctx context.Context, input, output any) error {
			raw, err := json.Marshal(input)
			if err != nil {
				return err
			}
			command := exec.CommandContext(ctx, python, "-c", `import sys
from blade_agent.server.runner_input import QueueInputLookup
QueueInputLookup.model_validate_json(sys.stdin.read())
`)
			command.Dir = "../../.."
			command.Stdin = bytes.NewReader(raw)
			if diagnostic, err := command.CombinedOutput(); err != nil {
				return &serverapi.StatusError{Path: "prepare-queue-input", Code: 422, Body: string(diagnostic)}
			}
			return prepare(ctx, input, output)
		}
	}
	s := eventFixture(t, d)
	ctx := context.Background()
	post := func() packevents.Event {
		t.Helper()
		res := call(t, s, http.MethodPost, packEventsPath, `{"type":"mail","payload":{"case_no":"1234"},"dedupe_key":"one"}`, map[string]string{"name": "cases"})
		if res.Code != 202 {
			t.Fatal(res.Code, res.Body)
		}
		var e packevents.Event
		if err := json.Unmarshal(res.Body.Bytes(), &e); err != nil {
			t.Fatal(err)
		}
		return e
	}
	e := post()
	if post().ID != e.ID {
		t.Fatal("HTTP duplicate event")
	}
	if err := s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	// Simulate losing all gateway-local dispatch receipts after Redis accepted.
	restart := &queueDispatcher{business: d.business, history: d.history, prepare: d.prepare, queue: d.queue, key: d.key, packSource: d.packSource}
	if err := restart.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 2 || runs[0].RunID != runs[1].RunID {
		t.Fatalf("lost identity: %+v", runs)
	}
	if runs[0].Input.StartReason != "pack-event" || len(runs[0].Input.PackEvent) == 0 {
		t.Fatal("origin lost before runner")
	}
	model := &queueDispatchModel{}
	engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "pack-fixture", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}}
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "pack-fixture", 2)
	if err != nil || len(claims) != 2 {
		t.Fatal(claims, err)
	}
	for _, claim := range claims {
		if err = engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	if err = d.business.reconcile(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	e, err = s.store.Get(ctx, "u", "cases", e.ID)
	if err != nil || e.Status != "delivered" {
		t.Fatal(e, err)
	}
	history, err := d.history(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	inputs := 0
	for _, entry := range history.Entries {
		var message map[string]any
		_ = json.Unmarshal(entry.Message, &message)
		if message["role"] == "user" {
			inputs++
			source, _ := message["_pack_event"].(map[string]any)
			if source["event_id"] != e.ID || source["title"] != "案件台" {
				t.Fatalf("persisted provenance missing: %+v", entry)
			}
		}
	}
	if inputs != 1 || model.calls != 1 {
		t.Fatalf("executed twice: inputs=%d model=%d", inputs, model.calls)
	}
	request := "next-user-input"
	d.business.control = func(ctx context.Context, sid string) (runnerControlState, error) {
		h, err := d.history(ctx, sid)
		return runnerControlState{Status: "completed", Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(h)}, err
	}
	if _, err = d.business.store.Enqueue(ctx, "s1", "继续处理", &request, nil); err != nil {
		t.Fatal(err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err = d.queue.ClaimNew(ctx, "pack-fixture", 1)
	if err != nil || len(claims) != 1 {
		t.Fatal(claims, err)
	}
	if err = engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if model.calls != 2 {
		t.Fatalf("next input did not run: %d", model.calls)
	}
	history, _ = d.history(ctx, "s1")
	for _, entry := range history.Entries {
		var id string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
		if id == request {
			var message map[string]any
			_ = json.Unmarshal(entry.Message, &message)
			if message["_pack_event"] != nil {
				t.Fatal("source leaked to next input")
			}
		}
	}
}

func TestDisabledPackQueueDoesNotStart(t *testing.T) {
	d, _ := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	_, err := s.store.Admit(ctx, "u", "cases", "one", "mail", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = s.store.DB.Exec(`UPDATE pack_install SET enabled=false`); err != nil {
		t.Fatal(err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("disabled pack started")
	}
	snapshot, err := s.queue.Snapshot(ctx, "s1")
	if err != nil || len(snapshot.Items) != 0 {
		t.Fatalf("disabled item remained: %+v %v", snapshot, err)
	}
}

// The real loop fixtures above use real local storage, Redis and runner; model
// and retained business preparation are controlled. Full sandbox E2E is task 7.

func TestPackEventDisabledRecoveryUsesDurableIdentity(t *testing.T) {
	d, writes := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	e, err := s.store.Admit(ctx, "u", "cases", "one", "mail", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	ds, err := s.store.Deliveries(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := s.queue.Claim(ctx, "s1")
	if err != nil || claimed == nil {
		t.Fatal(claimed, err)
	}
	input := runner.ChatInput{ClientRequestID: ds[0].Request, StartReason: "pack-event"}
	request := runner.RunRequest{RunID: *claimed.ExecutionID, SessionID: "s1", UserID: "u", Input: &input}
	raw, _ := json.Marshal(request)
	runID, _ := json.Marshal(request.RunID)
	history := sessions.History{Entries: []sessions.Entry{{ID: "start", Kind: "run_start", LoopName: "root", Extra: map[string]json.RawMessage{"run_id": runID, "recovery_request": raw}}}}
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, history.Entries[0]); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	s.store.DB.Exec(`UPDATE pack_install SET enabled=false`)
	// The handler must consult durable history, rather than a caller's resume flag.
	h := packEventPrepareHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }), s.store, d.history)
	check := func(request string, want int) {
		t.Helper()
		body := fmt.Sprintf(`{"user_id":"u","session_id":"s1","input":{"client_request_id":%q,"start_reason":"pack-event"}}`, request)
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest("POST", "/internal/runner/prepare", strings.NewReader(body)))
		if res.Code != want {
			t.Fatalf("request=%s status=%d want=%d", request, res.Code, want)
		}
	}
	check(ds[0].Request, 204)
	check("unstarted", 409)
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	current, err := s.store.Get(ctx, "u", "cases", e.ID)
	if err != nil || current.Status != "delivered" {
		t.Fatal("durable start revoked by scan", current, err)
	}
	item, err := s.queue.Item(ctx, "s1", claimed.ID)
	if err != nil || item.Status != chatqueue.Claimed {
		t.Fatal("started queue item cancelled", item, err)
	}
	// A stale request cannot claim recovery once the original run has ended.
	writer, err = writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	end, err := sessions.RunEndEntry(request.RunID, sessions.RunOutcome{Status: "completed"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	check(ds[0].Request, 409)
}

func TestPackEventPausedSkippedNeverRevives(t *testing.T) {
	d, _ := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	if _, err := s.queue.Pause(ctx, "s1", true, nil, false); err != nil {
		t.Fatal(err)
	}
	e, err := s.store.Admit(ctx, "u", "cases", "one", "mail", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	ds, _ := s.store.Deliveries(ctx, e)
	s.store.DB.Exec(`UPDATE pack_install SET enabled=false`)
	if err = s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.queue.Snapshot(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Items) != 0 {
		t.Error("disabled event remained in paused queue")
	}
	s.store.DB.Exec(`UPDATE pack_install SET enabled=true`)
	if _, err = s.store.SourceForRequest(ctx, "u", "s1", ds[0].Request); !errors.Is(err, packevents.ErrUnavailable) {
		t.Error("skipped event source revived", err)
	}
	if _, err = s.queue.Pause(ctx, "s1", false, nil, false); err != nil {
		t.Fatal(err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Error("skipped event executed after re-enable")
	}
}

func TestPackEventCannotBeImmediateSupplement(t *testing.T) {
	d, _ := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	if _, err := s.store.Admit(ctx, "u", "cases", "one", "mail", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if err := s.scan(ctx); err != nil {
		t.Fatal(err)
	}
	d.business.control = func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Source: "runner", Status: "running", RunID: "active"}, nil
	}
	commands := 0
	d.business.command = func(context.Context, string, runner.Command) error { commands++; return nil }
	snapshot, _ := s.queue.Snapshot(ctx, "s1")
	item := snapshot.Items[0]
	_, err := d.business.deliver(ctx, "s1", item.ID, item.Version)
	var conflict *chatqueue.Conflict
	if !errors.As(err, &conflict) || !strings.Contains(conflict.Message, "下一轮单独处理") {
		t.Fatalf("event supplement accepted: %v", err)
	}
	item.RunID = new("active")
	if _, err = d.business.supplementPayload(ctx, item); err == nil {
		t.Error("retry supplement accepted")
	}
	if commands != 0 {
		t.Error("event reached AppendInput")
	}
}

func TestPackEventPendingScanRotatesBeyondBatch(t *testing.T) {
	d, _ := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	for i := range 101 {
		id := fmt.Sprintf("event-%03d", i)
		sid := fmt.Sprintf("pending-%03d", i)
		if _, err := s.store.DB.Exec(`INSERT INTO pack_event VALUES(?, 'u','cases','1',?,'mail','{}','pending','',true,?)`, id, id, id); err != nil {
			t.Fatal(err)
		}
		source := fmt.Sprintf(`{"pack":"cases","version":"1","event_id":%q,"tag":%q}`, id, id)
		if _, err := s.store.DB.Exec(`INSERT INTO pack_delivery VALUES(?,?,?,'message','pending',?)`, id, sid, id, source); err != nil {
			t.Fatal(err)
		}
		if _, err := s.store.DB.Exec(`INSERT INTO pack_route VALUES('u','cases',?,?,'title',false)`, id, sid); err != nil {
			t.Fatal(err)
		}
	}
	attempted := map[string]bool{}
	s.create = func(_ context.Context, _, sid, _ string) error {
		attempted[sid] = true
		return errors.New("temporary creation failure")
	}
	for range 2 {
		if err := s.scan(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if len(attempted) != 101 {
		t.Fatalf("only %d of 101 pending events retried", len(attempted))
	}
}

func TestPackSessionMembership(t *testing.T) {
	d, _ := dispatchFixture(t)
	service := eventFixture(t, d)
	if _, err := service.store.DB.Exec(`INSERT INTO pack_route VALUES('u','cases','pending','s2','',false),('other','cases','other','s2','',true)`); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		sid    string
		status int
	}{
		{"cases", "s1", http.StatusOK},
		{"cases", "s2", http.StatusNotFound},
		{"cases", "missing", http.StatusNotFound},
		{"other-pack", "s1", http.StatusNotFound},
	} {
		result := call(t, service, http.MethodGet, "/api/packs/"+tc.name+"/sessions/"+tc.sid+"/membership", "", map[string]string{"name": tc.name, "session_id": tc.sid})
		want := "对话不存在"
		if tc.status == http.StatusOK {
			want = `"session_id":"s1"`
		}
		if result.Code != tc.status || !strings.Contains(result.Body.String(), want) {
			t.Fatalf("%s/%s: %d %s", tc.name, tc.sid, result.Code, result.Body)
		}
	}
}
