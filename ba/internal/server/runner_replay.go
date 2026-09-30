package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Maintenance callbacks follow the existing authoritative session route. Only
// loopback worker URLs can receive the shared internal service credential.
type routedRunnerMaintenance struct {
	DB       *sql.DB
	Postgres bool
	Fallback string
	Key      []byte
}

func (q routedRunnerMaintenance) SessionMaintenance(ctx context.Context, in, out any) error {
	raw, err := json.Marshal(in)
	if err != nil {
		return err
	}
	var request struct {
		SessionID string `json:"session_id"`
	}
	if err = json.Unmarshal(raw, &request); err != nil {
		return err
	}
	target := q.Fallback
	var saved string
	err = q.DB.QueryRowContext(ctx, "SELECT service_url FROM session_service_routes WHERE session_id="+sqlBind(q.Postgres, 1), request.SessionID).Scan(&saved)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil && saved != "" {
		target = saved
	}
	target, err = normalizeSessionServiceURL(target)
	if err != nil {
		return err
	}
	endpoint, err := url.Parse(target)
	if err != nil {
		return err
	}
	host := endpoint.Hostname()
	ip := net.ParseIP(host)
	if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("session maintenance requires an internal loopback worker")
	}
	client, err := serverapi.New(target, q.Key)
	if err != nil {
		return err
	}
	return client.SessionMaintenance(ctx, in, out)
}

func RegisterRunnerReplayHandlers(mux *http.ServeMux, writes runner.HistoryWrites, query RunnerSessionMaintenanceQuery, c consumer.Consumer) {
	mux.HandleFunc("POST /api/internal/runner/history/replay-stop", func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		request["operation"] = "replay-stop"
		var result map[string]any
		if err := query.SessionMaintenance(r.Context(), request, &result); err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
	})
	mux.HandleFunc("POST /api/internal/runner/history/replay", func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		sid, _ := request["session_id"].(string)
		if strings.TrimSpace(sid) == "" {
			http.Error(w, "session_id required", 400)
			return
		}
		writer, err := writes.Open(r.Context(), sid)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		defer writer.Close()
		// Settle every older run control before Python marks playback running.
		// Later replay records contain no root controls and cannot reset it.
		if err = c.Consume(r.Context(), sid); err != nil {
			writeRunnerError(w, err)
			return
		}
		request["operation"] = "replay"
		ctx := context.WithoutCancel(r.Context())
		type outcome struct {
			result map[string]any
			err    error
		}
		done := make(chan outcome, 1)
		go func() {
			var result map[string]any
			err := query.SessionMaintenance(ctx, request, &result)
			done <- outcome{result, err}
		}()
		ticker := time.NewTicker(25 * time.Millisecond)
		defer ticker.Stop()
		cancelled := r.Context().Done()
		var firstErr error
		var completed *outcome
		stopRequested, stopping := false, false
		type stopResult struct {
			stopped bool
			err     error
		}
		stopResults := make(chan stopResult, 1)
		stop := func() {
			if stopping || completed != nil {
				return
			}
			stopping = true
			go func() {
				var result struct {
					Stopped bool `json:"stopped"`
				}
				err := query.SessionMaintenance(ctx, map[string]any{"session_id": sid, "operation": "replay-stop"}, &result)
				stopResults <- stopResult{result.Stopped, err}
			}()
		}
		for {
			// A stop is addressed by session. Join it under this same writer so
			// a delayed response can never cancel the next admitted playback.
			if completed != nil && !stopping {
				drainErr := writes.Drain(ctx, sid, writer)
				if err = errors.Join(firstErr, completed.err, drainErr); err != nil {
					writeRunnerError(w, err)
					return
				}
				writeHistoryJSON(w, http.StatusOK, completed.result)
				return
			}
			select {
			case result := <-done:
				completed = &result
				done = nil
			case result := <-stopResults:
				stopping = false
				if result.err != nil && firstErr == nil {
					firstErr = result.err
				}
				// False can mean the stop reached Python before task registration.
				// Keep draining/retrying until that callback actually settles.
				if result.stopped {
					stopRequested = false
				}
			case <-cancelled:
				cancelled = nil
				stopRequested = true
				stop()
			case <-ticker.C:
				if err = writes.Drain(ctx, sid, writer); err != nil {
					if firstErr == nil {
						firstErr = err
					}
					stopRequested = true
				}
				if stopRequested {
					stop()
				}
			}
		}

	})
}
