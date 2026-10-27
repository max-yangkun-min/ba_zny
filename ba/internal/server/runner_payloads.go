package server

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/host/payloads"
)

func RegisterPayloadHandlers(mux *http.ServeMux, store *payloads.Store) {
	accept := func(runner bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var observation payloads.Observation
			decoder := json.NewDecoder(r.Body)
			decoder.DisallowUnknownFields()
			if decoder.Decode(&observation) != nil || decoder.Decode(new(any)) != io.EOF || observation.Validate() != nil {
				writeJSONError(w, 422, "Invalid payload observation")
				return
			}
			if runner {
				id, err := hex.DecodeString(observation.ID)
				if err != nil || len(id) != 16 || hex.EncodeToString(id) != observation.ID || observation.UserID == "" || observation.DurationMS == nil || observation.FinishedAt == nil {
					writeJSONError(w, 422, "Invalid payload observation")
					return
				}
				if observation.ChatRunID != nil && *observation.ChatRunID == "" {
					observation.ChatRunID = nil
				}
			}
			owner, err := store.Owner(r.Context(), observation.SessionID)
			if errors.Is(err, sql.ErrNoRows) || (err == nil && observation.UserID != "" && owner != observation.UserID) {
				writeJSONError(w, 404, "Session not found")
				return
			}
			if err != nil {
				writeJSONError(w, 503, "Payload store unavailable")
				return
			}
			observation.UserID = owner
			accepted, err := store.Enqueue(observation)
			if err != nil {
				writeJSONError(w, 503, "Payload store unavailable")
				return
			}
			writeUserJSON(w, 200, map[string]bool{"accepted": accepted})
		}
	}
	mux.HandleFunc("POST /api/internal/runner/llm-attempt", accept(true))
	mux.HandleFunc("POST /api/internal/runner/payloads/completed", accept(false))
	mux.HandleFunc("POST /api/internal/runner/payloads/{operation}", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
			Cutoff    string `json:"cutoff"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		operation := r.PathValue("operation")
		if operation == "purge-metrics" {
			if request.Cutoff == "" {
				writeJSONError(w, 400, "Missing cutoff")
				return
			}
			if err := store.PurgeMetrics(r.Context(), request.Cutoff); err != nil {
				writeJSONError(w, 503, "Payload cleanup failed")
				return
			}
			writeUserJSON(w, 200, map[string]bool{"ok": true})
			return
		}
		switch operation {
		case "flush", "purge", "purge-snapshots", "purge-stale":
		default:
			writeJSONError(w, 404, "Unknown payload operation")
			return
		}
		if !payloads.SafeSegment(request.SessionID) || (operation == "purge-stale" && request.Cutoff == "") {
			writeJSONError(w, 400, "Invalid payload cleanup")
			return
		}
		// Once a consistency control is accepted, finish it even if the Python
		// caller disconnects; its cancellation-safe facade awaits the response.
		changed, err := store.Control(context.WithoutCancel(r.Context()), request.SessionID, operation, request.Cutoff)
		if err != nil {
			writeJSONError(w, 503, "Payload control failed")
			return
		}
		writeUserJSON(w, 200, map[string]bool{"ok": true, "purged": changed})
	})
}
