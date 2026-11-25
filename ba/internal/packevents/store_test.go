package packevents

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packfn"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/google/uuid"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

var schemaDDL = []string{
	`CREATE TABLE pack_hook_key(user_id TEXT,pack TEXT,key_hash TEXT NOT NULL UNIQUE,minute BIGINT NOT NULL,requests INTEGER NOT NULL,PRIMARY KEY(user_id,pack))`,
	`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`,
	`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL)`,
	`CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`,
	`CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`,
	`CREATE TABLE pack_event(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,pack TEXT NOT NULL,version TEXT NOT NULL,dedupe_key TEXT NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,reason TEXT NOT NULL,planned BOOLEAN NOT NULL,created_at TEXT NOT NULL,UNIQUE(user_id,pack,dedupe_key))`,
	`CREATE TABLE pack_route(user_id TEXT,pack TEXT,tag TEXT,session_id TEXT,title TEXT NOT NULL,ready BOOLEAN NOT NULL,PRIMARY KEY(user_id,pack,tag,session_id))`,
	`CREATE TABLE pack_delivery(event_id TEXT,session_id TEXT,request_id TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,PRIMARY KEY(event_id,session_id))`,
	`CREATE TABLE pack_daily_limit(user_id TEXT,pack TEXT,day TEXT,wakeups INTEGER NOT NULL,PRIMARY KEY(user_id,pack,day))`,
	`CREATE TABLE pack_tag_limit(user_id TEXT,pack TEXT,tag TEXT,turns INTEGER NOT NULL,user_marks TEXT NOT NULL,PRIMARY KEY(user_id,pack,tag))`,
	`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
	`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`,
	`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`,
}

func fixture(t *testing.T, postgres bool, daily, turns int) (Store, *pack.Store, chatqueue.Store) {
	t.Helper()
	if err := packfn.Warmup(context.Background()); err != nil {
		t.Fatal(err)
	}
	driver, dsn := "sqlite", filepath.Join(t.TempDir(), "test.db")
	if postgres {
		driver = "pgx"
		dsn = os.Getenv("PACK_TEST_POSTGRES")
		if dsn == "" {
			t.Skip("set PACK_TEST_POSTGRES")
		}
		admin, err := sql.Open(driver, dsn)
		if err != nil {
			t.Fatal(err)
		}
		schema := "pe_" + strings.ReplaceAll(uuid.NewString(), "-", "")
		if _, err = admin.Exec("CREATE SCHEMA " + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE"); admin.Close() })
		u, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
		params := u.Query()
		params.Set("search_path", schema)
		u.RawQuery = params.Encode()
		dsn = u.String()
	}
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if !postgres {
		db.SetMaxOpenConns(1)
	}
	for _, ddl := range schemaDDL {
		if _, err = db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	ps, err := pack.New(db, postgres, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	raw := fmt.Sprintf(`{"name":"cases","version":"1","title":"案件台","triggers":[{"id":"court","on":"event:mail","function":"fn.js","deliver":{"missing":"create","session_title":"{case_no} 案件","busy":"queue"}}],"limits":{"daily_wakeups":%d,"consecutive_event_turns":%d}}`, daily, turns)
	files := map[string]string{"fn.js": `export default input => ({match: input.event.payload.match !== false, tag: "case:"+input.event.payload.case_no, vars: {case_no: input.event.payload.case_no}, message: "法院传票"})`}
	if _, err = ps.SaveFixture(context.Background(), "u", []byte(raw), files); err != nil {
		t.Fatal(err)
	}
	return Store{Store: packstate.Store{DB: db, Postgres: postgres, Packs: ps}}, ps, chatqueue.Store{DB: db, Postgres: postgres}
}

func admit(t *testing.T, s Store, key, caseNo string) Event {
	t.Helper()
	e, err := s.Admit(context.Background(), "u", "cases", key, "mail", json.RawMessage(fmt.Sprintf(`{"case_no":%q}`, caseNo)))
	if err != nil {
		t.Fatal(err)
	}
	return e
}
func mustPlan(t *testing.T, s Store, e Event, history func(context.Context, string) (sessions.History, error)) Event {
	t.Helper()
	if err := s.Plan(context.Background(), e, history); err != nil {
		t.Fatal(err)
	}
	e, err := s.Get(context.Background(), e.User, e.Pack, e.ID)
	if err != nil {
		t.Fatal(err)
	}
	return e
}
func TestEventsDurableRoutingAndRecovery(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, q := fixture(t, pg, 50, 6)
			ctx := context.Background()
			e := admit(t, s, "same", "1234")
			again := admit(t, s, "same", "different")
			if again.ID != e.ID || string(again.Payload) != string(e.Payload) {
				t.Fatal("dedupe changed original event")
			}
			if _, err := s.Admit(ctx, "other", "cases", "x", "mail", json.RawMessage(`{}`)); !errors.Is(err, ErrUnavailable) {
				t.Fatalf("cross user event: %v", err)
			}
			// Admission alone must not evaluate functions, reserve routes or enqueue.
			var n int
			s.DB.QueryRow(`SELECT COUNT(*) FROM pack_delivery`).Scan(&n)
			if n != 0 {
				t.Fatal("delivered before planning")
			}
			e = mustPlan(t, s, e, nil)
			ds, err := s.Deliveries(ctx, e)
			if err != nil || len(ds) != 1 {
				t.Fatalf("%+v %v", ds, err)
			}
			created := 0
			create := func(_ context.Context, user, sid, title string) error {
				created++
				if title != "1234 案件" {
					t.Fatal(title)
				}
				_, err := s.DB.Exec(s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), sid, user)
				return err
			}
			// A lost notification happens after durable enqueue; retry must reuse it.
			err = s.Deliver(ctx, e, q, create, func(context.Context, string) error { return errors.New("redis unavailable") }, nil)
			if err == nil {
				t.Fatal("missing injected failure")
			}
			if err = s.Deliver(ctx, e, q, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			s.DB.QueryRow(`SELECT COUNT(*) FROM queued_chat_messages`).Scan(&n)
			if n != 1 || created != 1 {
				t.Fatalf("duplicates: queue=%d creates=%d", n, created)
			}
			origin, err := s.SourceForRequest(ctx, "u", ds[0].Session, ds[0].Request)
			if err != nil || origin.EventID != e.ID {
				t.Fatalf("origin %v %v", origin, err)
			}
			if origin, err = s.SourceForRequest(ctx, "other", ds[0].Session, ds[0].Request); err != nil || origin != nil {
				t.Fatal("cross user source leaked")
			}
			item, err := q.Claim(ctx, ds[0].Session)
			if err != nil || item == nil {
				t.Fatalf("claim %v %v", item, err)
			}
			if err = q.FinishClaim(ctx, ds[0].Session, item.ID); err != nil {
				t.Fatal(err)
			}
			if err = s.Deliver(ctx, e, q, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			done, _ := s.Get(ctx, e.User, e.Pack, e.ID)
			if done.Status != "delivered" {
				t.Fatalf("%+v", done)
			}
			second := mustPlan(t, s, admit(t, s, "next", "1234"), nil)
			if err = s.Deliver(ctx, second, q, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			if created != 1 {
				t.Fatal("existing tag created another session")
			}
			if _, err = ps.EnableFixture(ctx, "u", "cases", false); err != nil {
				t.Fatal(err)
			}
			if _, err = s.SourceForRequest(ctx, "u", ds[0].Session, ds[0].Request); !errors.Is(err, ErrUnavailable) {
				t.Fatal("disabled source remained active")
			}
		})
	}
}

func TestFanoutLimitsAndUserReset(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _, _ := fixture(t, pg, 5, 2)
			ctx := context.Background()
			for _, sid := range []string{"s1", "s2"} {
				s.DB.Exec(s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), sid, "u")
				if err := s.BindRoute(ctx, "u", "cases", "case:1234", sid); err != nil {
					t.Fatal(err)
				}
			}
			s.DB.Exec(s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), "foreign", "other")
			if err := s.BindRoute(ctx, "u", "cases", "case:1234", "foreign"); err == nil {
				t.Fatal("foreign route accepted")
			}
			if sid, err := s.SessionByTag(ctx, "u", "cases", "case:1234"); err != nil || sid != "s1" {
				t.Fatal("owned tag not resolved", sid, err)
			}
			if _, err := s.SessionByTag(ctx, "other", "cases", "case:1234"); err == nil {
				t.Fatal("foreign tag exposed")
			}
			for _, key := range []string{"1", "2"} {
				e := mustPlan(t, s, admit(t, s, key, "1234"), nil)
				ds, _ := s.Deliveries(ctx, e)
				if len(ds) != 2 {
					t.Fatalf("not fanout: %+v", ds)
				}
			}
			blocked := mustPlan(t, s, admit(t, s, "3", "1234"), nil)
			if blocked.Status != "skipped" {
				t.Fatal("limit ignored")
			}
			// Put the daily count below cap to isolate the consecutive limit.
			s.DB.Exec(`UPDATE pack_daily_limit SET wakeups=0`)
			blocked = mustPlan(t, s, admit(t, s, "4", "1234"), nil)
			if !strings.Contains(blocked.Reason, "连续") {
				t.Fatalf("%+v", blocked)
			}
			history := func(_ context.Context, sid string) (sessions.History, error) {
				h := sessions.History{}
				if sid == "s2" {
					h.Entries = []sessions.Entry{{ID: "user-new", Kind: "message", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"继续"}`)}}
				}
				return h, nil
			}
			reset := mustPlan(t, s, admit(t, s, "5", "1234"), history)
			if reset.Status != "pending" {
				t.Fatalf("user reset failed: %+v", reset)
			}
			_ = mustPlan(t, s, admit(t, s, "6", "1234"), history)
			again := mustPlan(t, s, admit(t, s, "7", "1234"), history)
			if again.Status != "skipped" {
				t.Fatal("same user entry reset repeatedly")
			}
		})
	}
}

func TestConcurrentAdmissionAndPlanning(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _, _ := fixture(t, pg, 3, 3)
			var wg sync.WaitGroup
			for i := range 12 {
				wg.Go(func() {
					e, err := s.Admit(context.Background(), "u", "cases", fmt.Sprint(i), "mail", json.RawMessage(`{"case_no":"1234"}`))
					if err == nil {
						err = s.Plan(context.Background(), e, nil)
					}
					if err != nil {
						t.Error(err)
					}
				})
			}
			wg.Wait()
			var deliveries, wakeups int
			s.DB.QueryRow(`SELECT COUNT(*) FROM pack_delivery`).Scan(&deliveries)
			s.DB.QueryRow(`SELECT SUM(wakeups) FROM pack_daily_limit`).Scan(&wakeups)
			if deliveries != 3 || wakeups != 3 {
				t.Fatalf("limits raced: deliveries=%d wakeups=%d", deliveries, wakeups)
			}
		})
	}
}

func TestFailedDecisionDoesNotReservePartialDelivery(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, _ := fixture(t, pg, 50, 6)
			ctx := context.Background()
			raw := []byte(`{"name":"cases","version":"2","title":"案件台","triggers":[{"id":"ok","on":"event:mail","function":"ok.js","deliver":{"missing":"create","busy":"queue"}},{"id":"bad","on":"event:mail","function":"bad.js","deliver":{"missing":"create","busy":"queue"}}]}`)
			_, err := ps.SaveFixture(ctx, "u", raw, map[string]string{"ok.js": `export default () => ({match:true,tag:"case:1234"})`, "bad.js": `export default () => { throw new Error("broken") }`})
			if err != nil {
				t.Fatal(err)
			}
			e := mustPlan(t, s, admit(t, s, "bad", "1234"), nil)
			if e.Status != "failed" {
				t.Fatalf("%+v", e)
			}
			for _, table := range []string{"pack_route", "pack_delivery", "pack_daily_limit", "pack_tag_limit"} {
				var count int
				if err = s.DB.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&count); err != nil || count != 0 {
					t.Fatalf("partial effect in %s: %d %v", table, count, err)
				}
			}
			pending := admit(t, s, "disabled", "1234")
			if _, err = ps.EnableFixture(ctx, "u", "cases", false); err != nil {
				t.Fatal(err)
			}
			disabled := mustPlan(t, s, pending, nil)
			if disabled.Status != "skipped" || !strings.Contains(disabled.Reason, "停用") {
				t.Fatalf("%+v", disabled)
			}
		})
	}
}

func TestSkippedEventAndStartedReceiptSurviveEnableChanges(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, q := fixture(t, pg, 50, 6)
			ctx := context.Background()
			s.DB.Exec(s.Bind(`INSERT INTO sessions VALUES(?,?)`), "s1", "u")
			if err := s.BindRoute(ctx, "u", "cases", "case:1234", "s1"); err != nil {
				t.Fatal(err)
			}
			e := mustPlan(t, s, admit(t, s, "one", "1234"), nil)
			if err := s.Deliver(ctx, e, q, nil, nil, nil); err != nil {
				t.Fatal(err)
			}
			ds, err := s.Deliveries(ctx, e)
			if err != nil || len(ds) != 1 {
				t.Fatalf("event did not plan a delivery: event=%+v deliveries=%+v error=%v", e, ds, err)
			}
			snapshot, err := q.Snapshot(ctx, "s1")
			if err != nil || len(snapshot.Items) != 1 {
				t.Fatalf("delivery did not enqueue: event=%+v snapshot=%+v error=%v", e, snapshot, err)
			}
			if !snapshot.Items[0].NextTurnOnly {
				t.Error("event UI permits immediate supplement")
			}
			if _, err := ps.EnableFixture(ctx, "u", "cases", false); err != nil {
				t.Fatal(err)
			}
			if err := s.Deliver(ctx, e, q, nil, nil, nil); err != nil {
				t.Fatal(err)
			}
			receipt, err := q.Prepared(ctx, "s1", ds[0].Request)
			if err != nil || receipt.QueueStatus != chatqueue.Cancelled {
				t.Fatal("pending item not cancelled", receipt, err)
			}
			if _, err := ps.EnableFixture(ctx, "u", "cases", true); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SourceForRequest(ctx, "u", "s1", ds[0].Request); !errors.Is(err, ErrUnavailable) {
				t.Fatal("terminal delivery revived", err)
			}
			// A consumed receipt is authoritative even before the delivery scanner catches up.
			next := mustPlan(t, s, admit(t, s, "two", "1234"), nil)
			if err := s.Deliver(ctx, next, q, nil, nil, nil); err != nil {
				t.Fatal(err)
			}
			claimed, err := q.Claim(ctx, "s1")
			if err != nil || claimed == nil {
				t.Fatal(claimed, err)
			}
			// Simulate durable consumption observed by the existing settlement path.
			if err := q.FinishClaim(ctx, "s1", claimed.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := ps.EnableFixture(ctx, "u", "cases", false); err != nil {
				t.Fatal(err)
			}
			if err := s.Deliver(ctx, next, q, nil, nil, nil); err != nil {
				t.Fatal(err)
			}
			next, err = s.Get(ctx, "u", "cases", next.ID)
			if err != nil || next.Status != "delivered" {
				t.Fatal("started receipt revoked", next, err)
			}
		})
	}
}

func TestPendingCursorVisitsAllAndPrioritizesUnplanned(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _, _ := fixture(t, pg, 50, 6)
			ctx := context.Background()
			for i := range 205 {
				id := fmt.Sprintf("event-%03d", i)
				if _, err := s.DB.Exec(s.Bind(`INSERT INTO pack_event VALUES(?,'u','cases','1',?,'mail','{}','pending','',?,?)`), id, id, i < 102, id); err != nil {
					t.Fatal(err)
				}
			}
			cursor := PendingCursor{}
			seen := map[string]bool{}
			for range 102 {
				batch, err := s.Pending(ctx, &cursor)
				if err != nil {
					t.Fatal(err)
				}
				if len(batch) > 100 {
					t.Fatal("unbounded scan")
				}
				planned := false
				for _, e := range batch {
					seen[e.ID] = true
					if e.Planned {
						planned = true
					} else if planned {
						t.Fatal("unplanned events lost priority")
					}
				}
			}
			if len(seen) != 205 {
				t.Fatalf("visited %d/205", len(seen))
			}
		})
	}
}

func TestNonUserInputsDoNotResetConsecutiveLimit(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _, _ := fixture(t, pg, 50, 1)
			ctx := context.Background()
			s.DB.Exec(s.Bind(`INSERT INTO sessions VALUES(?,?)`), "s1", "u")
			if err := s.BindRoute(ctx, "u", "cases", "case:1234", "s1"); err != nil {
				t.Fatal(err)
			}
			_ = mustPlan(t, s, admit(t, s, "first", "1234"), nil)
			for i, reason := range []string{"pack-event", "background-completion", "scheduled", "model-recovery"} {
				history := func(context.Context, string) (sessions.History, error) {
					return sessions.History{Entries: []sessions.Entry{
						{ID: "start", Kind: "run_start", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"automated"`), "run_spec": json.RawMessage(fmt.Sprintf(`{"start_reason":%q,"client_request_id":"automatic"}`, reason))}},
						{ID: fmt.Sprint(i), Kind: "message", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"automatic"}`), Extra: map[string]json.RawMessage{"input_run_id": json.RawMessage(`"automated"`), "client_request_id": json.RawMessage(`"automatic"`)}},
					}}, nil
				}
				e := mustPlan(t, s, admit(t, s, fmt.Sprint(i), "1234"), history)
				if e.Status != "skipped" {
					t.Fatalf("%s reset consecutive limit", reason)
				}
			}
			userHistory := func(context.Context, string) (sessions.History, error) {
				return sessions.History{Entries: []sessions.Entry{
					{Kind: "run_start", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"auto"`), "run_spec": json.RawMessage(`{"start_reason":"pack-event","client_request_id":"automatic"}`)}},
					{ID: "actual-user", Kind: "message", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"继续"}`), Extra: map[string]json.RawMessage{"input_run_id": json.RawMessage(`"auto"`), "client_request_id": json.RawMessage(`"user-supplement"`)}},
				}}, nil
			}
			if e := mustPlan(t, s, admit(t, s, "actual-user", "1234"), userHistory); e.Status != "pending" {
				t.Fatal("actual user supplement did not reset", e)
			}
		})
	}
}

func TestInactiveMiniappEventsAndRetainedRoutes(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, queue := fixture(t, pg, 50, 6)
			ctx := context.Background()
			style, err := s.Package(ctx, s.DB, "u", "cases")
			if err != nil {
				t.Fatal(err)
			}
			style.Manifest.Name = "business"
			style.Manifest.Kind = "miniapp"
			style.Source = "miniapp"
			style.Enabled = true
			ps.Miniapps["business"] = style
			emit := func(key string) Event {
				t.Helper()
				e, err := s.Admit(ctx, "u", "business", key, "mail", json.RawMessage(`{"case_no":"1234"}`))
				if err != nil {
					t.Fatal(err)
				}
				return e
			}
			skipped := emit("inactive")
			if skipped.Status != "skipped" || skipped.Reason != "小程序未启用" {
				t.Fatal(skipped)
			}
			if err = ps.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"business","open":true}]}`), nil); err != nil {
				t.Fatal(err)
			}
			duplicate := emit("inactive")
			if duplicate.ID != skipped.ID || duplicate.Status != "skipped" {
				t.Fatal("skipped event replayed", duplicate)
			}
			first := mustPlan(t, s, emit("active"), nil)
			creates := 0
			create := func(_ context.Context, user, sid, title string) error {
				creates++
				_, err := s.DB.Exec(s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), sid, user)
				return err
			}
			if err = s.Deliver(ctx, first, queue, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			deliveries, err := s.Deliveries(ctx, first)
			if err != nil || len(deliveries) != 1 {
				t.Fatal(err, deliveries)
			}
			source, err := s.SourceForRequest(ctx, "u", deliveries[0].Session, deliveries[0].Request)
			if err != nil || source == nil {
				t.Fatal(err, source)
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "business", true); err != nil {
				t.Fatal(err)
			}
			if _, err = s.SourceForRequest(ctx, "u", deliveries[0].Session, deliveries[0].Request); !errors.Is(err, ErrUnavailable) {
				t.Fatal("queued style input remained enabled", err)
			}
			if err = s.Deliver(ctx, first, queue, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			done, err := s.Get(ctx, "u", "business", first.ID)
			if err != nil || done.Status != "skipped" || done.Reason != "小程序未启用" {
				t.Fatal(err, done)
			}
			pending := emit("away")
			if pending.Status != "skipped" {
				t.Fatal(pending)
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "business", false); err != nil {
				t.Fatal(err)
			}
			// Switching back does not revive pending inputs already marked skipped.
			if _, err = s.SourceForRequest(ctx, "u", deliveries[0].Session, deliveries[0].Request); !errors.Is(err, ErrUnavailable) {
				t.Fatal("skipped queued input revived", err)
			}
			next := mustPlan(t, s, emit("back"), nil)
			if err = s.Deliver(ctx, next, queue, create, nil, nil); err != nil {
				t.Fatal(err)
			}
			if creates != 1 {
				t.Fatal("switch removed the tag route", creates)
			}
			var count int
			if err = s.DB.QueryRow(`SELECT COUNT(*) FROM pack_route WHERE pack='business'`).Scan(&count); err != nil || count != 1 {
				t.Fatal(err, count)
			}
		})
	}
}

func TestPlanKeepsEventPendingUntilEngineReady(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _, _ := fixture(t, pg, 50, 6)
			ctx := context.Background()
			e := admit(t, s, "cold", "1234")
			calls := 0
			runFunction = func(context.Context, string, json.RawMessage, packfn.Limits) (json.RawMessage, error) {
				calls++
				return nil, fmt.Errorf("%w: compile failed", packfn.ErrNotReady)
			}
			t.Cleanup(func() { runFunction = packfn.Run })
			for range 2 {
				if err := s.Plan(ctx, e, nil); !errors.Is(err, packfn.ErrNotReady) {
					t.Fatalf("plan while compiling: %v", err)
				}
			}
			current, err := s.Get(ctx, e.User, e.Pack, e.ID)
			if err != nil || current.Status != "pending" || current.Planned || current.Reason != "" {
				t.Fatalf("event changed while engine not ready: %+v %v", current, err)
			}
			for _, table := range []string{"pack_delivery", "pack_route", "pack_daily_limit", "pack_tag_limit"} {
				var n int
				if err = s.DB.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&n); err != nil || n != 0 {
					t.Fatalf("%s reserved while engine not ready: %d %v", table, n, err)
				}
			}
			if calls != 2 {
				t.Fatalf("function calls: %d", calls)
			}
			runFunction = packfn.Run
			planned := mustPlan(t, s, e, nil)
			again := mustPlan(t, s, planned, nil)
			ds, err := s.Deliveries(ctx, again)
			if err != nil || again.Status != "pending" || !again.Planned || len(ds) != 1 {
				t.Fatalf("after engine ready: %+v %+v %v", again, ds, err)
			}
			var wakeups int
			if err = s.DB.QueryRow(`SELECT wakeups FROM pack_daily_limit`).Scan(&wakeups); err != nil || wakeups != 1 {
				t.Fatalf("charged %d times: %v", wakeups, err)
			}
		})
	}
}
