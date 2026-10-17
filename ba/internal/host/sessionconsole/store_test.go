package sessionconsole

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMetadataCursorDedupAndRestart(t *testing.T) {
	root := t.TempDir()
	s, e := openStore(root, "node")
	if e != nil {
		t.Fatal(e)
	}
	sid := "s1"
	dir := filepath.Join(root, sid, ".blade", "history")
	os.MkdirAll(dir, 0700)
	file := filepath.Join(dir, "session.jsonl")
	now := time.Now().UTC()
	item := Session{ID: sid, Created: now.Format(time.RFC3339Nano)}
	var content []byte
	add := func(kind string, data map[string]any) {
		line, _ := json.Marshal(map[string]any{"kind": kind, "timestamp": now.Format(time.RFC3339Nano), "data": data})
		content = append(content, line...)
		content = append(content, '\n')
	}
	data := map[string]any{"node_id": "node", "run_id": "run1", "scope": "chat", "status": "completed", "start_reason": "user"}
	add("run_timing", data)
	add("run_timing", data)
	data["run_id"] = "background"
	data["start_reason"] = "background"
	add("run_timing", data)
	add("post_chat_followup", map[string]any{"node_id": "node", "console_cwd": "/workspace", "final_artifacts": []map[string]string{{"kind": "file", "target": "./report.docx"}, {"kind": "file", "target": "/workspace/report.docx"}, {"kind": "link", "target": "https://example.com"}}})
	os.WriteFile(file, content, 0600)
	if _, gap, e := s.consume(context.Background(), item, 1<<20); e != nil || gap {
		t.Fatalf("consume gap=%v %v", gap, e)
	}
	counts, e := s.counts(context.Background(), now)
	if e != nil {
		t.Fatal(e)
	}
	if counts[sid].Turns != 1 || counts[sid].Files != 1 {
		t.Fatalf("wrong counts %+v", counts)
	}
	started := s.started
	s.close()
	s, e = openStore(root, "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	if !s.started.Equal(started) {
		t.Fatal("statistics epoch reset")
	}
	if _, _, e = s.consume(context.Background(), item, 1<<20); e != nil {
		t.Fatal(e)
	}
	data["run_id"] = "run2"
	data["start_reason"] = "user"
	line, _ := json.Marshal(map[string]any{"kind": "run_timing", "timestamp": now.Format(time.RFC3339Nano), "data": data})
	f, _ := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	f.Write(line[:len(line)/2])
	f.Close()
	_, gap, e := s.consume(context.Background(), item, 1<<20)
	if e != nil || !gap {
		t.Fatalf("partial line should wait %v %v", gap, e)
	}
	f, _ = os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	f.Write(append(line[len(line)/2:], '\n'))
	f.Close()
	s.consume(context.Background(), item, 1<<20)
	counts, _ = s.counts(context.Background(), now)
	if counts[sid].Turns != 2 {
		t.Fatalf("lost tail: %+v", counts)
	}
	os.WriteFile(file, content, 0600)
	s.consume(context.Background(), item, 1<<20)
	counts, _ = s.counts(context.Background(), now)
	if counts[sid].Turns != 2 {
		t.Fatal("rewrite duplicated or subtracted facts")
	}
}
func TestFileIdentityAndLeaseStates(t *testing.T) {
	a, _ := fileIdentity("./a.txt", "/work")
	b, _ := fileIdentity("/work/a.txt", "/else")
	c, _ := fileIdentity("a.txt", "/else")
	if a != b || a == c {
		t.Fatal("file identity does not respect cwd")
	}
	if _, ok := fileIdentity("a.txt", ""); ok {
		t.Fatal("guessed unknown cwd")
	}
	if RunState("running", false) != "stale" {
		t.Fatal("released lease considered live")
	}
	if RunState("waiting_for_input", true) != "live" {
		t.Fatal("active child resume appears waiting")
	}
	if RunState("running", true) != "live" {
		t.Fatal("active lease lost")
	}
}
func TestOnlyOneCollectorOwnsNodeStore(t *testing.T) {
	root := t.TempDir()
	s, e := openStore(root, "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	other, e := openStore(root, "node")
	if e == nil {
		other.close()
		t.Fatal("duplicate collector obtained node lock")
	}
}

func TestLargeMessageDoesNotStarveFollowingFacts(t *testing.T) {
	root := t.TempDir()
	s, e := openStore(root, "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	dir := filepath.Join(root, "s", ".blade", "history")
	if e = os.MkdirAll(dir, 0700); e != nil {
		t.Fatal(e)
	}
	now := time.Now().UTC()
	fact, _ := json.Marshal(map[string]any{"kind": "run_timing", "timestamp": now.Format(time.RFC3339Nano), "data": map[string]any{"node_id": "node", "run_id": "r", "scope": "chat", "status": "completed", "start_reason": "user"}})
	content := `{"kind":"message","content":"` + strings.Repeat("x", 2<<20) + "\"}\n" + string(fact) + "\n"
	if e = os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(content), 0600); e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 4; i++ {
		if _, _, e = s.consume(context.Background(), Session{ID: "s"}, 1<<20); e != nil {
			t.Fatal(e)
		}
	}
	counts, e := s.counts(context.Background(), now)
	if e != nil || counts["s"].Turns != 1 {
		t.Fatalf("large message blocked fact: %+v %v", counts, e)
	}
}

func TestPausedUserInteractionCompletesOnceAfterResume(t *testing.T) {
	root := t.TempDir()
	s, e := openStore(root, "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	dir := filepath.Join(root, "s", ".blade", "history")
	os.MkdirAll(dir, 0700)
	file, e := os.Create(filepath.Join(dir, "session.jsonl"))
	if e != nil {
		t.Fatal(e)
	}
	now := time.Now().UTC()
	enc := json.NewEncoder(file)
	for _, v := range []struct{ run, reason, status string }{
		{"user1", "user", "paused"},
		{"completion", "background-completion", "completed"},
		{"auto1", "background", "completed"}, {"auto2", "background", "failed"}, {"auto3", "background", "cancelled"},
		{"resume1", "ask-user-resume", "paused"}, {"resume2", "parent-continuation", "completed"},
		{"background", "background", "paused"}, {"resume3", "parent-continuation", "completed"},
	} {
		enc.Encode(map[string]any{"kind": "run_timing", "timestamp": now.Format(time.RFC3339Nano), "data": map[string]any{"node_id": "node", "run_id": v.run, "scope": "chat", "status": v.status, "start_reason": v.reason}})
	}
	file.Close()
	coarse := now.Truncate(time.Second)
	if e = os.Chtimes(filepath.Join(dir, "session.jsonl"), coarse, coarse); e != nil {
		t.Fatal(e)
	}
	if _, _, e = s.consume(context.Background(), Session{ID: "s"}, 1<<20); e != nil {
		t.Fatal(e)
	}
	counts, e := s.counts(context.Background(), now)
	if e != nil || counts["s"].Turns != 1 {
		t.Fatalf("wrong resumed count %+v %v", counts, e)
	}
}

func TestDeletedSessionRetainsAnonymousDailyCounts(t *testing.T) {
	s, e := openStore(t.TempDir(), "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	ctx := context.Background()
	now := time.Now().UTC()
	s.db.Exec(`INSERT INTO cursors VALUES('private-id',0,'',0)`)
	s.db.Exec(`INSERT INTO facts VALUES('private-id','file','path-hash',?)`, now.Format(time.RFC3339Nano))
	s.db.Exec(`INSERT INTO facts VALUES('private-id','turn','run',?)`, now.Format(time.RFC3339Nano))
	if e = s.maintain(ctx, nil, now); e != nil {
		t.Fatal(e)
	}
	counts, e := s.counts(ctx, now)
	if e != nil || counts[""].Turns != 1 || counts[""].Files != 1 {
		t.Fatalf("lost anonymous totals %+v %v", counts, e)
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM facts WHERE session='private-id'`).Scan(&n)
	if n != 0 {
		t.Fatal("retained deleted identity")
	}
	s.nextMaintenance = time.Time{}
	if e = s.maintain(ctx, nil, now); e != nil {
		t.Fatal(e)
	}
	counts, _ = s.counts(ctx, now)
	if counts[""].Turns != 1 {
		t.Fatal("archived twice")
	}
}

func TestCountsIncludeFirstFractionalSecondOfDayAndWindow(t *testing.T) {
	s, e := openStore(t.TempDir(), "node")
	if e != nil {
		t.Fatal(e)
	}
	defer s.close()
	at := parseTime("2026-09-17T16:00:00.123Z")
	if _, e = s.db.Exec(`INSERT INTO facts VALUES('s','turn','r',?)`, at.UTC().Format(timeFormat)); e != nil {
		t.Fatal(e)
	}
	if _, e = s.db.Exec(`INSERT INTO calls(id,session,at,tokens,failed) VALUES('c','s',?,60,0)`, at.UTC().Format(timeFormat)); e != nil {
		t.Fatal(e)
	}
	counts, e := s.counts(context.Background(), parseTime("2026-09-17T16:01:00Z"))
	if e != nil || counts["s"].Turns != 1 || counts["s"].Calls != 1 {
		t.Fatalf("fractional boundary lost %+v %v", counts, e)
	}
}

func TestSelectionMetadataUsesLatestNodeSampleWithoutChangingCounts(t *testing.T) {
	root := t.TempDir()
	s, err := openStore(root, "node")
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	dir := filepath.Join(root, "s", ".blade", "history")
	os.MkdirAll(dir, 0700)
	now := time.Now().UTC()
	var content []byte
	for _, row := range []struct {
		offset                 int
		node, model, reasoning string
	}{{2, "node", "selected", "high"}, {1, "node", "older", "low"}, {3, "other", "foreign", "off"}} {
		line, _ := json.Marshal(map[string]any{"kind": "console_selection", "timestamp": now.Add(time.Duration(row.offset) * time.Second).Format(time.RFC3339Nano), "data": map[string]string{"node_id": row.node, "model": row.model, "reasoning_level": row.reasoning}})
		content = append(content, append(line, '\n')...)
	}
	os.WriteFile(filepath.Join(dir, "session.jsonl"), content, 0600)
	items := []Session{{ID: "s", Created: now.Format(time.RFC3339Nano)}}
	if _, gap, err := s.consume(context.Background(), items[0], 1<<20); err != nil || gap {
		t.Fatalf("consume %v %v", gap, err)
	}
	if err := s.selections(context.Background(), items); err != nil {
		t.Fatal(err)
	}
	if items[0].Model != "selected" || items[0].Reasoning != "high" {
		t.Fatalf("wrong selection %+v", items[0])
	}
	counts, err := s.counts(context.Background(), now)
	if err != nil || counts["s"].Turns != 0 || counts["s"].Files != 0 {
		t.Fatalf("metadata changed counters: %+v %v", counts, err)
	}
}

func TestLifetimeBackfillReopensOldCursorAndRetainsEstimatedTurns(t *testing.T) {
	root := t.TempDir()
	s, err := openStore(root, "node")
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().AddDate(0, 0, -90).UTC().Format(timeFormat)
	dir := filepath.Join(root, "old", ".blade", "history")
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	content := `{"kind":"run_timing","timestamp":"` + old + `","data":{"scope":"chat","run_id":"old-run","status":"completed"}}` + "\n" +
		`{"kind":"post_chat_followup","timestamp":"` + old + `","data":{"final_artifacts":[{"kind":"file","target":"/work/report.pdf"}]}}` + "\n"
	if err = os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = s.db.Exec(`DELETE FROM settings WHERE key='lifetime_v1'; INSERT INTO cursors VALUES('old',?,'',0)`, len(content)); err != nil {
		t.Fatal(err)
	}
	s.close()
	s, err = openStore(root, "node")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	item := Session{ID: "old", Created: old}
	if _, gap, err := s.consume(ctx, item, 1<<20); err != nil || gap {
		t.Fatalf("backfill: %v %v", gap, err)
	}
	if err = s.maintain(ctx, []Session{item}, time.Now()); err != nil {
		t.Fatal(err)
	}
	counts, err := s.counts(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if c := counts["old"]; c.Turns != 1 || c.Estimated != 1 || c.Files != 1 {
		t.Fatalf("lifetime counts %+v", c)
	}
	s.close()
	s, err = openStore(root, "node")
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	used, _, err := s.consume(ctx, item, 1<<20)
	if err != nil || used != 0 {
		t.Fatalf("restart replayed history: %d %v", used, err)
	}
}

func TestDecodeRateUsesMatchingSuccessfulSamples(t *testing.T) {
	s, err := openStore(t.TempDir(), "node")
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	now := time.Now().UTC()
	for _, row := range []struct {
		id, session string
		tokens, ms  any
		failed      int
	}{
		{"a", "s1", 100, 1000, 0},
		{"b", "s2", 900, 3000, 0},
		{"unknown-time", "s1", 90000, nil, 0},
		{"unknown-usage", "s1", nil, 90000, 0},
		{"failed", "s1", 90000, 100, 1},
		{"zero-span", "s1", 90000, 0, 0},
		{"zero-output", "zero", 0, 1000, 0},
		{"missing", "missing", nil, nil, 0},
	} {
		_, err = s.db.Exec(`INSERT INTO calls(id,session,at,tokens,failed,stream_duration_ms) VALUES(?,?,?,?,?,?)`, row.id, row.session, now.Format(timeFormat), row.tokens, row.failed, row.ms)
		if err != nil {
			t.Fatal(err)
		}
	}
	counts, err := s.counts(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if counts["s1"].DecodeSamples != 1 || *counts["s1"].Rate != 100 || *counts["s2"].Rate != 300 || *counts["zero"].Rate != 0 || counts["missing"].Rate != nil {
		t.Fatalf("bad sample pairing: %+v", counts)
	}
	service := &Service{snapshot: Snapshot{Items: []Session{{ID: "s1", Counts: counts["s1"]}, {ID: "s2", Counts: counts["s2"]}}}}
	view := service.View(Options{AllUsers: true, State: "all"})
	if view.Totals.Rate == nil || *view.Totals.Rate != 250 || view.Totals.DecodeSamples != 2 {
		t.Fatalf("expected duration-weighted 250, got %+v", view.Totals)
	}
}

func TestRunnerEndFactsCountOnceAndExcludeInternalRuns(t *testing.T) {
	root := t.TempDir()
	st, err := openStore(root, "node")
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	sid := "modern"
	dir := filepath.Join(root, sid, ".blade", "history")
	os.MkdirAll(dir, 0700)
	now := time.Now().UTC()
	var content []byte
	for _, x := range []struct{ run, scope, reason, status string }{{"user", "chat", "user", "completed"}, {"user", "chat", "user", "completed"}, {"internal", "internal", "user", "completed"}, {"wait", "chat", "user", "paused"}, {"answer", "chat", "ask-user-resume", "completed"}} {
		line, _ := json.Marshal(map[string]any{"kind": "run_end", "timestamp": now.Format(time.RFC3339Nano), "data": map[string]any{"node_id": "node", "run_id": x.run, "scope": x.scope, "start_reason": x.reason, "status": x.status}})
		content = append(content, line...)
		content = append(content, '\n')
	}
	os.WriteFile(filepath.Join(dir, "session.jsonl"), content, 0600)
	if _, gap, err := st.consume(context.Background(), Session{ID: sid}, 1<<20); err != nil || gap {
		t.Fatalf("consume %v %v", gap, err)
	}
	counts, err := st.counts(context.Background(), now)
	if err != nil || counts[sid].Turns != 2 {
		t.Fatalf("wrong turns %+v %v", counts, err)
	}
}

func TestOversizedRunEndKeepsCompactSummaryAcrossCursorBatches(t *testing.T) {
	root := t.TempDir()
	s, err := openStore(root, "gateway-host")
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	dir := filepath.Join(root, "s", ".blade", "history")
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	// Same canonical key order as the runner writer; output spans many budgets.
	entry := map[string]any{"kind": "run_end", "timestamp": now.Format(time.RFC3339Nano), "output": strings.Repeat("large answer ", 100000), "data": map[string]string{"timestamp": now.Format(time.RFC3339Nano), "run_id": "long", "scope": "chat", "start_reason": "user", "status": "completed"}}
	line, _ := json.Marshal(entry)
	if err = os.WriteFile(filepath.Join(dir, "session.jsonl"), append(line, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	item := Session{ID: "s"}
	for i := 0; i < 30; i++ {
		if _, _, err = s.consume(context.Background(), item, 128<<10); err != nil {
			t.Fatal(err)
		}
		if !s.pending["s"] {
			break
		}
	}
	if s.pending["s"] {
		t.Fatal("cursor did not finish")
	}
	if _, gap, err := s.consume(context.Background(), item, 128<<10); err != nil || gap {
		t.Fatalf("gap=%v err=%v", gap, err)
	}
	counts, err := s.counts(context.Background(), now)
	if err != nil || counts["s"].Turns != 1 || counts["s"].Estimated != 0 {
		t.Fatalf("counts=%+v err=%v", counts, err)
	}
}
