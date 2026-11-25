package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	runnercontext "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type packHookExecutor struct{ calls int }

func (e *packHookExecutor) ExecuteHook(_ context.Context, command, payload string, _ time.Duration) (int, string, error) {
	e.calls++
	return 2, "pack hook executed", nil
}
func newPackPreparationStore(t *testing.T) *pack.Store {
	t.Helper()
	db, e := sql.Open("sqlite", filepath.Join(t.TempDir(), "db"))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	for _, q := range []string{`CREATE TABLE IF NOT EXISTS user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
		if _, e = db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	s, e := pack.New(db, false, "../../..")
	if e != nil {
		t.Fatal(e)
	}
	return s
}

func TestPackHooksInRunPreparation(t *testing.T) {
	s := newPackPreparationStore(t)
	_, e := s.SaveFixture(context.Background(), "alice", []byte(`{"name":"guard","version":"1","title":"检查","persona":"persona.md","hooks":{"ChatStart":[{"hooks":[{"type":"command","command":"printf guard"}]}]}}`), map[string]string{"persona.md": "Use clear business language"})
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("BLADE_SERVICE_HUB_URL", "")
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET user_id='alice' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registerRunnerHooks(mux, workspace, sessions.NewReader(db, sessions.SQLite), &users.Store{DB: db}, nil, s)
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("pack composition must request uncompressed JSON from Python")
		}
		writeSearchJSON(w, 200, map[string]any{"atoms": []any{}})
	})
	h := packPrepareHandler(upstream, s)
	var lastAtoms []serverapi.Atom
	read := func(user string) []json.RawMessage {
		t.Helper()
		w := httptest.NewRecorder()
		request := httptest.NewRequest("POST", "/internal/runner/prepare", strings.NewReader(`{"user_id":"`+user+`","section":"all"}`))
		request.Header.Set("Accept-Encoding", "gzip")
		h.ServeHTTP(w, request)
		if w.Code != 200 {
			t.Fatal(w.Body)
		}
		var v struct {
			Configs []json.RawMessage `json:"configs"`
			Atoms   []serverapi.Atom  `json:"atoms"`
		}
		if e = json.Unmarshal(w.Body.Bytes(), &v); e != nil {
			t.Fatal(e)
		}
		lastAtoms = v.Atoms
		w = httptest.NewRecorder()
		request = httptest.NewRequest("POST", "/api/internal/runner/hooks", strings.NewReader(`{"user_id":"`+user+`","session_id":"owned"}`))
		mux.ServeHTTP(w, request)
		if user != "alice" && w.Code == http.StatusForbidden {
			return nil
		}
		if w.Code != http.StatusOK {
			t.Fatal(w.Body)
		}
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return v.Configs
	}
	exec := &packHookExecutor{}
	result := hooks.New(read("alice"), exec).Run(context.Background(), hooks.Event{Name: "ChatStart"})
	if result.Decision != "deny" || exec.calls != 1 {
		t.Fatalf("hook not executed: %+v", result)
	}
	first, e := runnercontext.Project(lastAtoms, sessions.History{})
	if e != nil || len(first) != 1 {
		t.Fatal("persona did not enter ContextProjector", e)
	}
	history := sessions.History{Entries: first, ActiveBranch: first[0].ID}
	read("alice")
	unchanged, e := runnercontext.Project(lastAtoms, history)
	if e != nil || len(unchanged) != 0 {
		t.Fatal("unchanged persona was reinjected", e)
	}
	_, e = s.EnableFixture(context.Background(), "alice", "guard", false)
	if e != nil {
		t.Fatal(e)
	}
	read("alice")
	removed, e := runnercontext.Project(lastAtoms, history)
	if e != nil || len(removed) != 1 || !strings.Contains(string(removed[0].Extra["data"]), `"action":"removed"`) {
		t.Fatal("disabled persona was retained", e)
	}
	if len(read("alice")) != 0 || len(read("bob")) != 0 {
		t.Fatal("disabled/cross-user hook leaked")
	}
}

func TestPackPersonaSharedRootChildAndFrozenContinuation(t *testing.T) {
	s := newPackPreparationStore(t)
	ctx := context.Background()
	if _, err := s.SaveFixture(ctx, "alice", []byte(`{"name":"business","version":"1","title":"业务","persona":"persona.md"}`), map[string]string{"persona.md": "Use the agreed business instructions"}); err != nil {
		t.Fatal(err)
	}
	var frozen []serverapi.Atom
	isFrozen := false
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("compressed preparation response")
		}
		if r.URL.Path == "/internal/runner/child-spec" {
			writeSearchJSON(w, 200, map[string]any{"context_atoms": []serverapi.Atom{}})
			return
		}
		atoms := []serverapi.Atom{}
		if isFrozen {
			atoms = frozen
		}
		writeSearchJSON(w, 200, map[string]any{"spec": map[string]any{"session_id": "s", "user_id": "alice", "mode": "executing"}, "contexts_frozen": isFrozen, "atoms": atoms})
	})
	proxy := httptest.NewServer(packPrepareHandler(upstream, s))
	defer proxy.Close()
	client, err := serverapi.New(proxy.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	lookup := serverapi.Lookup{SessionID: "s", UserID: "alice"}
	persona := func(atoms []serverapi.Atom) serverapi.Atom {
		t.Helper()
		for _, a := range atoms {
			if a.Name == "pack_persona" {
				return a
			}
		}
		t.Fatal("pack persona missing from prepared Context")
		return serverapi.Atom{}
	}
	root, err := client.PrepareRun(ctx, lookup)
	if err != nil {
		t.Fatal(err)
	}
	child, err := client.GetChildSpec(ctx, lookup, "agent:one", "work", "")
	if err != nil {
		t.Fatal(err)
	}
	rootPersona, childPersona := persona(root.Atoms), persona(child.ContextAtoms)
	r, _ := json.Marshal(rootPersona)
	c, _ := json.Marshal(childPersona)
	if string(r) != string(c) || rootPersona.Status != "present" {
		t.Fatal("root/child persona differs", string(r), string(c))
	}
	frozen = root.Atoms
	if _, err = s.EnableFixture(ctx, "alice", "business", false); err != nil {
		t.Fatal(err)
	}
	isFrozen = true
	lookup.Resume = true
	resumed, err := client.PrepareRun(ctx, lookup)
	if err != nil {
		t.Fatal(err)
	}
	rr, _ := json.Marshal(persona(resumed.Atoms))
	if string(r) != string(rr) {
		t.Fatal("frozen business instructions were replaced", string(rr))
	}
	isFrozen = false
	lookup.Resume = false
	next, err := client.PrepareRun(ctx, lookup)
	if err != nil || persona(next.Atoms).Status != "absent" {
		t.Fatal("next run retained disabled persona", err)
	}
	child, err = client.GetChildSpec(ctx, lookup, "agent:two", "next work", "")
	if err != nil || persona(child.ContextAtoms).Status != "absent" {
		t.Fatal("new child retained disabled persona", err)
	}
}

func TestPackFrozenPersonaIsNotReplaced(t *testing.T) {
	s := newPackPreparationStore(t)
	frozen := serverapi.Atom{Name: "pack_persona", Order: 650, Status: "present", Value: &serverapi.ContextValue{Content: "Frozen instructions"}, UpdateFormat: "diff"}
	h := packPrepareHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeSearchJSON(w, 200, map[string]any{"atoms": []serverapi.Atom{frozen}, "contexts_frozen": true})
	}), s)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/internal/runner/prepare", strings.NewReader(`{"user_id":"alice","resume":true}`)))
	var out struct {
		Atoms []serverapi.Atom `json:"atoms"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Atoms) != 1 || out.Atoms[0].Status != "present" || out.Atoms[0].Value == nil || out.Atoms[0].Value.Content != "Frozen instructions" {
		t.Fatal("frozen persona replaced", w.Code, w.Body.String())
	}
}

func TestStyleHooksFollowSelectionInRunnerPreparation(t *testing.T) {
	s := newPackPreparationStore(t)
	ctx := context.Background()
	s.Styles["business"] = pack.Package{Enabled: true, Source: "builtin", Manifest: pack.Manifest{Name: "business", Title: "业务台", Kind: "style", Version: "1", Persona: "role.md", Hooks: map[string][]pack.HookRule{"ChatStart": {{Hooks: []pack.HookEntry{{Command: "printf guard"}}}}}}, Files: map[string]string{"role.md": "Use clear business language"}}
	t.Setenv("BLADE_SERVICE_HUB_URL", "")
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET user_id=CASE id WHEN 'owned' THEN 'alice' ELSE 'bob' END WHERE id IN ('owned','shared')`); err != nil {
		t.Fatal(err)
	}
	hookMux := http.NewServeMux()
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registerRunnerHooks(hookMux, workspace, sessions.NewReader(db, sessions.SQLite), &users.Store{DB: db}, nil, s)
	handler := packPrepareHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeSearchJSON(w, 200, map[string]any{"atoms": []any{}})
	}), s)
	for _, name := range []string{"business", "full", "business"} {
		if _, err := s.SelectStyle(ctx, "alice", name); err != nil {
			t.Fatal(err)
		}
		for _, user := range []string{"alice", "bob"} {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest("POST", "/internal/runner/prepare", strings.NewReader(`{"user_id":"`+user+`"}`)))
			var preparation struct {
				Configs []json.RawMessage `json:"configs"`
				Atoms   []serverapi.Atom  `json:"atoms"`
			}
			if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &preparation) != nil {
				t.Fatal(response.Code, response.Body)
			}
			sessionID := "owned"
			if user == "bob" {
				sessionID = "shared"
			}
			response = httptest.NewRecorder()
			hookMux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/hooks",
				strings.NewReader(`{"user_id":"`+user+`","session_id":"`+sessionID+`"}`)))
			if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &preparation) != nil {
				t.Fatal(response.Code, response.Body)
			}
			executor := &packHookExecutor{}
			hooks.New(preparation.Configs, executor).Run(ctx, hooks.Event{Name: "ChatStart"})
			expected := 0
			if name == "business" && user == "alice" {
				expected = 1
			}
			if executor.calls != expected {
				t.Fatal("style hook selection mismatch", name, user, executor.calls)
			}
			entries, err := runnercontext.Project(preparation.Atoms, sessions.History{})
			if err != nil || len(entries) != expected {
				t.Fatal("style persona selection mismatch", name, user, len(entries), err)
			}
		}
	}
}
