package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestS1RunnerStateReportsOwnedPreparationWithoutMutatingHistory(t *testing.T) {
	c, _ := finalizationFixture(t)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	appendFinalizationRun(t, c, "previous-chat", true)
	if err := c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(c.Workspace, "s1", ".blade/history/session.jsonl")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
	read := func() map[string]any {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
		var result map[string]any
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatalf("state=%d %s", response.Code, response.Body.String())
		}
		return result
	}
	state := read()
	if state["busy"] != true || state["status"] != "completed" || state["run_id"] != "previous-chat" {
		t.Fatalf("preparation lock missing or business state overwritten: %v", state)
	}
	if state["maintenance_run_id"] != nil {
		t.Fatal("ordinary lock fabricated a manual compaction run")
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if after := read(); after["busy"] != false {
		t.Fatalf("released lock remained busy: %v", after)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("state probe mutated history: %v", err)
	}
}
