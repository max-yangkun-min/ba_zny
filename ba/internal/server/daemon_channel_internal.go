package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

func (d *daemonChannel) internal() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/daemon/online", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]bool{"online": d.connection(r.URL.Query().Get("daemon_id")) != nil})
	})
	mux.HandleFunc("GET /internal/daemon/online-batch", func(w http.ResponseWriter, r *http.Request) {
		online := map[string]bool{}
		d.mu.Lock()
		for _, id := range strings.Split(r.URL.Query().Get("daemon_ids"), ",") {
			if id != "" {
				online[id] = d.connections[id] != nil
			}
		}
		d.mu.Unlock()
		writeJSON(w, 200, map[string]any{"online": online})
	})
	mux.HandleFunc("POST /internal/daemon/rpc", d.rpc)
	mux.HandleFunc("POST /internal/daemon/disconnect", d.disconnect)
	mux.HandleFunc("POST /internal/daemon/allowed-paths", d.allowedPaths)
	return mux
}

func decodeDaemonRequest(w http.ResponseWriter, r *http.Request, payload any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(payload); err != nil {
		writeJSONError(w, 400, "invalid daemon request")
		return false
	}
	return true
}

func (d *daemonChannel) rpc(w http.ResponseWriter, r *http.Request) {
	payload := struct {
		DaemonID string          `json:"daemon_id"`
		Method   string          `json:"method"`
		Params   json.RawMessage `json:"params"`
		Timeout  float64         `json:"timeout"`
	}{Timeout: 120}
	if !decodeDaemonRequest(w, r, &payload) {
		return
	}
	if payload.DaemonID == "" || payload.Method == "" || payload.Timeout < 0 || payload.Timeout >= float64(time.Duration(1<<63-1))/float64(time.Second) {
		writeJSONError(w, 400, "invalid daemon_id, method or timeout")
		return
	}
	c := d.connection(payload.DaemonID)
	if c == nil {
		writeJSONError(w, 409, daemonDisconnected(payload.DaemonID).Error())
		return
	}
	frame, err := d.call(r.Context(), c, payload.Method, payload.Params, time.Duration(payload.Timeout*float64(time.Second)))
	if err != nil {
		writeJSONError(w, err.status, err.message)
		return
	}
	writeJSON(w, 200, map[string]any{"result": frame.raw})
}

func (d *daemonChannel) disconnect(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		UserID string `json:"user_id"`
		Reason string `json:"reason"`
	}
	if !decodeDaemonRequest(w, r, &payload) {
		return
	}
	d.stateMu.Lock()
	defer d.stateMu.Unlock()
	var current string
	err := d.db.QueryRowContext(r.Context(), "SELECT value FROM user_preferences WHERE user_id=$1 AND key='daemon.key'", payload.UserID).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeJSONError(w, 503, "daemon key status unavailable")
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	count := 0
	for _, c := range d.connections {
		if c.user == payload.UserID && c.deviceKey && c.key != current {
			d.removeLocked(c, payload.Reason)
			count++
		}
	}
	writeJSON(w, 200, map[string]int{"disconnected": count})
}

func (d *daemonChannel) allowedPaths(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		DaemonID string `json:"daemon_id"`
	}
	if !decodeDaemonRequest(w, r, &payload) {
		return
	}
	d.stateMu.Lock()
	defer d.stateMu.Unlock()
	c := d.connection(payload.DaemonID)
	if c != nil {
		// Read the committed value so concurrent edits cannot deliver an older configuration.
		var stored string
		err := d.db.QueryRowContext(r.Context(), "SELECT allowed_paths FROM daemon_instances WHERE id=$1", c.id).Scan(&stored)
		var paths []string
		if err != nil || json.Unmarshal([]byte(stored), &paths) != nil {
			writeJSONError(w, 503, "daemon configuration unavailable")
			return
		}
		if err := c.send(map[string]any{"type": "config_update", "allowed_paths": paths}); err != nil {
			d.remove(c, "configuration update failed")
		}
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
