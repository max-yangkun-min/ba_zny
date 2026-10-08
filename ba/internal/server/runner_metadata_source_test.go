package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

func TestMetadataSharesRawProjectionHistory(t *testing.T) {
	root, path := replayFile(t, `{"kind":"message","log_seq":1,"id":"u","message":{"role":"user","content":"work"}}
{"kind":"message","log_seq":2,"id":"tool","parent_id":"u","message":{"role":"tool","content":"__FILE__:r.txt"}}
`)
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	ctx := context.Background()
	check := func() {
		t.Helper()
		got, _, err := s.RootMetadata()
		want, fullErr := sessions.ReadRootMetadataAt(root, "s1")
		if err != nil || fullErr != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("metadata mismatch: %v %v", err, fullErr)
		}
	}
	// Missing files remain placeholders. An unsafe result path can fail a
	// projection while state continues to read raw metadata.
	check()
	d := filepath.Join(filepath.Dir(path), "tool-results")
	if err := os.MkdirAll(d, 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(d, "r.txt")); err != nil {
		t.Skip("symlink unavailable", err)
	}
	check()
	if _, err := s.Read(ctx, 0, runnerstream.Scope{}); err == nil {
		t.Fatal("unsafe tool result unexpectedly materialized")
	}
	check()
	if err := os.Remove(filepath.Join(d, "r.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "r.txt"), []byte("visible result"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(ctx, 0, runnerstream.Scope{}); err != nil {
		t.Fatal(err)
	}
	check()
	var message map[string]any
	if err := json.Unmarshal(s.reader.entries[1].Message, &message); err != nil {
		t.Fatal(err)
	}
	if message["content"] != "__FILE__:r.txt" {
		t.Fatal("projection mutated shared raw records")
	}
	old := s.reader.projections[readerScope{}].reducer
	data := `{"kind":"message","log_seq":10,"id":"new","message":{"role":"user","content":"new branch"}}` + "\n"
	if err := os.WriteFile(path+".new", []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	_, rebuilt, err := s.RootMetadata()
	if err != nil || !rebuilt || len(s.cache) != 0 {
		t.Fatal("metadata failed to invalidate shared projection", rebuilt, err)
	}
	check()
	if _, err := s.Read(ctx, 0, runnerstream.Scope{}); err != nil {
		t.Fatal(err)
	}
	if old == s.reader.projections[readerScope{}].reducer {
		t.Fatal("rewrite reused old projection")
	}
}

func TestRunnerStateBeforeHistoryPreparation(t *testing.T) {
	c, writes := finalizationFixture(t)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(c.Workspace, "s1", ".blade", "history")); err != nil {
		t.Fatal(err)
	}
	source := &runnerStreamSource{reader: RunnerLogReader{Workspace: c.Workspace, SessionID: "s1"}}
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, func(context.Context, string) (sessions.History, error) {
		h, _, err := source.RootMetadata()
		return h, err
	}, c.DB, c.Postgres)
	read := func(wantBusy bool) {
		t.Helper()
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
		var state struct {
			Status string `json:"status"`
			Busy   bool   `json:"busy"`
		}
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &state) != nil || state.Status != "created" || state.Busy != wantBusy {
			t.Fatalf("creation window: %d %s", response.Code, response.Body.String())
		}
	}
	read(false)
	// An existing empty history with its writer lock must still report busy.
	if err := os.MkdirAll(filepath.Join(c.Workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	read(true)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	read(false)
}
