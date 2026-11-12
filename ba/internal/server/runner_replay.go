package server

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type retainedRunnerMaintenance struct {
	Fallback string
	Key      []byte
}

func (q retainedRunnerMaintenance) SessionMaintenance(ctx context.Context, in, out any) error {
	target, err := normalizeSessionServiceURL(q.Fallback)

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
		if err = c.Consume(r.Context(), sid); err != nil {
			writeRunnerError(w, err)
			return
		}
		result, err := runner.ReplayOwned(r.Context(), query, request, func(ctx context.Context) error { return writes.Drain(ctx, sid, writer) })
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)

	})
}
