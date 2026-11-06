package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

// platformUserID owns the administrator-wide preferences row. Python spells the
// same value as PLATFORM_USER_ID in server/auth.py.
const platformUserID = "__platform__"

// sessionLimitsKey is the preference key holding the active-session limit. It is
// shared by the administrator row and per-user overrides, so one query reads both.
const sessionLimitsKey = "sandbox.resource_limits"

// registerRunnerSessionLimit serves the per-user admission limit to the runner.
// The handler always answers with a positive limit; an error response is the only
// way the runner falls back to its start-up value.
func registerRunnerSessionLimit(mux *http.ServeMux, store *userprefs.Store) {
	mux.HandleFunc("POST /api/internal/runner/session-limit", func(w http.ResponseWriter, r *http.Request) {
		var lookup struct {
			UserID string `json:"user_id"`
		}
		if !decodeRunnerRequest(w, r, &lookup) {
			return
		}
		if strings.TrimSpace(lookup.UserID) == "" {
			writeJSONError(w, http.StatusBadRequest, "缺少用户标识")
			return
		}
		limit, err := readSessionLimit(r.Context(), store, lookup.UserID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "暂时无法读取会话上限")
			return
		}
		writeUserJSON(w, http.StatusOK, map[string]int{"limit": limit})
	})
}

// platformSessionLimitDefault mirrors SessionConcurrencyLimits in
// host/src/blade_agent/host/sandbox/models.py. A deployment that never saved the
// preference must enforce the same value the admin UI reports, otherwise the
// displayed configuration is not what admission applies.
const platformSessionLimitDefault = 16

// readSessionLimit prefers the user's own override and falls back to the
// administrator value, then to the product default. Unparseable values are
// ignored rather than rejecting the run: the stored preference may predate this
// feature or be hand-edited, and a bad row must not stop an otherwise valid
// session.
func readSessionLimit(ctx context.Context, store *userprefs.Store, userID string) (int, error) {
	for _, id := range []string{userID, platformUserID} {
		value, found, err := store.Preference(ctx, id, sessionLimitsKey)
		if err != nil {
			return 0, err
		}
		if !found {
			continue
		}
		if limit := parseSessionLimit(value); limit > 0 {
			return limit, nil
		}
	}
	return platformSessionLimitDefault, nil
}

// parseSessionLimit extracts max_active_sessions_per_user from the stored JSON
// object. The same row keeps retired container fields, so decoding must ignore
// unrelated keys.
func parseSessionLimit(raw string) int {
	if strings.TrimSpace(raw) == "" {
		return 0
	}
	var parsed map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return 0
	}
	field, ok := parsed["max_active_sessions_per_user"]
	if !ok {
		return 0
	}
	// A quoted number, a float or a boolean is not a limit an administrator can
	// have produced through the admin route, so treat it as unset instead of
	// coercing it.
	text := strings.TrimSpace(string(field))
	if text == "" || strings.ContainsAny(text[:1], `"tf[{`) {
		return 0
	}
	limit, err := strconv.ParseInt(text, 10, 32)
	if err != nil || limit < 1 {
		return 0
	}
	return int(limit)
}
