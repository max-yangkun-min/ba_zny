package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/redis/go-redis/v9"
)

func sharedTurnsFixture(t *testing.T, root string) (*HistoryHandler, *HistoryHandler) {
	t.Helper()
	shared, fresh, _ := streamTurnsFixture(t, root)
	return shared, fresh
}

func streamTurnsFixture(t *testing.T, root string) (*HistoryHandler, *HistoryHandler, *socketiogateway.Gateway) {
	t.Helper()
	mini := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	opts := &redis.Options{Addr: mini.Addr()}
	gateway, err := socketiogateway.New(ctx, opts, []string{"http://unused"}, []byte("fixture"), func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "owner"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: id}}
	}, func(context.Context, string, string) (string, error) { return "owner", nil }, opts)
	t.Cleanup(func() { cancel(); gateway.Close() })
	factory, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := NewHistoryHandler(NewFileHistoryLoader(root), factory)
	fresh, _ := NewHistoryHandler(NewFileHistoryLoader(root), factory)
	shared.useStreamTurns(gateway)
	return shared, fresh, gateway
}

func readTurnsForTest(h *HistoryHandler, query string, owner bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "/api/sessions/s1/turns"+query, nil)
	r.SetPathValue("session_id", "s1")
	user := "viewer"
	if owner {
		user = "owner"
	}
	r = r.WithContext(auth.WithUserIdentityForTest(r.Context(), user, "owner"))
	w := httptest.NewRecorder()
	h.Turns(w, r)
	return w
}

func TestSharedTurnsMatchesFreshAcrossAppendRewindReplacementAndScopes(t *testing.T) {
	original := `{"kind":"context","id":"ctx","log_seq":1,"source":{"kind":"application-text","key":"private"},"data":{"contribution_name":"private","full_content":"private-value"},"message":{"role":"user","content":"private-value"}}
{"kind":"message","id":"u1","parent_id":"ctx","log_seq":2,"message":{"role":"user","content":"one"}}
{"kind":"message","id":"a1","parent_id":"u1","log_seq":3,"message":{"role":"assistant","content":"first"}}
{"kind":"message","id":"u2","parent_id":"a1","log_seq":4,"message":{"role":"user","content":"two"}}
{"kind":"message","id":"a2","parent_id":"u2","log_seq":5,"message":{"role":"assistant","content":"second"}}
`
	root, path := replayFile(t, original)
	shared, fresh := sharedTurnsFixture(t, root)
	compare := func() {
		t.Helper()
		for _, owner := range []bool{true, false, true} {
			for _, query := range []string{"?limit=1", "?limit=100", "?limit=1&before=u2", "?from_entry_id=a1", "?from_entry_id=missing"} {
				got, want := readTurnsForTest(shared, query, owner), readTurnsForTest(fresh, query, owner)
				var a, b any
				_ = json.Unmarshal(got.Body.Bytes(), &a)
				_ = json.Unmarshal(want.Body.Bytes(), &b)
				aj, _ := json.Marshal(a)
				bj, _ := json.Marshal(b)
				if got.Code != want.Code || string(aj) != string(bj) {
					t.Fatalf("owner=%v %s shared=%d %s fresh=%d %s", owner, query, got.Code, aj, want.Code, bj)
				}
				if !owner && strings.Contains(string(aj), "private-value") {
					t.Fatal("shared scope leaked private Context")
				}
			}
		}
	}
	compare() // cold, then warm scopes; encoded pages own their entire content.
	appendRecords := func(data string) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(data)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	appendRecords(`{"kind":"message","id":"u3","parent_id":"a2","log_seq":6,"message":{"role":"user","content":"three"}}
{"kind":"message","id":"a3","parent_id":"u3","log_seq":7,"message":{"role":"assistant","content":"third"}}
`)
	compare()
	appendRecords("{\"kind\":\"rewind_marker\",\"target_id\":\"u1\",\"log_seq\":8}\n")
	compare()
	if err := os.WriteFile(path+".next", []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".next", path); err != nil {
		t.Fatal(err)
	}
	compare()
	// Actual concurrent requests must use the actor's separate owner/viewer scopes.
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(owner bool) {
			defer wg.Done()
			w := readTurnsForTest(shared, "?limit=100", owner)
			if w.Code != 200 || (!owner && strings.Contains(w.Body.String(), "private-value")) {
				t.Errorf("owner=%v response=%d %s", owner, w.Code, w.Body.String())
			}
		}(i%2 == 0)
	}
	wg.Wait()
}

func TestSharedTurnsReadsIndependentExternalAndChildChanges(t *testing.T) {
	root, path := replayFile(t, `{"kind":"message","id":"root","log_seq":1,"message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}
{"kind":"message","id":"tool","parent_id":"root","log_seq":2,"message":{"role":"tool","tool_call_id":"fork-1","content":"__FILE__:result.txt"}}
`)
	folder := filepath.Dir(path)
	if err := os.MkdirAll(filepath.Join(folder, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	external := filepath.Join(folder, "tool-results", "result.txt")
	if err := os.WriteFile(external, []byte("external-first"), 0600); err != nil {
		t.Fatal(err)
	}
	shared, fresh := sharedTurnsFixture(t, root)
	compare := func() {
		t.Helper()
		got, want := readTurnsForTest(shared, "?limit=100", true), readTurnsForTest(fresh, "?limit=100", true)
		if got.Code != want.Code || got.Body.String() != strings.TrimSuffix(want.Body.String(), "\n") {
			t.Fatalf("shared=%d %s fresh=%d %s", got.Code, got.Body.String(), want.Code, want.Body.String())
		}
	}
	compare()
	if err := os.WriteFile(external, []byte("external-next"), 0600); err != nil {
		t.Fatal(err)
	}
	compare()
	child := filepath.Join(folder, "subagents", "agent-child.jsonl")
	if err := os.MkdirAll(filepath.Dir(child), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(child, []byte("{\"kind\":\"message\",\"id\":\"child\",\"loop_name\":\"agent:child\",\"message\":{\"role\":\"assistant\",\"content\":\"child result\"}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	want := readTurnsForTest(fresh, "?limit=100", true)
	expected := strings.TrimSuffix(want.Body.String(), "\n")
	if want.Code != 200 || !strings.Contains(expected, "external-next") || !strings.Contains(expected, "child result") {
		t.Fatalf("fixture did not project both dependencies: %d %s", want.Code, expected)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Go(func() {
			<-start
			got := readTurnsForTest(shared, "?limit=100", true)
			if got.Code != 200 || got.Body.String() != expected {
				t.Errorf("concurrent cold turns: %d %s", got.Code, got.Body.String())
			}
		})
	}
	close(start)
	wg.Wait()

	compare()
	if err := os.WriteFile(child, []byte("{\"kind\":\"message\",\"id\":\"child\",\"loop_name\":\"agent:child\",\"message\":{\"role\":\"assistant\",\"content\":\"child update\"}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	compare()
	// A fresh dependency failure must not serve a formerly successful page.
	if err := os.Remove(external); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(external, 0700); err != nil {
		t.Fatal(err)
	}
	w := readTurnsForTest(shared, "", true)
	if w.Code == 200 {
		t.Fatal("external read failure returned cached success")
	}
}

func TestSharedTurnsCursorRetainsWriterHighWaterAndOpenStep(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"session_header","id":"s1","log_seq":1}
{"kind":"message","id":"u1","log_seq":2,"message":{"role":"user","content":"one"}}
{"kind":"run_end","run_id":"r1","status":"completed","log_seq":3}
`)
	shared, fresh := sharedTurnsFixture(t, root)
	cursor := func(query string) HistoryLogCursor {
		t.Helper()
		got, want := readTurnsForTest(shared, query, true), readTurnsForTest(fresh, query, true)
		if got.Code != 200 || strings.TrimSpace(got.Body.String()) != strings.TrimSpace(want.Body.String()) {
			t.Fatalf("shared %d %s fresh %d %s", got.Code, got.Body.String(), want.Code, want.Body.String())
		}
		var page SessionTurnsPage
		if err := json.Unmarshal(got.Body.Bytes(), &page); err != nil || page.LogCursor == nil {
			t.Fatal(page, err)
		}
		return *page.LogCursor
	}
	if c := cursor("?limit=1"); c.AfterLogSeq != 2 || c.Epoch != 0 {
		t.Fatal(c)
	}
	writer, err := sessions.OpenWriter(root, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err = writer.Append(context.Background(), sessions.Entry{Kind: "step_start", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"r2"`)}}); err != nil {
		t.Fatal(err)
	}
	if c := cursor("?limit=100"); c.AfterLogSeq != 2 {
		t.Fatal("cursor skipped an open step", c)
	}
	truncated, err := writer.TruncateTo(context.Background(), "u1")
	if err != nil {
		t.Fatal(err)
	}
	c := cursor("?limit=1")
	if c.AfterLogSeq >= 3 || truncated.LogSeq <= 4 || c.Epoch != 0 {
		t.Fatal(c, truncated)
	}
	// Reset's real implementation imports a fresh header into the held writer.
	if err := writer.ClearContents(true); err != nil {
		t.Fatal(err)
	}
	imported, err := writer.ImportHistory(context.Background(), []byte("{\"kind\":\"session_header\",\"id\":\"s1\",\"log_seq\":1}\n{\"kind\":\"message\",\"id\":\"new\",\"log_seq\":2,\"message\":{\"role\":\"user\",\"content\":\"new\"}}\n"), nil)
	if err != nil {
		t.Fatal(err)
	}
	reset := cursor("?limit=1")
	if reset.AfterLogSeq != imported.LogSeq || reset.AfterLogSeq <= truncated.LogSeq || reset.Epoch <= c.Epoch {
		t.Fatal(reset, c, imported)
	}
	if _, err = writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "after-reset", ParentID: "new", Message: json.RawMessage(`{"role":"assistant","content":"continues"}`)}); err != nil {
		t.Fatal(err)
	}
	if after := cursor("?from_entry_id=new"); after != reset {
		t.Fatal("an unsealed append advanced the cursor", after, reset)
	}
}

func TestSharedTurnsExternalFallbackReleasesActorBeforeProjecting(t *testing.T) {
	root, path := replayFile(t, `{"kind":"message","id":"root","log_seq":1,"message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}
{"kind":"message","id":"tool","parent_id":"root","log_seq":2,"message":{"role":"tool","tool_call_id":"fork-1","content":"__FILE__:result.txt"}}
`)
	folder := filepath.Dir(path)
	if err := os.MkdirAll(filepath.Join(folder, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "tool-results", "result.txt"), []byte("external-body"), 0600); err != nil {
		t.Fatal(err)
	}

	mini := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	opts := &redis.Options{Addr: mini.Addr()}
	gateway, err := socketiogateway.New(ctx, opts, []string{"http://unused"}, []byte("fixture"), func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "owner"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: id}}
	}, func(context.Context, string, string) (string, error) { return "owner", nil }, opts)
	t.Cleanup(func() { cancel(); gateway.Close() })

	projecting := make(chan struct{}, 1)
	releaseProject := make(chan struct{})
	factory, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		select {
		case projecting <- struct{}{}:
		default:
		}
		<-releaseProject
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := NewHistoryHandler(NewFileHistoryLoader(root), factory)
	shared.useStreamTurns(gateway)

	if _, err := gateway.QuerySession(ctx, "s1", func(runnerstream.Source) (any, bool, error) {
		return nil, false, nil
	}); err != nil {
		t.Fatal(err)
	}

	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- readTurnsForTest(shared, "?limit=100", true)
	}()

	<-projecting
	actorResult := make(chan error, 1)
	go func() {
		_, err := gateway.QuerySession(context.Background(), "s1", func(runnerstream.Source) (any, bool, error) {
			return "ok", false, nil
		})
		actorResult <- err
	}()
	select {
	case err := <-actorResult:
		if err != nil {
			t.Fatalf("actor query failed: %v", err)
		}
	default:
		// Give the goroutine a brief scheduling window while projection is still blocked.
		select {
		case err := <-actorResult:
			if err != nil {
				t.Fatalf("actor query failed: %v", err)
			}
		case <-ctx.Done():
		}
	}
	close(releaseProject)
	if w := <-done; w.Code != 200 || !strings.Contains(w.Body.String(), "external-body") {
		t.Fatalf("unexpected response: %d %s", w.Code, w.Body.String())
	}
}

func TestColdTurnsDoesNotCreateStreamActor(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"message","id":"u","log_seq":1,"message":{"role":"user","content":"hello"}}`+"\n")
	shared, _, gateway := streamTurnsFixture(t, root)
	for i := 0; i < 3; i++ {
		if got := readTurnsForTest(shared, "", true); got.Code != 200 {
			t.Fatalf("turns: %d %s", got.Code, got.Body)
		}
	}
	ctx := context.Background()
	source := func(s runnerstream.Source) (any, bool, error) { return s, false, nil }
	if _, found, err := gateway.QueryExistingSession(ctx, "s1", source); found || err != nil {
		t.Fatalf("cold turns left an actor: found=%v err=%v", found, err)
	}
	actor, err := gateway.QuerySession(ctx, "s1", source)
	if err != nil {
		t.Fatal(err)
	}
	if got := readTurnsForTest(shared, "", true); got.Code != 200 {
		t.Fatalf("turns: %d %s", got.Code, got.Body)
	}
	got, found, err := gateway.QueryExistingSession(ctx, "s1", func(s runnerstream.Source) (any, bool, error) {
		return s == actor && s.(*runnerStreamSource).reader.projections[readerScope{true, false}] != nil, false, nil
	})
	if err != nil || !found || got != true {
		t.Fatalf("warm turns did not reuse actor projection: %v %v %v", got, found, err)
	}
}
