package server

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// RegisterRunnerMaintenanceHandlers retains one maintenance instance, including
// successful recovery sends and orphan observations, across HTTP and service-owned ticks.
func RegisterRunnerMaintenanceHandlers(mux *http.ServeMux, c consumer.Consumer, writes runner.HistoryWrites, finalizer *consumer.Finalizer) *RunnerMaintenanceDriver {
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
		maintenanceMu.Lock()
		defer maintenanceMu.Unlock()
		if reset {
			ready.Store(false)
		}
		return c.EnsureSchema(ctx)
	}
	register("prepare", func(ctx context.Context) error { return prepareSchema(ctx, true) })
	register("prepare-schema", func(ctx context.Context) error { return prepareSchema(ctx, false) })
	register("activate", func(context.Context) error { ready.Store(true); driver.Activate(); return nil })
	mux.HandleFunc("POST /api/internal/runner/maintenance/status", func(w http.ResponseWriter, r *http.Request) {
		writeHistoryJSON(w, http.StatusOK, map[string]any{"ready": ready.Load()})
	})
	mux.HandleFunc("POST /api/internal/runner/maintenance/consume-session", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
			TouchOnly bool   `json:"touch_only"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		if request.TouchOnly {
			now := time.Now().UTC().Format(time.RFC3339Nano)
			_, err := c.DB.ExecContext(r.Context(), "UPDATE sessions SET updated_at="+sqlBind(c.Postgres, 1)+
				" WHERE id="+sqlBind(c.Postgres, 2)+" AND status IN ('completed','failed','interrupted')"+
				" AND (updated_at IS NULL OR updated_at < "+sqlBind(c.Postgres, 3)+")", now, request.SessionID, now)
			if err != nil {
				log.Printf("refresh runner reconcile candidate for %s: %v", request.SessionID, err)
				writeHistoryJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "session refresh unavailable"})
				return
			}
		} else if err := c.Consume(r.Context(), request.SessionID); err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	register("recover-replays", func(ctx context.Context) error { return interruptIdleReplays(ctx, c) })
	register("consume", func(ctx context.Context) error { return c.Run(ctx, writes.Queue) })
	register("finalize", finalizer.Drain)
	driver.tick = func(ctx context.Context) error {
		maintenanceMu.Lock()
		defer maintenanceMu.Unlock()
		if !ready.Load() {
			return nil
		}
		drainErr := maintenance.DrainIdle(ctx)
		_, orphanErr := maintenance.DetectOrphans(ctx, time.Now())
		return errors.Join(drainErr, orphanErr)
	}
	register("tick", driver.tick)
	driver.recoverAnswers = func(ctx context.Context) error {
		rows, err := c.DB.QueryContext(ctx, `SELECT id, user_id FROM sessions WHERE user_id IS NOT NULL AND `+
			sessions.RecoveryCandidates(sqlBind(c.Postgres, 1)), sessions.RecoveryCutoff(time.Now().Add(-24*time.Hour)))
		if err != nil {
			return err
		}
		type item struct{ sid, uid string }
		var pending []item
		for rows.Next() {
			var value item
			if err := rows.Scan(&value.sid, &value.uid); err != nil {
				rows.Close()
				return err
			}
			pending = append(pending, value)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, value := range pending {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			_, err := RecoverRunnerAnswer(ctx, writes.Workspace, writes.Queue, value.sid, value.uid)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				log.Printf("runner answer recovery for %s: %v", value.sid, err)
			}
		}
		return nil
	}
	return driver
}
