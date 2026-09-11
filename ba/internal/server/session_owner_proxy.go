package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// sessionOwnerProxy keeps the Go gateway's direct nginx entry point aligned
// with the Python session-owner middleware.  Runtime images send migrated
// session routes straight to Go, so the owner lookup must happen before the
// route table dispatches a local workspace handler.
type sessionOwnerProxy struct {
	db         *sql.DB
	driver     sessions.Driver
	currentURL string
}

func newSessionOwnerProxy(database *sql.DB, driver sessions.Driver) (*sessionOwnerProxy, error) {
	current := strings.TrimSpace(os.Getenv("BLADE_AGENT_SERVICE_URL"))
	if current == "" {
		return &sessionOwnerProxy{db: database, driver: driver}, nil
	}
	normalized, err := normalizeSessionServiceURL(current)
	if err != nil {
		return nil, fmt.Errorf("configure session owner routing: %w", err)
	}
	return &sessionOwnerProxy{db: database, driver: driver, currentURL: normalized}, nil
}

// Handler routes a session request to its recorded owner before invoking the
// local Go/fallback handler. A missing route row means that the request is
// local; this preserves first-start and pre-routing database behavior.
func (p *sessionOwnerProxy) Handler(next http.Handler) http.Handler {
	if p == nil || p.currentURL == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Match the Python middleware: CORS preflight is handled by the first
		// hop and must not be sent to another service or made dependent on the
		// routing table.
		if r.Method == http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}
		sessionID, ok := sessionIDForOwnerRouting(r.URL.Path)
		if !ok {
			next.ServeHTTP(w, r)
			return
		}
		target, err := p.targetForSession(r, sessionID)
		if err != nil {
			writeSessionRouteError(w, http.StatusServiceUnavailable, "session owner routing is unavailable")
			return
		}
		if target == "" || sameSessionServiceURL(target, p.currentURL) {
			next.ServeHTTP(w, r)
			return
		}
		// A routed request that still points at another owner would require a
		// second hop. Reject it after resolving the target; the owner service
		// itself must be allowed to execute the request when the route identifies
		// this service.
		if r.Header.Get("X-Blade-Agent-Routed-Session") != "" {
			writeSessionRouteError(w, http.StatusLoopDetected, "session owner routing loop detected")
			return
		}
		p.proxyTo(w, r, sessionID, target)
	})
}

func (p *sessionOwnerProxy) targetForSession(r *http.Request, sessionID string) (string, error) {
	if p.db == nil {
		return "", errors.New("session owner database is unavailable")
	}
	query := "SELECT service_url FROM session_service_routes WHERE session_id=" + sessionRouteBind(p.driver, 1)
	var raw string
	err := p.db.QueryRowContext(r.Context(), query, sessionID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return normalizeSessionServiceURL(raw)
}

func (p *sessionOwnerProxy) proxyTo(w http.ResponseWriter, r *http.Request, sessionID, target string) {
	targetURL, err := url.Parse(target)
	if err != nil {
		writeSessionRouteError(w, http.StatusServiceUnavailable, "session owner routing is unavailable")
		return
	}
	proxy := newCORSStrippingReverseProxy(targetURL)
	director := proxy.Director
	proxy.Director = func(req *http.Request) {
		director(req)
		// The Python proxy drops the incoming Host and lets the owner service
		// receive its own host. Do the same for nginx/virtual-host deployments.
		req.Host = targetURL.Host
		req.Header.Set("X-Blade-Agent-Routed-Session", sessionID)
		req.Header.Set("X-Blade-Agent-Route-From", p.currentURL)
	}
	proxy.ErrorHandler = func(response http.ResponseWriter, _ *http.Request, _ error) {
		writeSessionRouteError(response, http.StatusBadGateway, "session owner service unavailable")
	}
	serveUpstream(proxy, w, r)
}

func sessionRouteBind(driver sessions.Driver, index int) string {
	if driver == sessions.PostgreSQL {
		return fmt.Sprintf("$%d", index)
	}
	return "?"
}

func sessionIDForOwnerRouting(path string) (string, bool) {
	parts := splitPath(path)
	if len(parts) >= 3 && parts[0] == "api" && parts[1] == "sessions" {
		id := parts[2]
		return id, validSessionID(id) != ""
	}
	if len(parts) >= 4 && parts[0] == "api" && parts[1] == "browser-extension" && parts[2] == "sessions" {
		id := parts[3]
		return id, validSessionID(id) != ""
	}
	return "", false
}

func normalizeSessionServiceURL(value string) (string, error) {
	raw := strings.TrimSpace(strings.TrimRight(value, "/"))
	if raw == "" {
		return "", errors.New("service URL is empty")
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("invalid service URL %q", value)
	}
	return raw, nil
}

func sameSessionServiceURL(left, right string) bool {
	return strings.TrimRight(left, "/") == strings.TrimRight(right, "/")
}

func writeSessionRouteError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"detail": detail})
}
