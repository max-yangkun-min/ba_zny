package visits

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// Gateway answers Path itself and delegates every other request to next.
//
// It is installed in front of the business gateway — before owner routing,
// admission budgets and the Python fallback — because the anonymous statistics
// endpoint must not enter the authentication chain at all. A nil service means
// the statistics file could not be opened: the endpoint then answers 503 while
// the rest of the gateway keeps serving.
func Gateway(service *Service, next http.Handler) http.Handler {
	return gateway(service, next, time.Now)
}

// gateway is Gateway with an injectable clock so tests can cross the reporting
// day boundary without waiting for it.
func gateway(service *Service, next http.Handler, now func() time.Time) http.Handler {
	handler := &statsHandler{service: service, now: now}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// nginx dispatches both slash spellings here, and the browser sends the
		// visitor cookie for both because its path is the endpoint itself.
		if path := strings.TrimSuffix(r.URL.Path, "/"); path != Path {
			next.ServeHTTP(w, r)
			return
		}
		handler.serve(w, r)
	})
}

type statsHandler struct {
	service *Service
	now     func() time.Time
}

// unavailableDetail is the short body reported while the statistics store is
// unusable. It is deliberately not a login redirect or a 401: a failed counter
// must not look like an authentication problem.
const unavailableDetail = "site visits are unavailable"

func (h *statsHandler) serve(w http.ResponseWriter, r *http.Request) {
	// Counters change every second and the anonymous cookie must not be cached
	// together with a stale snapshot by any intermediary.
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet:
		h.read(w)
	case http.MethodPost:
		h.record(w, r)
	default:
		// The protocol answer does not depend on the store: an unsupported
		// method is a 405 whether or not statistics are currently available.
		w.Header().Set("Allow", http.MethodGet+", "+http.MethodPost)
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// read serves the snapshot without setting the visitor cookie and without
// touching a counter.
func (h *statsHandler) read(w http.ResponseWriter) {
	if h.service == nil {
		writeError(w, http.StatusServiceUnavailable, unavailableDetail)
		return
	}
	h.writeSnapshot(w, http.StatusOK)
}

func (h *statsHandler) record(w http.ResponseWriter, r *http.Request) {
	if h.service == nil {
		writeError(w, http.StatusServiceUnavailable, unavailableDetail)
		return
	}
	now := h.now()
	visitorID, fresh, err := readVisitorID(r)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, unavailableDetail)
		return
	}
	if fresh {
		http.SetCookie(w, visitorCookie(visitorID, requestIsHTTPS(r)))
	}
	if !h.service.Record(visitorID, now) {
		// Storage or the queue is unavailable. The client must not retry: a page
		// view is not worth a request storm, and the response stays small.
		writeError(w, http.StatusServiceUnavailable, unavailableDetail)
		return
	}
	// 202: the snapshot is the current state and deliberately makes no promise
	// that this view is already folded in or already persisted.
	h.writeSnapshot(w, http.StatusAccepted)
}

func (h *statsHandler) writeSnapshot(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(h.service.Snapshot(h.now()))
}

func writeError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"detail": detail})
}

// readVisitorID returns the anonymous dedup id of the request, generating one
// when the cookie is missing or malformed. Only this cookie takes part in
// deduplication: the login cookie is never read, validated or forwarded.
func readVisitorID(r *http.Request) (string, bool, error) {
	if cookie, err := r.Cookie(VisitorCookieName); err == nil && validVisitorID(cookie.Value) {
		return cookie.Value, false, nil
	}
	raw := make([]byte, visitorIDBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", false, fmt.Errorf("generate visitor id: %w", err)
	}
	return hex.EncodeToString(raw), true, nil
}

// validVisitorID accepts exactly the shape this package issues. Anything else
// is regenerated, so a truncated or hostile cookie cannot grow the table or
// merge two browsers into one visitor.
func validVisitorID(value string) bool {
	if len(value) != visitorIDHexLen {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func visitorCookie(value string, secure bool) *http.Cookie {
	return &http.Cookie{
		Name:     VisitorCookieName,
		Value:    value,
		Path:     Path,
		MaxAge:   cookieMaxAge,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
	}
}

// requestIsHTTPS reports the browser-visible scheme. TLS usually terminates at
// the ingress in front of the gateway, so the forwarded header decides there.
func requestIsHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	forwarded := r.Header.Get("X-Forwarded-Proto")
	if index := strings.IndexByte(forwarded, ','); index >= 0 {
		forwarded = forwarded[:index]
	}
	return strings.EqualFold(strings.TrimSpace(forwarded), "https")
}
