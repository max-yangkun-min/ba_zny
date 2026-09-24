package server

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

const (
	// hideTodoPreferenceKey is the one preference with a side effect beyond its
	// own row; see UserPreferenceHandlers.setPreference.
	hideTodoPreferenceKey = "ui.hide_todo"
	// hiddenTodoToolName mirrors USER_HIDDEN_TODO_TOOL in
	// host/orchestrator/tool_registry_setup.py. It is a stored value, so the
	// two spellings must stay identical.
	hiddenTodoToolName = "__blade_pref:hidden_todo"
	// persistentDefaultKey has its own pair of routes under /api/users/me
	// because the value is normalized on both read and write.
	persistentDefaultKey = "sandbox.persistent_default"
)

// maxPreferenceBody bounds a preference body. Python relies on the ASGI server
// for this; the value only has to be far above any legitimate request.
const maxPreferenceBody = 1 << 20

type UserPreferenceHandlers struct {
	store *userprefs.Store
	auth  *auth.Client
}

func NewUserPreferenceHandlers(store *userprefs.Store, authClient *auth.Client) *UserPreferenceHandlers {
	return &UserPreferenceHandlers{store: store, auth: authClient}
}

// preferenceValue is the response for every preference route. The value is a
// pointer so a missing preference renders as JSON null rather than "".
type preferenceValue struct {
	Value *string `json:"value"`
}

// PreferenceHandler serves GET and PUT on /api/user/preferences/{key}.
func (h *UserPreferenceHandlers) PreferenceHandler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		key := r.PathValue("key")
		switch r.Method {
		case http.MethodGet:
			h.getPreference(w, r, userID, key, false)
		case http.MethodPut:
			h.setPreference(w, r, userID, key, false)
		default:
			methodNotAllowed(w, r.Method)
		}
	}))
}

// maxPreferenceBatchKeys bounds one batch read. The built Web asks for seven
// keys at startup; the bound only has to stop an unbounded IN list.
const maxPreferenceBatchKeys = 50

// preferenceValues is the batch response. Every requested key is present; a
// preference that was never written is JSON null, as on the single-key route.
type preferenceValues struct {
	Values map[string]*string `json:"values"`
}

// PreferencesHandler serves GET /api/user/preferences?key=a&key=b: several
// preferences of the current user in one request, so a page does not read
// them key by key at startup.
//
// The caller must name the keys. There is deliberately no "read everything":
// the same table also holds per-user secrets such as the daemon key, which a
// startup read has no reason to pull into the page.
//
// Values are returned as stored. sandbox.persistent_default is not normalized
// here; its dedicated route does that, and callers compare with "true".
func (h *UserPreferenceHandlers) PreferencesHandler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		keys := uniqueNonEmpty(r.URL.Query()["key"])
		if len(keys) == 0 {
			writeJSONError(w, http.StatusUnprocessableEntity, "至少需要一个 key 参数")
			return
		}
		if len(keys) > maxPreferenceBatchKeys {
			writeJSONError(w, http.StatusUnprocessableEntity, "key 参数过多")
			return
		}
		stored, err := h.store.Preferences(r.Context(), userID, keys)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "user preference storage is unavailable")
			return
		}
		values := make(map[string]*string, len(keys))
		for _, key := range keys {
			if value, found := stored[key]; found {
				values[key] = &value
			} else {
				values[key] = nil
			}
		}
		writeUserJSON(w, http.StatusOK, preferenceValues{Values: values})
	}))
}

func uniqueNonEmpty(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result
}

// PersistentDefaultHandler serves the sandbox.persistent_default pair. The key
// is fixed by the route, and both directions coerce anything that is not
// exactly "true" to "false".
func (h *UserPreferenceHandlers) PersistentDefaultHandler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		switch r.Method {
		case http.MethodGet:
			h.getPreference(w, r, userID, persistentDefaultKey, true)
		case http.MethodPut:
			h.setPreference(w, r, userID, persistentDefaultKey, true)
		default:
			methodNotAllowed(w, r.Method)
		}
	}))
}

func (h *UserPreferenceHandlers) getPreference(
	w http.ResponseWriter, r *http.Request, userID, key string, boolean bool,
) {
	value, found, err := h.store.Preference(r.Context(), userID, key)
	if err != nil {
		writeJSONError(w, http.StatusServiceUnavailable, "user preference storage is unavailable")
		return
	}
	if boolean {
		// Any stored value other than the two booleans reads as "false",
		// including a missing row and a legacy value such as "1".
		normalized := "false"
		if found && (value == "true" || value == "false") {
			normalized = value
		}
		writeUserJSON(w, http.StatusOK, preferenceValue{Value: &normalized})
		return
	}
	if !found {
		writeUserJSON(w, http.StatusOK, preferenceValue{})
		return
	}
	writeUserJSON(w, http.StatusOK, preferenceValue{Value: &value})
}

func (h *UserPreferenceHandlers) setPreference(
	w http.ResponseWriter, r *http.Request, userID, key string, boolean bool,
) {
	value, ok := decodePreferenceBody(w, r)
	if !ok {
		return
	}
	if boolean {
		// Only the exact string "true" stays true; everything else, including
		// "1" and "True", is stored as "false".
		if value != "true" {
			value = "false"
		}
	}
	var err error
	if key == hideTodoPreferenceKey {
		// Writing this preference also rewrites every session the user owns, so
		// the two writes share one transaction. See the store for why a lock is
		// not the right tool once Python is no longer the only writer.
		err = h.store.SetPreferenceWithToolSync(
			r.Context(), userID, key, value, hiddenTodoToolName, value == "true")
	} else {
		err = h.store.SetPreference(r.Context(), userID, key, value)
	}
	if err != nil {
		writeJSONError(w, http.StatusServiceUnavailable, "user preference storage is unavailable")
		return
	}
	writeUserJSON(w, http.StatusOK, preferenceValue{Value: &value})
}

// decodePreferenceBody requires a JSON object with a string "value". Python
// rejects a missing or non-string field with a Pydantic 422 whose detail is a
// list; the SDK's extractErrorDetail accepts either that or a plain string, so
// a string detail here stays readable to every existing consumer.
func decodePreferenceBody(w http.ResponseWriter, r *http.Request) (string, bool) {
	var body struct {
		Value *string `json:"value"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, maxPreferenceBody))
	if err := decoder.Decode(&body); err != nil || body.Value == nil {
		writeJSONError(w, http.StatusUnprocessableEntity, "value 必须是字符串")
		return "", false
	}
	return *body.Value, true
}

// writeUserJSON does not escape HTML, so a value containing <, > or & is
// byte-identical to what Python emits with ensure_ascii=False — env values
// plausibly contain all three. This matches writeJSONError and the extra-info
// handler. The older writeJSON in workspace_files.go escapes instead; it is
// left alone because it serves routes that already carry traffic.
func writeUserJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(payload)
}
