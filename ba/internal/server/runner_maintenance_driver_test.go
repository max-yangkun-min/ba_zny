package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGoMaintenanceActivationOutlivesCallerAndClosesAllUnits(t *testing.T) {
	for _, beforeStart := range []bool{false, true} {
		name := "after-start"
		if beforeStart {
			name = "before-start"
		}
		t.Run(name, func(t *testing.T) {
			started := make(chan string, 3)
			work := func(name string) func(context.Context) error {
				return func(ctx context.Context) error { started <- name; <-ctx.Done(); return ctx.Err() }
			}
			d := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: func() bool { return true }, consume: work("consume"), tick: work("tick"), finalize: work("finalize")}
			if beforeStart {
				d.Activate()
			}
			d.Start(context.Background())
			d.Activate()
			d.Activate()
			seen := map[string]bool{}
			deadline := time.NewTimer(2 * time.Second)
			defer deadline.Stop()
			for len(seen) < 3 {
				select {
				case unit := <-started:
					if seen[unit] {
						t.Fatalf("duplicate unit %s", unit)
					}
					seen[unit] = true
				case <-deadline.C:
					t.Fatal("maintenance did not start")
				}
			}
			closed := make(chan struct{})
			go func() { d.Close(); close(closed) }()
			select {
			case <-closed:
			case <-deadline.C:
				t.Fatal("Go shutdown did not cancel maintenance")
			}
		})
	}
}
func TestGoMaintenanceCanCloseBeforePythonActivation(t *testing.T) {
	d := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: func() bool { t.Error("maintenance ran before activation"); return false }}
	d.Start(context.Background())
	d.Close()
}

func TestConsumerContinuesAfterActivationHTTPReturns(t *testing.T) {
	c, writes := finalizationFixture(t)
	// Match production SQLite: the progress poll shares one connection with the
	// consumer transaction rather than racing a separate default connection.
	c.DB.SetMaxOpenConns(1)
	ctx := context.Background()
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, err := sessions.RunStartEntry("r1", json.RawMessage(`{"mode":"executing"}`))
	if err != nil {
		t.Fatal(err)
	}
	start, err = writer.Append(ctx, start)
	writer.Close()
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	driver := RegisterRunnerMaintenanceHandlers(mux, c, writes, consumer.Finalizer{Consumer: c})
	// Only event consumption is under test; maintenance semantics have their own
	// writer/lease regressions and need additional business fixture columns.
	driver.tick = func(context.Context) error { return nil }
	driver.Start(ctx)
	defer driver.Close()
	caller, cancel := context.WithCancel(ctx)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/maintenance/activate", nil).WithContext(caller))
	cancel()
	if response.Code != http.StatusOK {
		t.Fatalf("activation: %s", response.Body.String())
	}
	timeout := time.NewTimer(2 * time.Second)
	defer timeout.Stop()
	poll := time.NewTicker(10 * time.Millisecond)
	defer poll.Stop()
	for {
		var progress uint64
		err = c.DB.QueryRow(`SELECT log_seq FROM session_event_progress WHERE session_id='s1'`).Scan(&progress)
		if err == nil && progress >= start.LogSeq {
			return
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatal(err)
		}
		select {
		case <-timeout.C:
			t.Fatal("consumer stopped with the activation HTTP request")
		case <-poll.C:
		}
	}
}
