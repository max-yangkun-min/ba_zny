package sessionconsole

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSharedSandboxKeepsSixCardsAndRedactsPresentation(t *testing.T) {
	now := time.Now().UTC()
	s := &Service{snapshot: Snapshot{Node: "n", Started: now.Add(-time.Hour), Sampled: now, BusinessAt: now, Status: "ready", Resources: map[string]sandboxmetrics.Sample{"r": {ID: "r", State: "running", SampledAt: now, Sessions: 6}}}}
	for i := 0; i < 6; i++ {
		s.snapshot.Items = append(s.snapshot.Items, Session{ID: fmt.Sprint(i), Key: fmt.Sprint(i), UserID: "private-user", Intent: "secret-title", Username: "private-name", State: "live", Updated: now.Format(time.RFC3339Nano), Resources: []string{"r"}, Counts: Counts{Turns: int64(i + 1)}})
	}
	v := s.View(Options{AllUsers: true, Size: 3, Page: 1, Presentation: true, Today: true})
	if v.Total != 6 || v.Live != 6 || len(v.Items) != 3 || v.Online != 1 || v.Totals.Turns != 21 {
		t.Fatalf("wrong pagination or aggregation %+v", v)
	}
	raw, _ := json.Marshal(v)
	for _, secret := range []string{"private-user", "secret-title", "private-name"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("presentation exposed %s", secret)
		}
	}
	if s.snapshot.Items[0].ID != "0" {
		t.Fatal("redaction mutated shared cache")
	}
	if s.View(Options{User: "another", Size: 24}).Total != 0 {
		t.Fatal("cross-user rows")
	}
}
func BenchmarkSnapshot500Sessions(b *testing.B) {
	s := &Service{snapshot: Snapshot{Resources: map[string]sandboxmetrics.Sample{}, Sampled: time.Now()}}
	for i := 0; i < 500; i++ {
		s.snapshot.Items = append(s.snapshot.Items, Session{Key: fmt.Sprint(i), State: "live", Resources: []string{}})
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.View(Options{AllUsers: true, Size: 24, Page: 1, Presentation: true})
	}
}

func TestPaginationUsesExactOffsetAndOnlyPageResources(t *testing.T) {
	s := &Service{snapshot: Snapshot{Resources: map[string]sandboxmetrics.Sample{}}}
	for i := 0; i < 6; i++ {
		id := fmt.Sprint(i)
		s.snapshot.Items = append(s.snapshot.Items, Session{ID: id, Resources: []string{id}})
		s.snapshot.Resources[id] = sandboxmetrics.Sample{ID: id, State: "running"}
	}
	offset := 1
	v := s.View(Options{Size: 2, Offset: &offset})
	if len(v.Items) != 2 || v.Items[0].ID != "1" || v.Items[1].ID != "2" || len(v.Resources) != 2 || v.Online != 6 {
		t.Fatalf("invalid page %+v", v)
	}
}

func TestAllIsNotAnImplicitUserWildcard(t *testing.T) {
	s := &Service{snapshot: Snapshot{Items: []Session{{ID: "own", UserID: "all"}, {ID: "other", UserID: "someone"}}}}
	v := s.View(Options{User: "all"})
	if v.Total != 1 || v.Items[0].ID != "own" {
		t.Fatalf("user id became wildcard: %+v", v)
	}
	if s.View(Options{AllUsers: true}).Total != 2 {
		t.Fatal("explicit admin scope missing")
	}
}

func TestCallsUseCompletionNodeAndMigrationKeepsCursor(t *testing.T) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, q := range []string{`CREATE TABLE sessions(id TEXT)`, `INSERT INTO sessions VALUES('moved')`, `CREATE TABLE llm_call_metrics(id TEXT,session_id TEXT,finished_at TEXT,completion_tokens INTEGER,error TEXT,node_id TEXT,stream_duration_ms REAL)`} {
		if _, e = db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	st, e := openStore(t.TempDir(), "A")
	if e != nil {
		t.Fatal(e)
	}
	defer st.close()
	now := time.Now().UTC()
	at := now.Format(timeFormat)
	for _, node := range []string{"A", "B", ""} {
		if _, e = db.Exec(`INSERT INTO llm_call_metrics VALUES(?,'moved',?,600,NULL,?,3000)`, node, at, node); e != nil {
			t.Fatal(e)
		}
	}
	st.db.Exec(`INSERT INTO cursors VALUES('moved',123,'tail',0)`)
	st.db.Exec(`INSERT INTO facts VALUES('moved','turn','run',?)`, at)
	s := &Service{database: db, store: st, node: "A"}
	if e = s.maintain(context.Background(), now); e != nil {
		t.Fatal(e)
	}
	var offset int
	if e = st.db.QueryRow(`SELECT offset FROM cursors WHERE session='moved'`).Scan(&offset); e != nil || offset != 123 {
		t.Fatalf("migration erased cursor: %d %v", offset, e)
	}
	if e = s.collectCalls(context.Background(), now); e != nil {
		t.Fatal(e)
	}
	counts, e := st.counts(context.Background(), now)
	if e != nil || counts["moved"].Calls != 1 || counts["moved"].Tokens != 600 || counts["moved"].Turns != 1 || counts[""].Turns != 0 {
		t.Fatalf("bad attribution/archive: %+v %v", counts, e)
	}
}
func TestSearchAcceptsDisplayedNumber(t *testing.T) {
	s := &Service{snapshot: Snapshot{Items: []Session{{ID: "raw-uuid", Number: "会话 abc123"}}}}
	if s.View(Options{AllUsers: true, Query: "abc123"}).Total != 1 {
		t.Fatal("displayed number not searchable")
	}
}

func TestAttentionIncludesOldStaleSessionsAndResourceFailures(t *testing.T) {
	now := time.Now().UTC()
	s := &Service{snapshot: Snapshot{
		Items: []Session{
			{ID: "lost", State: "stale", Updated: now.Add(-48 * time.Hour).Format(timeFormat)},
			{ID: "live", State: "live", Resources: []string{"r"}},
			{ID: "old-completed", State: "completed", Updated: now.Add(-48 * time.Hour).Format(timeFormat)},
		},
		Resources: map[string]sandboxmetrics.Sample{"r": {Stale: true, SampledAt: now}},
	}}
	v := s.View(Options{AllUsers: true, Today: true, State: "error"})
	if len(v.Items) != 2 || v.Items[0].ID != "lost" || v.Items[1].ID != "live" {
		t.Fatalf("attention filter hid failures: %+v", v.Items)
	}
	s.snapshot.Resources["r"] = sandboxmetrics.Sample{SampledAt: now}
	if v = s.View(Options{AllUsers: true, Today: true, State: "error"}); len(v.Items) != 1 {
		t.Fatalf("healthy resource still needs attention: %+v", v.Items)
	}
	s.resourcesError = true
	if v = s.View(Options{AllUsers: true, Today: true, State: "error"}); len(v.Items) != 2 {
		t.Fatalf("global collection failure hidden: %+v", v.Items)
	}
}

func TestCatalogIncludesLocalSessionsWithoutLease(t *testing.T) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, q := range []string{
		`CREATE TABLE sessions(id TEXT,user_id TEXT,intent TEXT,status TEXT,created_at TEXT,updated_at TEXT,model TEXT,solution_id TEXT)`,
		`CREATE TABLE users(id TEXT,username TEXT,display_name TEXT)`,
		`CREATE TABLE agent_board_session(session_id TEXT,board_task_id TEXT,session_type TEXT)`,
		`CREATE TABLE llm_call_metrics(id TEXT,session_id TEXT,finished_at TEXT,completion_tokens INTEGER,error TEXT,node_id TEXT,stream_duration_ms INTEGER)`,
	} {
		if _, e = db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	workspace := t.TempDir()
	for _, id := range []string{"old-local", "remote", "live"} {
		db.Exec(`INSERT INTO sessions VALUES(?,'u','title','completed','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','','')`, id)
		if id != "remote" {
			if err := os.Mkdir(filepath.Join(workspace, id), 0700); err != nil {
				t.Fatal(err)
			}
		}
	}
	s := &Service{database: db, node: "node", store: &store{workspace: workspace}, activity: activityFunc(func(_ context.Context, ids []string) (map[string]bool, error) {
		if len(ids) != 2 {
			t.Fatalf("non-local sessions queried: %v", ids)
		}
		return map[string]bool{"live": true}, nil
	})}
	items, err := s.catalog(context.Background(), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("catalog lost local history or leaked remote: %+v", items)
	}
	for _, item := range items {
		if (item.State == "live") != (item.ID == "live") {
			t.Fatalf("runner activity lost: %+v", item)
		}
	}
	s.activity = activityFunc(func(context.Context, []string) (map[string]bool, error) { return nil, errors.New("Redis unavailable") })
	if _, err = s.catalog(context.Background(), time.Now()); err == nil {
		t.Fatal("activity failure became idle")
	}

	historyDir := filepath.Join(workspace, "old-local", ".blade", "history")
	if err = os.MkdirAll(historyDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(historyDir, "session.jsonl"), make([]byte, 2<<20), 0600); err != nil {
		t.Fatal(err)
	}
	samples := 0
	collector, err := New(db, workspace, "node", samplerFunc(func(context.Context) ([]sandboxmetrics.Container, error) {
		samples++
		return []sandboxmetrics.Container{{
			SessionID: "live",
			Sample:    sandboxmetrics.Sample{ID: "sandbox", SampledAt: time.Now(), State: "running"},
		}}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer collector.store.close()
	if _, err = db.Exec(`INSERT INTO llm_call_metrics VALUES('call','remote',?,600,NULL,'node',3000)`, time.Now().UTC().Format(timeFormat)); err != nil {
		t.Fatal(err)
	}
	collector.Read(context.Background())
	key := hash("node\x00live")
	if series, ok := collector.Series(key); !ok || len(series["sandbox"]) != 1 {
		t.Fatalf("first read did not publish sandbox series: %v, %v", series, ok)
	}
	collector.Read(context.Background())
	if samples != 1 {
		t.Fatalf("repeated reads sampled %d times", samples)
	}
	view := collector.View(Options{AllUsers: true})
	if view.Totals.Rate == nil || *view.Totals.Rate != 200 || view.Totals.DecodeSamples != 1 {
		t.Fatalf("uncatalogued call lost decode counters: %+v", view.Totals)
	}
	if view.Backfilling == 0 || view.Resources["sandbox"].ID != "sandbox" {
		t.Fatalf("first view lost backfill state or sandbox resources: %+v", view)
	}

}

type activityFunc func(context.Context, []string) (map[string]bool, error)

func (f activityFunc) ActiveSessions(ctx context.Context, ids []string) (map[string]bool, error) {
	return f(ctx, ids)
}

type samplerFunc func(context.Context) ([]sandboxmetrics.Container, error)

func (f samplerFunc) Collect(ctx context.Context) ([]sandboxmetrics.Container, error) {
	return f(ctx)
}
