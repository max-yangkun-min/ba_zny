package server

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const previewPortsPath = "/api/sessions/{session_id}/ports"

type rootPreviewKey struct{}
type rootPreviewBinding struct {
	port          int
	user, session string
	origin        string
}
type rootPreviewRetry struct {
	binding rootPreviewBinding
	err     error
	delay   time.Duration
	next    time.Time
}

type rootPreviewListener struct {
	binding     rootPreviewBinding
	server      *http.Server
	cancel      context.CancelFunc
	certificate atomic.Pointer[tls.Certificate]
	tlsWarning  string
}

// Root previews share the existing lease authority. This manager owns sockets,
// never sandbox placement, application processes, or a second persistent table.
type rootPreviewPorts struct {
	proxy         *SandboxPortProxy
	workspace     string
	mu            sync.Mutex
	listeners     map[int]*rootPreviewListener
	retries       map[int]rootPreviewRetry
	closed        bool
	endpointsPath string
}

func newRootPreviewPorts(proxy *SandboxPortProxy, workspace string) *rootPreviewPorts {
	return &rootPreviewPorts{proxy: proxy, workspace: workspace, listeners: map[int]*rootPreviewListener{}, retries: map[int]rootPreviewRetry{}, endpointsPath: "/etc/blade/endpoints.json"}
}
func rootPreviewEnabled() bool { return !auth.HasPreviewDomain() }

func (m *rootPreviewPorts) bindings(ctx context.Context) ([]rootPreviewBinding, error) {
	query := `SELECT l.host_port,l.runtime_user_id, (SELECT s.id FROM sessions s WHERE s.user_id=l.runtime_user_id AND ((l.scope_kind='session' AND s.id=l.scope_id) OR (l.scope_kind='project' AND EXISTS(SELECT 1 FROM agent_board_session bs WHERE bs.session_id=s.id AND CAST(bs.project_id AS TEXT)=l.scope_id))) ORDER BY s.id LIMIT 1) FROM app_dev_port_lease l JOIN sandbox_port_pool p ON p.host_id=l.host_id AND p.host_port=l.host_port AND p.user_id=l.runtime_user_id WHERE l.host_id=` + sqlBind(m.proxy.ports.PostgreSQL, 1) + ` AND l.host_port BETWEEN 21000 AND 25000`
	rows, err := m.proxy.db.QueryContext(ctx, query, m.proxy.ports.HostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []rootPreviewBinding
	for rows.Next() {
		var b rootPreviewBinding
		var session sql.NullString
		if err := rows.Scan(&b.port, &b.user, &session); err != nil {
			return nil, err
		}
		if session.Valid && b.user != "" {
			b.session = session.String
			b.origin = m.platformOrigin(b.session)
			out = append(out, b)
		}
	}
	return out, rows.Err()
}

func (m *rootPreviewPorts) platformOrigin(session string) string {
	if session == "." || session == ".." || strings.ContainsAny(session, "/\\") {
		return ""
	}
	if raw := strings.TrimSpace(os.Getenv("BLADE_PUBLIC_API_URL")); raw != "" {
		return previewOrigin(raw)
	}
	if data, err := readPreviewFile(m.endpointsPath); err == nil {
		var document struct {
			Services map[string]string `json:"services"`
		}
		if json.Unmarshal(data, &document) != nil {
			return ""
		}
		if raw := document.Services["agent"]; raw != "" {
			return previewOrigin(raw)
		}
	} else if !os.IsNotExist(err) {
		return ""
	} else if !strings.EqualFold(strings.TrimSpace(os.Getenv("BLADE_ENV")), "production") {
		if raw := strings.TrimSpace(os.Getenv("BLADE_SERVICE_AGENT_URL")); raw != "" {
			return previewOrigin(raw)
		}
	}
	data, err := os.ReadFile(filepath.Join(m.workspace, ".resource-meta", session, "access-host.json"))
	if err != nil {
		return ""
	}
	var host struct {
		Scheme string `json:"scheme"`
		Host   string `json:"host"`
		Port   *int   `json:"port"`
	}
	if json.Unmarshal(data, &host) != nil || (host.Scheme != "http" && host.Scheme != "https") || host.Host == "" {
		return ""
	}
	authority := host.Host
	if host.Port != nil {
		authority = net.JoinHostPort(strings.Trim(host.Host, "[]"), strconv.Itoa(*host.Port))
	}
	return host.Scheme + "://" + authority
}

func previewOrigin(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	return strings.TrimRight(parsed.String(), "/")
}

// Synchronize leased listeners independently: an occupied port cannot take down
// unrelated previews or the gateway. Callers inspect only their own port error.
func (m *rootPreviewPorts) sync(ctx context.Context) (map[int]error, error) {
	return m.reconcile(ctx, false, time.Now())
}

func (m *rootPreviewPorts) reconcile(ctx context.Context, background bool, now time.Time) (map[int]error, error) {
	if !rootPreviewEnabled() {
		m.mu.Lock()
		defer m.mu.Unlock()
		for port, current := range m.listeners {
			current.cancel()
			_ = current.server.Close()
			delete(m.listeners, port)
		}
		clear(m.retries)
		return map[int]error{}, nil
	}
	bindings, err := m.bindings(ctx)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, errors.New("preview service closed")
	}
	desired := map[int]rootPreviewBinding{}
	if rootPreviewEnabled() {
		for _, b := range bindings {
			desired[b.port] = b
		}
	}
	for port, current := range m.listeners {
		if next, ok := desired[port]; !ok || next != current.binding {
			current.cancel()
			_ = current.server.Close()
			delete(m.listeners, port)
		}
	}
	for port, retry := range m.retries {
		if b, ok := desired[port]; !ok || b != retry.binding {
			delete(m.retries, port)
		}
	}
	failures := map[int]error{}
	deferred := func(b rootPreviewBinding) bool {
		return background && m.listeners[b.port] == nil && now.Before(m.retries[b.port].next)
	}
	recordFailure := func(b rootPreviewBinding, err error) {
		failures[b.port] = err
		retry := m.retries[b.port]
		retry.binding = b
		if retry.err == nil || retry.err.Error() != err.Error() {
			retry.delay = 2 * time.Second
		} else {
			retry.delay = min(2*retry.delay, 30*time.Second)
		}
		retry.err = err
		retry.next = now.Add(retry.delay)
		m.retries[b.port] = retry
	}
	var certificate *tls.Certificate
	var certificateErr error
	for _, b := range desired {
		if !deferred(b) && strings.HasPrefix(b.origin, "https://") {
			certificate, certificateErr = previewTLSCertificate()
			break
		}
	}
	for port, b := range desired {
		if deferred(b) {
			failures[port] = m.retries[port].err
			continue
		}
		current := m.listeners[port]
		if b.origin == "" {
			recordFailure(b, errPreviewOrigin)
			continue
		}
		secure := strings.HasPrefix(b.origin, "https://")
		if secure {
			origin, _ := url.Parse(b.origin)
			issue := certificateErr
			if issue == nil {
				issue = previewCertificateValid(certificate, origin.Hostname())
			}
			if issue != nil {
				// Keep only the same listener's still-valid certificate while an
				// operator replaces the pair. Never fall back to plaintext.
				if current != nil && previewCertificateValid(current.certificate.Load(), origin.Hostname()) == nil {
					if current.tlsWarning == "" {
						log.Printf("application preview TLS reload pending on port %d", port)
					}
					current.tlsWarning = issue.Error()
					continue
				}
				recordFailure(b, issue)
				if current != nil {
					current.cancel()
					_ = current.server.Close()
					delete(m.listeners, port)
				}
				continue
			}
			if current != nil {
				current.certificate.Store(certificate)
				current.tlsWarning = ""
			}
		}
		if current != nil {
			delete(m.retries, port)
			continue
		}
		listener, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			recordFailure(b, err)
			continue
		}
		life, cancel := context.WithCancel(context.Background())
		server := &http.Server{Handler: m.handler(b), ReadHeaderTimeout: 10 * time.Second, BaseContext: func(net.Listener) context.Context { return life }}
		entry := &rootPreviewListener{binding: b, server: server, cancel: cancel}
		if secure {
			entry.certificate.Store(certificate)
			origin, _ := url.Parse(b.origin)
			listener = tls.NewListener(listener, entry.tlsConfig(origin.Hostname()))
		}
		delete(m.retries, port)
		m.listeners[port] = entry
		go func() {
			if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("application preview listener unavailable: %v", err)
			}
			entry.cancel()
			m.mu.Lock()
			if m.listeners[port] == entry {
				delete(m.listeners, port)
			}
			m.mu.Unlock()
		}()
	}
	return failures, nil
}
func (m *rootPreviewPorts) handler(b rootPreviewBinding) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// This endpoint terminates the browser connection itself. A caller's
		// forwarded header cannot change the HTTPS login/callback origin.
		r.Header.Del("X-Forwarded-Proto")
		// The application receives the original root path, including Vite internals.
		r.SetPathValue("session_id", b.session)
		r.SetPathValue("port", strconv.Itoa(b.port))
		r.SetPathValue("path", strings.TrimPrefix(r.URL.Path, "/"))
		r = r.WithContext(context.WithValue(r.Context(), rootPreviewKey{}, func() string { return b.origin }))
		m.proxy.Handler().ServeHTTP(w, r)
	})
}
func (m *rootPreviewPorts) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	for port, e := range m.listeners {
		e.cancel()
		_ = e.server.Close()
		delete(m.listeners, port)
	}
}
func (m *rootPreviewPorts) Run(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	defer m.Close()
	lastError := ""
	for {
		failures, err := m.reconcile(ctx, true, time.Now())
		currentError := ""
		if err != nil {
			currentError = err.Error()
		} else if len(failures) > 0 {
			currentError = fmt.Sprint(failures)
		}
		if currentError != "" && currentError != lastError {
			log.Printf("application preview restore pending: %s", currentError)
		}
		lastError = currentError

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Lease mutation remains in Python. Both public requests and runner tools use
// this Go route, so a successful acquire never races an asynchronous bind.
func (m *rootPreviewPorts) Control(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// This boundary parses and may rewrite upstream JSON. The client's
		// compression preference belongs to the final response, not this hop.
		r = r.Clone(r.Context())
		r.Header.Set("Accept-Encoding", "identity")
		captured := &platformResponseWriter{header: http.Header{}}
		next.ServeHTTP(captured, r)
		status := captured.status
		if status == 0 {
			status = 200
		}
		if captured.overflow {
			writeJSONError(w, 502, "预览服务返回结果过大")
			return
		}
		body := captured.body.Bytes()
		if status >= 200 && status < 300 && rootPreviewEnabled() {
			isAcquire := r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/acquire")
			failures, err := m.sync(r.Context())
			if err != nil && !isAcquire {
				writeJSONError(w, 503, "预览入口暂不可用，请检查服务状态")
				return
			}
			if r.Method == http.MethodGet {
				var payload map[string]json.RawMessage
				if json.Unmarshal(body, &payload) != nil {
					writeJSONError(w, 502, "预览列表返回结果无效")
					return
				}
				var ports []map[string]any
				if json.Unmarshal(payload["ports"], &ports) != nil {
					writeJSONError(w, 502, "预览列表返回结果无效")
					return
				}
				changed := false
				for _, entry := range ports {
					number, ok := entry["port"].(float64)
					if !ok {
						continue
					}
					port := int(number)
					if entry["access_url"] == nil {
						continue
					}
					m.mu.Lock()
					ready := m.listeners[port] != nil
					m.mu.Unlock()
					if failures[port] != nil || !ready {
						entry["access_url"] = nil
						entry["preview_url"] = nil
						entry["preview_error"] = previewFailureMessage(failures[port])
						changed = true
					}
				}
				if changed {
					payload["ports"], _ = json.Marshal(ports)
					body, _ = json.Marshal(payload)
					captured.header.Set("Content-Length", strconv.Itoa(len(body)))
				}
			}
			if isAcquire {
				var allocation struct {
					Port int `json:"port"`
				}
				if json.Unmarshal(body, &allocation) != nil || allocation.Port < 21000 || allocation.Port > 25000 {
					writeJSONError(w, 502, "预览端口分配结果无效")
					return
				}
				m.mu.Lock()
				ready := m.listeners[allocation.Port] != nil
				m.mu.Unlock()
				if err != nil || failures[allocation.Port] != nil || !ready {
					message := previewFailureMessage(failures[allocation.Port])
					if err != nil {
						message = "预览入口暂不可用，请检查服务状态"
					}
					// Acquire creates a fresh lease. Compensate through the existing
					// owner-checked release route, not a second lease authority.
					ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
					release := r.Clone(ctx)
					release.Method = http.MethodDelete
					release.URL.Path = strings.TrimSuffix(r.URL.Path, "/acquire") + "/" + strconv.Itoa(allocation.Port)
					release.URL.RawPath = ""
					release.RequestURI = release.URL.RequestURI()
					release.Body, release.ContentLength, release.GetBody = nil, 0, nil
					release.Header = r.Header.Clone()
					release.Header.Del("Content-Type")
					release.Header.Del("Content-Length")
					release.TransferEncoding = nil
					release.SetPathValue("host_port", strconv.Itoa(allocation.Port))
					result := &platformResponseWriter{header: http.Header{}}
					next.ServeHTTP(result, release)
					cancel()
					if result.status >= 200 && result.status < 300 {
						writeJSONError(w, 503, fmt.Sprintf("%s；端口 %d 本次分配已撤销", message, allocation.Port))
					} else {
						// Release may refuse a running app. Keep its port actionable.
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(503)
						_ = json.NewEncoder(w).Encode(map[string]any{"detail": "预览入口不可用，端口仍由当前应用持有；请停止服务后归还该端口", "port": allocation.Port, "lease_retained": true})
					}
					return
				}
			}
		}
		for key, values := range captured.header {
			for _, v := range values {
				w.Header().Add(key, v)
			}
		}
		w.WriteHeader(status)
		_, _ = w.Write(body)
	})
}

func rootPreviewPlatformPath(r *http.Request, path string) string {
	resolve, _ := r.Context().Value(rootPreviewKey{}).(func() string)
	if resolve == nil {
		return path
	}
	origin := resolve()
	if origin == "" {
		return path
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" || parsed.User != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return path
	}
	return strings.TrimRight(origin, "/") + path
}
