package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// RegisterRunnerMaintenanceHandlers retains one maintenance instance, including
// the two-minute orphan observations, across HTTP and service-owned ticks.
func RegisterRunnerMaintenanceHandlers(mux *http.ServeMux, c consumer.Consumer, writes runner.HistoryWrites, finalizer consumer.Finalizer) *RunnerMaintenanceDriver {
	maintenance := &RunnerMaintenance{Consumer: c, Writes: writes}
	var maintenanceMu sync.Mutex
	register := func(name string, work func(context.Context) error) {
		mux.HandleFunc("POST /api/internal/runner/maintenance/"+name, func(w http.ResponseWriter, r *http.Request) {
			if err := work(r.Context()); err != nil {
				writeRunnerError(w, err)
				return
			}
			writeHistoryJSON(w, http.StatusOK, map[string]any{"ok": true})
		})
	}
	var ready atomic.Bool
	driver := &RunnerMaintenanceDriver{activated: make(chan struct{}), ready: ready.Load, consume: func(ctx context.Context) error { return c.Run(ctx, writes.Queue) }, finalize: finalizer.Drain}

	prepareSchema := func(ctx context.Context, reset bool) error {
		// HTTP workers may reach prepare_once's timeout fallback together.
		// Reuse the maintenance lock: PostgreSQL catalog creation is not
		// concurrent-safe merely because the DDL says IF NOT EXISTS.
		maintenanceMu.Lock()
		defer maintenanceMu.Unlock()
		if reset {
			ready.Store(false)
		}
		return c.EnsureSchema(ctx)
	}
	register("prepare", func(ctx context.Context) error { return prepareSchema(ctx, true) })
	// A late HTTP fallback prepares only DDL, never resets daemon recovery.
	register("prepare-schema", func(ctx context.Context) error { return prepareSchema(ctx, false) })
	register("activate", func(context.Context) error { ready.Store(true); driver.Activate(); return nil })
	mux.HandleFunc("POST /api/internal/runner/maintenance/status", func(w http.ResponseWriter, r *http.Request) {
		writeHistoryJSON(w, http.StatusOK, map[string]any{"ready": ready.Load()})
	})
	mux.HandleFunc("POST /api/internal/runner/maintenance/consume-session", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		if err := c.Consume(r.Context(), request.SessionID); err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	register("reconcile", func(ctx context.Context) error {
		if err := c.Reconcile(ctx); err != nil {
			return err
		}
		return interruptIdleReplays(ctx, c)
	})
	register("consume", func(ctx context.Context) error { return c.Run(ctx, writes.Queue) })
	register("finalize", finalizer.Drain)
	driver.tick = func(ctx context.Context) error {
		maintenanceMu.Lock()
		defer maintenanceMu.Unlock()
		// A tick queued before prepare must not reopen readiness during recovery.
		if !ready.Load() {
			return nil
		}
		drainErr := maintenance.DrainIdle(ctx)
		_, orphanErr := maintenance.DetectOrphans(ctx, time.Now())
		return errors.Join(drainErr, orphanErr)
	}
	register("tick", driver.tick)
	register("recover-answers", func(ctx context.Context) error {
		rows, err := c.DB.QueryContext(ctx, `SELECT s.id,s.user_id FROM sessions s LEFT JOIN session_runtime r ON r.session_id=s.id WHERE r.runtime_type IS NULL OR r.runtime_type<>'native'`)
		if err != nil {
			return err
		}
		type item struct{ sid, uid string }
		var pending []item
		for rows.Next() {
			var value item
			if err = rows.Scan(&value.sid, &value.uid); err != nil {
				rows.Close()
				return err
			}
			pending = append(pending, value)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		var work errgroup.Group
		work.SetLimit(8)
		failures := make([]error, len(pending))
		for i, value := range pending {
			work.Go(func() error {
				_, err := RecoverRunnerAnswer(ctx, writes.Workspace, writes.Queue, value.sid, value.uid)
				if err != nil && !errors.Is(err, os.ErrNotExist) {
					failures[i] = err
				}
				return nil
			})
		}
		_ = work.Wait()
		return errors.Join(failures...)
	})
	return driver
}
