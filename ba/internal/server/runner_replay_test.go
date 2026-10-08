package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestReplayCallbackWritesThroughSameHeldWriter(t *testing.T) {
	c, writes := finalizationFixture(t)
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		_, err := writes.Submit(ctx, "s1", "replay-record", "AppendRecord", runner.HistoryWrite{Record: sessions.Entry{Kind: "message", ID: "replayed", Message: json.RawMessage(`{"role":"assistant","content":"playback"}`)}})
		if err != nil {
			return err
		}
		record, err := awaitHistoryWrite(ctx, writes, "s1", "replay-record")
		if err != nil {
			return err
		}
		if record.ID != "replayed" {
			return errors.New("missing receipt")
		}
		return json.Unmarshal([]byte(`{"replay_state":{"status":"autonomous"}}`), out)
	})
	mux := http.NewServeMux()
	RegisterRunnerReplayHandlers(mux, writes, query, c)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/replay", bytes.NewBufferString(`{"session_id":"s1","message":"hello"}`)))
	if response.Code != 200 {
		t.Fatalf("replay: %d %s", response.Code, response.Body.String())
	}
	guard, err := sessions.TryHistoryGuard(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	guard.Close()
	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	if err != nil || len(history.Entries) != 1 || history.Entries[0].Kind != "message" {
		t.Fatalf("replay invented runner controls: %+v %v", history.Entries, err)
	}
}

func TestReplayDisconnectWaitsForStoppedCallbackBeforeUnlock(t *testing.T) {
	c, writes := finalizationFixture(t)
	entered, stopAsked, finish, done := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		raw, _ := json.Marshal(in)
		var request struct{ Operation string }
		json.Unmarshal(raw, &request)
		if request.Operation == "replay-stop" {
			close(stopAsked)
			<-finish
			return json.Unmarshal([]byte(`{"stopped":true}`), out)
		}
		close(entered)
		<-finish
		return json.Unmarshal([]byte(`{"interrupted":true}`), out)
	})
	mux := http.NewServeMux()
	RegisterRunnerReplayHandlers(mux, writes, query, c)
	ctx, cancel := context.WithCancel(context.Background())
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/replay", bytes.NewBufferString(`{"session_id":"s1","message":"hello"}`)).WithContext(ctx)
	go func() { defer close(done); mux.ServeHTTP(response, request) }()
	<-entered
	cancel()
	<-stopAsked
	if guard, err := sessions.TryHistoryGuard(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
		if guard != nil {
			guard.Close()
		}
		t.Fatalf("released before stopped: %v", err)
	}
	close(finish)
	<-done
	guard, err := sessions.TryHistoryGuard(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	guard.Close()
	if !bytes.Contains(response.Body.Bytes(), []byte(`"interrupted":true`)) {
		t.Fatalf("invented success: %s", response.Body.String())
	}
}

func TestReplayStateStartingAndStartupRecovery(t *testing.T) {
	for _, scenario := range []string{"idle_crash", "owned_replay", "ordinary_run"} {
		t.Run(scenario, func(t *testing.T) {
			c, _ := finalizationFixture(t)
			ctx := context.Background()
			if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
				t.Fatal(err)
			}
			appendFinalizationRun(t, c, "old", true)
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`UPDATE sessions SET status='running',replay_state='{"status":"replay","source_session_id":"source"}' WHERE id='s1'`); err != nil {
				t.Fatal(err)
			}
			var owned *sessions.Writer
			if scenario != "idle_crash" {
				var err error
				owned, err = sessions.OpenWriter(c.Workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer owned.Close()
				if scenario == "ordinary_run" {
					if _, err := c.DB.Exec(`UPDATE sessions SET replay_state='{"status":"autonomous","source_session_id":"source"}' WHERE id='s1'`); err != nil {
						t.Fatal(err)
					}
					start, _ := sessions.RunStartEntry("new", json.RawMessage(`{"branch_tip":"old-assistant"}`))
					if _, err = owned.Append(ctx, start); err != nil {
						t.Fatal(err)
					}
					if _, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "new-input", ParentID: "old-assistant", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"ordinary after replay"}`)}); err != nil {
						t.Fatal(err)
					}
				}
			}
			mux := http.NewServeMux()
			registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
			var state struct {
				RunID  string `json:"run_id"`
				Status string `json:"status"`
				Source string `json:"source"`
			}
			if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &state) != nil {
				t.Fatalf("state: %s", response.Body.String())
			}
			if scenario == "ordinary_run" {
				if state.Source != "runner" || state.RunID != "new" {
					t.Fatalf("replay metadata overrode ordinary run: %+v", state)
				}
			} else if state.Source != "replay" || state.RunID != "replay" || state.Status != "running" {
				t.Fatalf("first replay message window: %+v", state)
			}
			if err := interruptIdleReplays(ctx, c); err != nil {
				t.Fatal(err)
			}
			var status string
			if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil {
				t.Fatal(err)
			}
			want := "running"
			if scenario == "idle_crash" {
				want = "interrupted"
			}
			if status != want {
				t.Fatalf("status=%s want=%s", status, want)
			}
			if scenario == "ordinary_run" {
				owned.Close()
				if err := interruptIdleReplays(ctx, c); err != nil {
					t.Fatal(err)
				}
				if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "running" {
					t.Fatalf("ordinary orphan bypassed two-minute runner recovery: %s %v", status, err)
				}
			}
		})
	}
}

func TestManualCompactionStateKeepsBusinessStatusAndSeparateTicket(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	appendFinalizationRun(t, c, "chat", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	start, _ := sessions.RunStartEntry("manual", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	if _, err = writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
	read := func() map[string]any {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
		var result map[string]any
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatalf("state=%s", response.Body.String())
		}
		return result
	}
	result := read()
	if result["status"] != "completed" || result["run_id"] != "chat" || result["maintenance_run_id"] != "manual" {
		t.Fatalf("maintenance overwrote business state: %v", result)
	}
	end, _ := sessions.RunEndEntry("manual", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	if _, err = writer.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	result = read()
	if result["maintenance_run_id"] != nil || result["run_id"] != "chat" {
		t.Fatalf("completed maintenance ticket remained active: %v", result)
	}
}

func TestReplayStopBeforeTaskRegistrationRetriesUnderSameWriter(t *testing.T) {
	c, writes := finalizationFixture(t)
	entered, allowRegistration, registered, earlyStop, stopped, done := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	var earlyOnce, stopOnce sync.Once
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		raw, _ := json.Marshal(in)
		var request struct{ Operation string }
		_ = json.Unmarshal(raw, &request)
		if request.Operation == "replay-stop" {
			select {
			case <-registered:
				stopOnce.Do(func() { close(stopped) })
				return json.Unmarshal([]byte(`{"stopped":true}`), out)
			default:
				earlyOnce.Do(func() { close(earlyStop) })
				return json.Unmarshal([]byte(`{"stopped":false}`), out)
			}
		}
		close(entered)
		<-allowRegistration
		close(registered)
		<-stopped
		return json.Unmarshal([]byte(`{"interrupted":true}`), out)
	})
	mux := http.NewServeMux()
	RegisterRunnerReplayHandlers(mux, writes, query, c)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	response := httptest.NewRecorder()
	request := httptest.NewRequest("POST", "/api/internal/runner/history/replay", bytes.NewBufferString(`{"session_id":"s1"}`)).WithContext(ctx)
	go func() { defer close(done); mux.ServeHTTP(response, request) }()
	<-entered
	cancel()
	<-earlyStop
	if guard, err := sessions.TryHistoryGuard(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
		if guard != nil {
			guard.Close()
		}
		t.Fatalf("early stop released writer: %v", err)
	}
	close(allowRegistration)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("early false stop was not retried")
	}
	if response.Code != 200 || !bytes.Contains(response.Body.Bytes(), []byte(`"interrupted":true`)) {
		t.Fatalf("replay falsely succeeded: %s", response.Body.String())
	}
}

func TestReplayCallbackCompletionJoinsOutstandingStopBeforeUnlock(t *testing.T) {
	c, writes := finalizationFixture(t)
	entered, stopEntered, finishCallback, callbackReturned, finishStop, done := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	query := maintenanceQueryFunc(func(ctx context.Context, in, out any) error {
		raw, _ := json.Marshal(in)
		var request struct{ Operation string }
		_ = json.Unmarshal(raw, &request)
		if request.Operation == "replay-stop" {
			close(stopEntered)
			<-finishStop
			return json.Unmarshal([]byte(`{"stopped":true}`), out)
		}
		close(entered)
		<-finishCallback
		defer close(callbackReturned)
		return json.Unmarshal([]byte(`{"interrupted":true}`), out)
	})
	mux := http.NewServeMux()
	RegisterRunnerReplayHandlers(mux, writes, query, c)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	response := httptest.NewRecorder()
	request := httptest.NewRequest("POST", "/api/internal/runner/history/replay", bytes.NewBufferString(`{"session_id":"s1"}`)).WithContext(ctx)
	go func() { defer close(done); mux.ServeHTTP(response, request) }()
	<-entered
	cancel()
	<-stopEntered
	close(finishCallback)
	<-callbackReturned
	select {
	case <-done:
		t.Fatal("callback completion abandoned the in-flight session stop")
	case <-time.After(50 * time.Millisecond):
	}
	if guard, err := sessions.TryHistoryGuard(c.Workspace, "s1"); !errors.Is(err, sessions.ErrHistoryBusy) {
		if guard != nil {
			guard.Close()
		}
		t.Fatalf("late stop can reach next holder: %v", err)
	}
	close(finishStop)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("joined stop did not release holder")
	}
	guard, err := sessions.TryHistoryGuard(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	guard.Close()
}
