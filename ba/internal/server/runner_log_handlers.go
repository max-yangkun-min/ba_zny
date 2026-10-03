package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// RegisterRunnerLogHandlers installs only internal operations. The caller must
// wrap the mux in service authentication; public session authorization remains
// at the Socket.IO boundary. Cache identities belong to one authorized socket
// subscription, never just a session (owner and viewer projections differ).
func RegisterRunnerLogHandlers(mux *http.ServeMux, workspace string) {
	type cachedReader struct {
		mu      sync.Mutex
		reader  RunnerLogReader
		touched time.Time
	}
	var mu sync.Mutex
	readers := map[string]*cachedReader{}
	var swept time.Time
	type request struct {
		SubscriptionID string         `json:"subscription_id"`
		SessionID      string         `json:"session_id"`
		IncludeContext bool           `json:"include_context"`
		Mode           string         `json:"mode"`
		After          uint64         `json:"after_log_seq"`
		Event          map[string]any `json:"event"`
	}
	for _, operation := range []string{"log-read", "log-project", "log-close"} {
		mux.HandleFunc("POST /api/internal/runner/"+operation, func(w http.ResponseWriter, req *http.Request) {
			var input request
			decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4<<20))
			if err := decoder.Decode(&input); err != nil || len(input.SubscriptionID) < 16 || len(input.SubscriptionID) > 128 || input.SessionID == "" || (input.Mode != "" && input.Mode != "full" && input.Mode != "status") {
				http.Error(w, "invalid log subscription request", http.StatusBadRequest)
				return
			}
			now := time.Now()
			mu.Lock()
			if now.Sub(swept) > time.Minute {
				for key, item := range readers {
					if now.Sub(item.touched) > 5*time.Minute {
						delete(readers, key)
					}
				}
				swept = now
			}
			item := readers[input.SubscriptionID]
			if item != nil && (item.reader.SessionID != input.SessionID || item.reader.IncludeContext != input.IncludeContext || item.reader.StatusOnly != (input.Mode == "status")) {
				mu.Unlock()
				http.Error(w, "subscription authorization scope changed", http.StatusConflict)
				return
			}
			if operation == "log-close" {
				delete(readers, input.SubscriptionID)
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
				return
			}
			if item == nil {
				if len(readers) >= 4096 {
					mu.Unlock()
					http.Error(w, "too many log subscriptions", http.StatusServiceUnavailable)
					return
				}
				item = &cachedReader{reader: RunnerLogReader{Workspace: workspace, SessionID: input.SessionID, IncludeContext: input.IncludeContext, StatusOnly: input.Mode == "status"}}
				readers[input.SubscriptionID] = item
			}
			item.touched = now
			mu.Unlock()
			item.mu.Lock()
			defer item.mu.Unlock()
			var result any
			var err error
			if operation == "log-read" {
				records, readErr := item.reader.Read(req.Context(), input.After)
				if records == nil {
					records = []map[string]any{}
				}
				// Only send delivery data to Python. Raw run specs and context
				// records need not cross the transport or be decoded a second time.
				wire := make([]map[string]any, 0, len(records))
				for _, record := range records {
					envelope := map[string]any{"log_seq": record["log_seq"], "kind": record["kind"], "events": record["events"]}
					if record["kind"] == "truncate" {
						envelope["epoch"] = record["epoch"]
					}
					wire = append(wire, envelope)
				}
				result, err = map[string]any{"records": wire}, readErr
			} else {
				events, projectErr := item.reader.ProjectTemporary(input.Event)
				result, err = map[string]any{"events": events}, projectErr
			}
			if err != nil {
				http.Error(w, fmt.Sprintf("log operation failed: %v", err), http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(result)
		})
	}
}
