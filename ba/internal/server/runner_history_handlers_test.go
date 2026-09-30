package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

type maintenanceQueryFunc func(context.Context, any, any) error

func (f maintenanceQueryFunc) SessionMaintenance(ctx context.Context, in, out any) error {
	return f(ctx, in, out)
}

func TestRunnerDeleteKeepsLockThroughCallbackCancellation(t *testing.T) {
	c, writes := finalizationFixture(t)
	writer, err := writes.Open(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "m1", Message: json.RawMessage(`{"role":"user","content":"hello"}`)})
	if err != nil {
		t.Fatal(err)
	}
	writer.Close()
	path := filepath.Join(c.Workspace, "s1", ".blade", "history", ".session.jsonl.lock")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		close(entered)
		<-release
		if ctx.Err() != nil {
			return ctx.Err()
		}
		raw := []byte(`{"deleted":true}`)
		return json.Unmarshal(raw, out)
	})
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, query)
	ctx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/delete", bytes.NewBufferString(`{"session_id":"s1"}`)).WithContext(ctx)
	response := httptest.NewRecorder()
	go func() { defer close(done); mux.ServeHTTP(response, request) }()
	<-entered
	cancel()
	if guard, err := sessions.TryHistoryGuard(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
		if guard != nil {
			guard.Close()
		}
		t.Fatalf("operation released lock: %v", err)
	}
	close(release)
	<-done
	if response.Code != 200 {
		t.Fatalf("delete: %d %s", response.Code, response.Body.String())
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("sidecar inode changed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(path), "session.jsonl")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("history not removed: %v", err)
	}
}

func TestRunnerImportAssetsAndResetUseOwnedWriter(t *testing.T) {
	c, writes := finalizationFixture(t)
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error { return json.Unmarshal([]byte(`{}`), out) })
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, query)
	history := base64.StdEncoding.EncodeToString([]byte("{\"kind\":\"session_header\",\"id\":\"s1\"}\n"))
	input := map[string]any{"session_id": "s1", "history": history, "assets": map[string]string{"tool-results/payload.txt": base64.StdEncoding.EncodeToString([]byte("payload"))}}
	raw, _ := json.Marshal(input)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/import", bytes.NewReader(raw)))
	if response.Code != 200 {
		t.Fatalf("import: %d %s", response.Code, response.Body.String())
	}
	root := filepath.Join(c.Workspace, "s1", ".blade", "history")
	if body, err := os.ReadFile(filepath.Join(root, "tool-results", "payload.txt")); err != nil || string(body) != "payload" {
		t.Fatalf("asset: %s %v", body, err)
	}
	response = httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/reset", bytes.NewBufferString(`{"session_id":"s1","header":{"kind":"session_header","id":"s1"},"clear_skills":true}`)))
	if response.Code != 200 {
		t.Fatalf("reset: %d %s", response.Code, response.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, "tool-results")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("reset left assets: %v", err)
	}
}

func TestDestructiveMaintenanceCancelsManualCompactionTicket(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	appendFinalizationRun(t, c, "previous-chat", true)
	if err := writes.Queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "u", RunID: "manual", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := writes.Queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	handle, err := writes.Queue.StartClaim(ctx, c.Workspace, "runner", 1, claims[0], json.RawMessage(`{"start_reason":"manual-compaction"}`))
	if err != nil {
		t.Fatal(err)
	}
	stopped := make(chan struct{})
	done := make(chan error, 1)
	go func() { handle.WatchStop(ctx, "manual", func() bool { return true }, func() { close(stopped) }) }()
	go func() {
		select {
		case <-stopped:
			done <- handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "interrupted", FinishReason: "user_cancel", CompactionRun: true})
		case <-ctx.Done():
			done <- ctx.Err()
		}
	}()
	writer, err := openRunnerMaintenanceWriter(ctx, writes, "s1", true)
	if err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	commands, err := writes.Queue.ReadCommandsAfter(ctx, "s1", "0")
	if err != nil {
		t.Fatal(err)
	}
	if len(commands) != 1 || string(commands[0].Command.Payload) != `{"run_id":"manual"}` {
		t.Fatalf("cancel targeted another run: %+v", commands)
	}
	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if control := sessions.ActiveBusinessRun(history); control == nil || sessions.BusinessRunStatus(*control) != "completed" {
		t.Fatalf("maintenance invented business interruption: %+v", control)
	}
}

func TestRunnerPurgeRechecksMissingSessionUnderHeldLock(t *testing.T) {
	c, writes := finalizationFixture(t)
	if _, err := c.DB.Exec("DELETE FROM sessions WHERE id='s1'"); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(c.Workspace, "s1")
	if err := os.RemoveAll(filepath.Join(root, "workspace")); err != nil {
		t.Fatal(err)
	}
	history := filepath.Join(root, ".blade", "history")
	if err := os.WriteFile(filepath.Join(history, "session.jsonl"), []byte("corrupt old log"), 0600); err != nil {
		t.Fatal(err)
	}
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		// Simulate a row appearing after the handler's precheck. The retained
		// callback rechecks ownership before any cleanup while the lock is held.
		if writer, err := sessions.OpenPurgeWriter(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
			if writer != nil {
				writer.Close()
			}
			t.Fatalf("callback outside writer: %v", err)
		}
		if _, err := c.DB.Exec("INSERT INTO sessions(id,status) VALUES('s1','created')"); err != nil {
			t.Fatal(err)
		}
		var found string
		if err := c.DB.QueryRow("SELECT id FROM sessions WHERE id='s1'").Scan(&found); err != nil {
			t.Fatal(err)
		}
		return errors.New("Session must be deleted before purge")
	})
	mux := http.NewServeMux()
	RegisterRunnerHistoryHandlers(mux, writes, c, query)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/purge", bytes.NewBufferString(`{"session_id":"s1"}`)))
	if response.Code == 200 {
		t.Fatal("purge accepted newly indexed session")
	}
	raw, err := os.ReadFile(filepath.Join(history, "session.jsonl"))
	if err != nil || string(raw) != "corrupt old log" {
		t.Fatalf("failed callback modified history: %q %v", raw, err)
	}
}
