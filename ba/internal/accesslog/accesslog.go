// Package accesslog records best-effort HTTP attribution, never credentials or bodies.
package accesslog

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type key struct{}
type attribution struct{ user, source, route, keyID string }

// SetIdentity consumes an already verified result; it performs no authentication.
func SetIdentity(ctx context.Context, user, source string) {
	if a, ok := ctx.Value(key{}).(*attribution); ok {
		a.user, a.source = user, source
	}
}
func SetKeyID(ctx context.Context, id string) {
	if a, ok := ctx.Value(key{}).(*attribution); ok {
		a.keyID = id
	}
}

func SetRoute(ctx context.Context, route string) {
	if a, ok := ctx.Value(key{}).(*attribution); ok {
		a.route = route
	}
}

var privatePath = regexp.MustCompile(`(/share/|/projects/export/download/).*`)

func safePath(path string) string {
	return clipped(privatePath.ReplaceAllString(path, "${1}[redacted]"), 1024)
}

var validID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var forwardedShape = regexp.MustCompile(`^[0-9a-fA-F:., ]*$`)
var once sync.Once
var records = make(chan map[string]any, 4096)
var dropped atomic.Uint64

func emit(record map[string]any) {
	select {
	case records <- record:
	default:
		dropped.Add(1)
	}
}
func startWriter() {
	once.Do(func() {
		go func() {
			encoder := json.NewEncoder(os.Stdout)
			for record := range records {
				record["dropped_total"] = dropped.Load()
				_ = encoder.Encode(record)
			}
		}()
	})
}
func clipped(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
func origin(value string) string {
	u, err := url.Parse(clipped(value, 2048))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func Middleware(next http.Handler) http.Handler { startWriter(); return middleware(next, emit) }
func middleware(next http.Handler, output func(map[string]any)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-ID")
		if !validID.MatchString(id) {
			var b [16]byte
			_, _ = rand.Read(b[:])
			id = hex.EncodeToString(b[:])
		}
		r.Header.Set("X-Request-ID", id)
		a := &attribution{route: "unrouted"}
		r = r.WithContext(context.WithValue(r.Context(), key{}, a))
		recorder := &response{ResponseWriter: w, id: id}
		started := time.Now()
		completed := false
		defer func() {
			status := recorder.status
			if status == 0 {
				status = 500
			}
			peer, _, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil {
				peer = r.RemoteAddr
			}
			forwarded := clipped(r.Header.Get("X-Forwarded-For"), 256)
			if !forwardedShape.MatchString(forwarded) {
				forwarded = ""
			}
			path := safePath(r.URL.Path)
			parts := strings.Split(path, "/")
			session := ""
			if len(parts) > 3 && parts[1] == "api" && parts[2] == "sessions" {
				session = parts[3]
			}
			output(map[string]any{
				"event": "http_access", "component": "go", "timestamp": float64(time.Now().UnixMilli()) / 1000,
				"request_id": id, "pid": os.Getpid(), "method": clipped(r.Method, 16), "path": path, "route": a.route,
				"session_id": session, "user_id": a.user, "auth_source": a.source, "key_id": a.keyID, "peer_ip": peer,
				"forwarded_for_claim": forwarded, "origin_claim": origin(r.Header.Get("Origin")),
				"referer_origin_claim": origin(r.Header.Get("Referer")), "client_claim": clipped(r.Header.Get("X-Blade-Client"), 128),
				"completed":        completed,
				"user_agent_claim": clipped(r.Header.Get("User-Agent"), 256),
				"status":           status, "duration_ms": float64(time.Since(started).Microseconds()) / 1000,
				"transport": status == 101 || strings.HasPrefix(path, "/socket.io") || strings.Contains(w.Header().Get("Content-Type"), "text/event-stream"),
			})
		}()
		next.ServeHTTP(recorder, r)
		completed = true
		if recorder.status == 0 {
			recorder.WriteHeader(http.StatusOK)
		}
	})
}

type response struct {
	http.ResponseWriter
	id     string
	status int
}

func (w *response) WriteHeader(status int) {
	if status >= 200 || status == 101 {
		if w.status != 0 {
			return
		}
		w.status = status
	}
	w.Header().Set("X-Request-ID", w.id)
	exposed := w.Header().Get("Access-Control-Expose-Headers")
	if !strings.Contains(strings.ToLower(exposed), "x-request-id") {
		if exposed != "" {
			exposed += ", "
		}
		w.Header().Set("Access-Control-Expose-Headers", exposed+"X-Request-ID")
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *response) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(200)
	}
	return w.ResponseWriter.Write(b)
}
func (w *response) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *response) Flush() {
	if w.status == 0 {
		w.WriteHeader(200)
	}
	_ = http.NewResponseController(w.ResponseWriter).Flush()
}
func (w *response) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.status = 101
	}
	return conn, rw, err
}
