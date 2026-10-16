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

func gateway(service *Service, next http.Handler, now func() time.Time) http.Handler {
	handler := &statsHandler{service: service, now: now}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

const unavailableDetail = "site visits are unavailable"

func (h *statsHandler) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet:
		h.read(w)
	case http.MethodPost:
		h.record(w, r)
	default:
		w.Header().Set("Allow", http.MethodGet+", "+http.MethodPost)
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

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
		writeError(w, http.StatusServiceUnavailable, unavailableDetail)
		return
	}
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
