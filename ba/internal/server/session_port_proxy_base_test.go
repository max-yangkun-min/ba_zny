package server

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func rootPreviewFixture(t *testing.T, app http.HandlerFunc) (*rootPreviewPorts, *portProxyFixture, int) {
	t.Helper()
	t.Setenv("BLADE_APP_DOMAIN", "")
	t.Setenv("BLADE_PUBLIC_API_URL", "http://localhost:8020")
	t.Setenv("BLADE_SERVICE_AGENT_URL", "")
	f := newPortProxyFixture(t, app)
	port := 0
	for candidate := 21000; candidate <= 25000; candidate++ {
		listener, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(candidate))
		if err == nil {
			port = candidate
			listener.Close()
			break
		}
	}
	if port == 0 {
		t.Fatal("no QA preview port available")
	}
	for _, statement := range []string{
		`CREATE TABLE agent_board_session(project_id INTEGER,session_id TEXT)`,
		`CREATE TABLE app_dev_port_lease(host_id TEXT,scope_kind TEXT,scope_id TEXT,runtime_user_id TEXT,host_port INTEGER)`,
		fmt.Sprintf(`UPDATE sandbox_port_pool SET host_port=%d`, port),
		fmt.Sprintf(`INSERT INTO app_dev_port_lease VALUES('test-host','session','owned','user-1',%d)`, port),
	} {
		if _, err := f.proxy.db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	f.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return f.upstream.URL, "subject", "node-token", nil
	}
	manager := newRootPreviewPorts(f.proxy, t.TempDir())
	manager.endpointsPath = filepath.Join(t.TempDir(), "endpoints.json")
	t.Cleanup(manager.Close)
	return manager, f, port
}
func rootRequest(t *testing.T, port int, path string) *http.Request {
	t.Helper()
	req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d%s", port, path), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", "blade_token=cookie-value; app=keep")
	return req
}
func TestRootPreviewKeepsApplicationPathsWithoutRetries(t *testing.T) {
	calls := 0
	manager, _, port := rootPreviewFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if !strings.HasPrefix(r.URL.Path, "/api/preview/subject/") {
			t.Errorf("not routed via BSS: %s", r.URL)
		}
		if r.Header.Get("Cookie") != "app=keep" || r.Header.Get("Authorization") != "Bearer node-token" {
			t.Error("credential boundary changed")
		}
		if strings.HasSuffix(r.URL.Path, "/not-found") {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(r.URL.Path + "?" + r.URL.RawQuery))
	})
	if failed, err := manager.sync(context.Background()); err != nil || len(failed) != 0 {
		t.Fatalf("sync %v %v", failed, err)
	}
	client := &http.Client{Timeout: time.Second}
	for _, path := range []string{"/", "/@vite/client", "/src/main.js", "/assets/style.css?direct", "/app/deep/link", "/not-found"} {
		response, err := client.Do(rootRequest(t, port, path))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if path == "/not-found" {
			if response.StatusCode != 404 {
				t.Fatal(response.StatusCode)
			}
			continue
		}
		if !strings.Contains(string(body), fmt.Sprintf("/api/preview/subject/%d%s", port, strings.Split(path, "?")[0])) {
			t.Fatalf("path rewritten: %s", body)
		}
	}
	if calls != 6 {
		t.Fatalf("application requests replayed: %d", calls)
	}
}
func TestRootPreviewReleaseClosesUpgradedConnectionAndRestoresLease(t *testing.T) {
	manager, f, port := rootPreviewFixture(t, hijackingEcho(t))
	if failed, err := manager.sync(context.Background()); err != nil || len(failed) != 0 {
		t.Fatalf("sync %v %v", failed, err)
	}
	connection, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	fmt.Fprintf(connection, "GET /socket HTTP/1.1\r\nHost: localhost:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: blade_token=cookie-value\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", port)
	reader := bufio.NewReader(connection)
	line, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(line, "101") {
		t.Fatalf("upgrade %q %v", line, err)
	}
	for {
		line, err = reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(line) == "" {
			break
		}
	}
	connection.Write([]byte("ping\n"))
	line, err = reader.ReadString('\n')
	if err != nil || line != "echo:ping\n" {
		t.Fatalf("stream %q %v", line, err)
	}
	if _, err := f.proxy.db.Exec(`DELETE FROM app_dev_port_lease`); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	connection.SetReadDeadline(time.Now().Add(time.Second))
	if _, err = reader.ReadString('\n'); err == nil {
		t.Fatal("released WebSocket remained usable")
	} else if e, ok := err.(net.Error); ok && e.Timeout() {
		t.Fatal("released WebSocket was not closed")
	}
	if _, err := f.proxy.db.Exec(fmt.Sprintf(`INSERT INTO app_dev_port_lease VALUES('test-host','project','42','user-1',%d); INSERT INTO agent_board_session VALUES(42,'desktop')`, port)); err != nil {
		t.Fatal(err)
	}
	restored := newRootPreviewPorts(f.proxy, t.TempDir())
	defer restored.Close()
	if failed, err := restored.sync(context.Background()); err != nil || len(failed) != 0 {
		t.Fatalf("restore %v %v", failed, err)
	}
	if restored.listeners[port].binding.session != "desktop" {
		t.Fatal("project lease was not restored")
	}
}
func TestRootPreviewSyncFailureCompensatesAcquisition(t *testing.T) {
	for _, releaseStatus := range []int{http.StatusNoContent, http.StatusConflict} {
		t.Run(strconv.Itoa(releaseStatus), func(t *testing.T) {
			manager, f, port := rootPreviewFixture(t, func(http.ResponseWriter, *http.Request) {
				t.Error("failed allocation reached application")
			})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			releases := 0
			control := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodDelete {
					releases++
					if r.Context().Err() != nil || r.URL.Path != fmt.Sprintf("/api/sessions/owned/ports/%d", port) || r.PathValue("host_port") != strconv.Itoa(port) || r.Header.Get("Authorization") != "Bearer owner" {
						t.Errorf("rollback lost live context, owner or lease: %s %v", r.URL, r.Context().Err())
					}
					if releaseStatus == http.StatusNoContent {
						if _, err := f.proxy.db.ExecContext(r.Context(), `DELETE FROM app_dev_port_lease WHERE host_port=? AND runtime_user_id=?`, port, "user-1"); err != nil {
							t.Fatal(err)
						}
					}
					w.WriteHeader(releaseStatus)
					return
				}
				// The fixture has a committed lease. Cancellation makes the
				// following bindings query fail before any listener is created.
				fmt.Fprintf(w, `{"port":%d}`, port)
				cancel()
			}))
			request := httptest.NewRequest(http.MethodPost, "/api/sessions/owned/ports/acquire", nil).WithContext(ctx)
			request.Header.Set("Authorization", "Bearer owner")
			response := httptest.NewRecorder()
			control.ServeHTTP(response, request)
			if response.Code != http.StatusServiceUnavailable || releases != 1 {
				t.Fatalf("sync failure skipped rollback: %d %d %s", response.Code, releases, response.Body.String())
			}
			var leases int
			if err := f.proxy.db.QueryRow(`SELECT COUNT(*) FROM app_dev_port_lease`).Scan(&leases); err != nil {
				t.Fatal(err)
			}
			if releaseStatus == http.StatusNoContent {
				if leases != 0 || !strings.Contains(response.Body.String(), "已撤销") {
					t.Fatalf("compensated lease remained: %d %s", leases, response.Body.String())
				}
			} else {
				var retained struct {
					Port     int  `json:"port"`
					Retained bool `json:"lease_retained"`
				}
				if leases != 1 || json.Unmarshal(response.Body.Bytes(), &retained) != nil || retained.Port != port || !retained.Retained {
					t.Fatalf("retained lease hidden: %d %s", leases, response.Body.String())
				}
			}
		})
	}
}

func TestRootPreviewControlParsesJSONWithClientCompression(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			manager, _, port := rootPreviewFixture(t, func(http.ResponseWriter, *http.Request) {
				t.Error("port control unexpectedly reached the application")
			})
			encodings := make(chan string, 1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamEncoding := r.Header.Get("Accept-Encoding")
				encodings <- upstreamEncoding
				w.Header().Set("Content-Type", "application/json")
				body := fmt.Sprintf(`{"port":%d,"ports":[{"port":%d,"access_url":"http://localhost:%d/"}]}`, port, port, port)
				if strings.Contains(upstreamEncoding, "gzip") {
					w.Header().Set("Content-Encoding", "gzip")
					compressed := gzip.NewWriter(w)
					_, _ = io.WriteString(compressed, body)
					_ = compressed.Close()
					return
				}
				_, _ = io.WriteString(w, body)
			}))
			defer upstream.Close()
			target, err := url.Parse(upstream.URL)
			if err != nil {
				t.Fatal(err)
			}
			control := manager.Control(newCORSStrippingReverseProxy(target))
			path := "/api/sessions/owned/ports"
			if method == http.MethodPost {
				path += "/acquire"
			}
			request := httptest.NewRequest(method, path, nil)
			request.Header.Set("Accept-Encoding", "gzip")
			response := httptest.NewRecorder()
			control.ServeHTTP(response, request)
			if response.Code != http.StatusOK || !json.Valid(response.Body.Bytes()) {
				t.Fatalf("compressed client broke JSON control: %d %s", response.Code, response.Body.String())
			}
			upstreamEncoding := <-encodings
			if upstreamEncoding != "identity" || response.Header().Get("Content-Encoding") != "" {
				t.Fatalf("upstream=%q response encoding=%q", upstreamEncoding, response.Header().Get("Content-Encoding"))
			}
			if request.Header.Get("Accept-Encoding") != "gzip" {
				t.Fatal("control mutated the caller's compression preference")
			}
		})
	}
}

func TestRootPreviewOccupiedPortAndUnauthenticatedAccess(t *testing.T) {
	manager, f, port := rootPreviewFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unauthorized app request") })
	// Match the production wildcard listener on both IPv4 and IPv6 hosts.
	busy, err := net.Listen("tcp", ":"+strconv.Itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	failed, err := manager.sync(context.Background())
	if err != nil || failed[port] == nil {
		t.Fatalf("busy port not isolated %v %v", failed, err)
	}
	released := false
	allocate := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			if r.URL.Path != fmt.Sprintf("/api/sessions/owned/ports/%d", port) || r.PathValue("host_port") != strconv.Itoa(port) || r.Header.Get("Authorization") != "Bearer owner" {
				t.Errorf("compensation lost owner or lease: %s %v", r.URL, r.Header)
			}
			released = true
			w.WriteHeader(http.StatusNoContent)
			return
		}
		fmt.Fprintf(w, `{"port":%d}`, port)
	}))
	allocation := httptest.NewRecorder()
	acquire := httptest.NewRequest("POST", "/api/sessions/owned/ports/acquire", nil)
	acquire.Header.Set("Authorization", "Bearer owner")
	allocate.ServeHTTP(allocation, acquire)
	if allocation.Code != 503 || !released || !strings.Contains(allocation.Body.String(), "已撤销") {
		t.Fatal("occupied port was advertised as ready")
	}
	// If an application started before compensation, release may refuse it.
	// Preserve a discoverable lease instead of silently leaking an allocation.
	retained := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusConflict)
			return
		}
		fmt.Fprintf(w, `{"port":%d}`, port)
	}))
	failure := httptest.NewRecorder()
	retained.ServeHTTP(failure, acquire.Clone(context.Background()))
	var retainedLease struct {
		Port     int  `json:"port"`
		Retained bool `json:"lease_retained"`
	}
	if failure.Code != 503 || json.Unmarshal(failure.Body.Bytes(), &retainedLease) != nil || retainedLease.Port != port || !retainedLease.Retained {
		t.Fatalf("retained lease hidden: %d %s", failure.Code, failure.Body.String())
	}
	listing := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"ports":[{"port":%d,"access_url":"http://localhost:%d/"}]}`, port, port)
	}))
	list := httptest.NewRecorder()
	listing.ServeHTTP(list, httptest.NewRequest("GET", "/api/sessions/owned/ports", nil))
	var listed struct {
		Ports []struct {
			URL   *string `json:"access_url"`
			Error string  `json:"preview_error"`
		}
	}
	if list.Code != 200 || json.Unmarshal(list.Body.Bytes(), &listed) != nil || len(listed.Ports) != 1 || listed.Ports[0].URL != nil || listed.Ports[0].Error == "" {
		t.Fatalf("unavailable preview link leaked: %d %s", list.Code, list.Body.String())
	}
	busy.Close()
	if failed, err = manager.sync(context.Background()); err != nil || len(failed) != 0 {
		t.Fatalf("recovery %v %v", failed, err)
	}
	dir := filepath.Join(manager.workspace, ".resource-meta", "owned")
	os.MkdirAll(dir, 0700)
	os.WriteFile(filepath.Join(dir, "access-host.json"), []byte(`{"scheme":"http","host":"localhost","port":8020}`), 0600)
	if failed, err := manager.sync(context.Background()); err != nil || len(failed) != 0 {
		t.Fatalf("origin sync %v %v", failed, err)
	}
	request := rootRequest(t, port, "/")
	request.Header.Del("Cookie")
	request.Header.Set("Accept", "text/html")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if response.StatusCode != 401 || !strings.Contains(string(body), "http://localhost:8020/api/auth/login?") {
		t.Fatalf("login points at app: %d %s", response.StatusCode, body)
	}
	control := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(403) }))
	req := httptest.NewRequest("POST", "/api/sessions/owned/ports/acquire", nil)
	rec := httptest.NewRecorder()
	control.ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatal("lease rejection was hidden")
	}
	_ = f
}
func TestPortProxyApplicationQueryKeepsHMRTokenButRemovesPlatformSecrets(t *testing.T) {
	fixture := newPortProxyFixture(t, okHandler)
	jwt := func(payload string) string {
		return "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"
	}
	for _, tc := range []struct {
		token string
		keep  bool
	}{
		{"vite-private-token", true}, {"platform-pat", false}, {"cookie-value", false}, {"sk-blade-other-secret", false},
		{jwt(`{"aud":"blade-os"}`), false}, {jwt(`{"aud":"my-application"}`), true},
	} {
		t.Run(fmt.Sprint(tc.keep, tc.token[:8]), func(t *testing.T) {
			req := fixture.request(t, http.MethodGet, "socket", nil)
			req.Header.Set("Cookie", "blade_token=cookie-value")
			req.URL.RawQuery = "token=" + url.QueryEscape(tc.token) + "&flag&mode=a%20b"
			got := fixture.proxy.applicationQuery(req, appVisitor{platformToken: "platform-pat"})
			parsed, _ := url.ParseQuery(got)
			if (parsed.Get("token") != "") != tc.keep {
				t.Fatalf("wrong query credential boundary keep=%v", tc.keep)
			}
			if !strings.Contains(got, "flag&mode=a%20b") {
				t.Fatal("application query encoding changed")
			}
		})
	}
}
func TestPortProxyDoesNotRetryMutatingApplicationRequests(t *testing.T) {
	calls := 0
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Location", r.URL.Path)
		w.WriteHeader(302)
	})
	fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return fixture.upstream.URL, "subject", "node-token", nil
	}
	res := fixture.serve(fixture.request(t, http.MethodPost, "save", strings.NewReader("data")))
	if res.Code != 302 || calls != 1 {
		t.Fatalf("mutating request retried: status=%d calls=%d", res.Code, calls)
	}
}
func TestPortProxySimpleApplicationUsesOneRequest(t *testing.T) {
	calls := 0
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) { calls++; _, _ = w.Write([]byte("simple")) })
	fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return fixture.upstream.URL, "subject", "node-token", nil
	}
	if res := fixture.serve(fixture.request(t, http.MethodGet, "index.html", nil)); res.Code != 200 || calls != 1 {
		t.Fatalf("simple app status=%d calls=%d", res.Code, calls)
	}
}

// Issue real certificates to test verified HTTPS, including reloads. Trust is
// explicit in the client; these tests never disable hostname/chain verification.
func previewTestCertificate(t *testing.T, host string, expires time.Time) ([]byte, []byte, *x509.Certificate) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: host}, NotBefore: time.Now().Add(-time.Hour), NotAfter: expires, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true, IsCA: true}
	if ip := net.ParseIP(host); ip != nil {
		cert.IPAddresses = []net.IP{ip}
	} else {
		cert.DNSNames = []string{host}
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), parsed
}
func TestRootPreviewHTTPSVerifiedCookieWebSocketAndReload(t *testing.T) {
	manager, _, port := rootPreviewFixture(t, hijackingEcho(t))
	t.Setenv("BLADE_PUBLIC_API_URL", "https://127.0.0.1:8020/platform")
	dir := t.TempDir()
	certPath, keyPath := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	t.Setenv("BLADE_PREVIEW_TLS_CERT_FILE", certPath)
	t.Setenv("BLADE_PREVIEW_TLS_KEY_FILE", keyPath)
	roots := x509.NewCertPool()
	var serial string
	writePair := func(host string) {
		cert, key, parsed := previewTestCertificate(t, host, time.Now().Add(time.Hour))
		if err := os.WriteFile(certPath, cert, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(keyPath, key, 0600); err != nil {
			t.Fatal(err)
		}
		roots.AddCert(parsed)
		serial = parsed.SerialNumber.String()
	}
	sync := func() {
		t.Helper()
		if failed, err := manager.sync(context.Background()); err != nil || len(failed) != 0 {
			t.Fatalf("TLS sync %v %v", failed, err)
		}
	}
	writePair("127.0.0.1")
	sync()
	dial := func() *tls.Conn {
		t.Helper()
		conn, err := tls.DialWithDialer(&net.Dialer{Timeout: time.Second}, "tcp", fmt.Sprintf("127.0.0.1:%d", port), &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12})
		if err != nil {
			t.Fatal(err)
		}
		if conn.ConnectionState().PeerCertificates[0].SerialNumber.String() != serial {
			t.Fatal("stale certificate")
		}
		return conn
	}
	conn := dial()
	defer conn.Close()
	fmt.Fprintf(conn, "GET /socket?token=hmr HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: blade_token=cookie-value; app=keep\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", port)
	reader := bufio.NewReader(conn)
	line, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(line, "101") {
		t.Fatalf("TLS upgrade %q %v", line, err)
	}
	for {
		line, err = reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(line) == "" {
			break
		}
	}
	oldSerial := serial
	writePair("127.0.0.1")
	sync()
	if oldSerial == serial {
		t.Fatal("test certificates not rotated")
	}
	probe := dial()
	probe.Close()
	// A partial replacement keeps the same listener's last valid certificate.
	if err := os.WriteFile(keyPath, []byte("partial replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	sync()
	probe = dial()
	probe.Close()
	// Certificate renewal does not interrupt an already upgraded application.
	conn.SetDeadline(time.Now().Add(time.Second))
	fmt.Fprint(conn, "ping\n")
	if line, err := reader.ReadString('\n'); err != nil || line != "echo:ping\n" {
		t.Fatalf("renewal broke stream %q %v", line, err)
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}, Timeout: time.Second}
	defer client.CloseIdleConnections()
	request := rootRequest(t, port, "/")
	request.URL.Scheme = "https"
	request.Header.Del("Cookie")
	request.Header.Set("Accept", "text/html")
	request.Header.Set("X-Forwarded-Proto", "http")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != 401 || !strings.Contains(string(body), "https://127.0.0.1:8020/platform/api/auth/login?") || !strings.Contains(string(body), "https%3A%2F%2F127.0.0.1") {
		t.Fatalf("TLS login/callback %d %s", response.StatusCode, body)
	}
}
func TestRootPreviewHTTPSUnavailableNeverDowngradesOrLeaksLease(t *testing.T) {
	manager, _, port := rootPreviewFixture(t, okHandler)
	t.Setenv("BLADE_PUBLIC_API_URL", "https://127.0.0.1:8020")
	dir := t.TempDir()
	certPath, keyPath := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	t.Setenv("BLADE_PREVIEW_TLS_CERT_FILE", certPath)
	t.Setenv("BLADE_PREVIEW_TLS_KEY_FILE", keyPath)
	for _, host := range []string{"", "wrong.example.com", "127.0.0.1"} {
		if host != "" {
			expires := time.Now().Add(time.Hour)
			if host == "127.0.0.1" {
				expires = time.Now().Add(-time.Minute)
			}
			cert, key, _ := previewTestCertificate(t, host, expires)
			os.WriteFile(certPath, cert, 0600)
			os.WriteFile(keyPath, key, 0600)
		}
		failed, err := manager.sync(context.Background())
		if err != nil || failed[port] != errPreviewTLS || manager.listeners[port] != nil {
			t.Fatalf("bad TLS advertised: %v %v", failed, err)
		}
	}
	released := false
	control := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			released = true
			w.WriteHeader(204)
			return
		}
		fmt.Fprintf(w, `{"port":%d}`, port)
	}))
	result := httptest.NewRecorder()
	control.ServeHTTP(result, httptest.NewRequest("POST", "/api/sessions/owned/ports/acquire", nil))
	if result.Code != 503 || !released || !strings.Contains(result.Body.String(), "HTTPS") {
		t.Fatalf("TLS compensation %d %s", result.Code, result.Body.String())
	}
	listing := manager.Control(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"ports":[{"port":%d,"access_url":"https://127.0.0.1:%d/"}]}`, port, port)
	}))
	result = httptest.NewRecorder()
	listing.ServeHTTP(result, httptest.NewRequest("GET", "/api/sessions/owned/ports", nil))
	if result.Code != 200 || !strings.Contains(result.Body.String(), `"access_url":null`) || !strings.Contains(result.Body.String(), "HTTPS") {
		t.Fatalf("TLS list %d %s", result.Code, result.Body.String())
	}
}
func TestRootPreviewPublishedOriginPriority(t *testing.T) {
	manager, _, port := rootPreviewFixture(t, okHandler)
	t.Setenv("BLADE_PUBLIC_API_URL", "")
	if err := os.WriteFile(manager.endpointsPath, []byte(`{"services":{"agent":"https://public.example.com/base/"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got := manager.platformOrigin("owned"); got != "https://public.example.com/base" {
		t.Fatal(got)
	}
	t.Setenv("BLADE_PUBLIC_API_URL", "https://override.example.com")
	if got := manager.platformOrigin("owned"); got != "https://override.example.com" {
		t.Fatal(got)
	}
	t.Setenv("BLADE_PUBLIC_API_URL", "https://user:secret@wrong.example.com")
	if got := manager.platformOrigin("owned"); got != "" {
		t.Fatal("invalid public configuration fell back", got)
	}
	if failed, err := manager.sync(context.Background()); err != nil || failed[port] != errPreviewOrigin || manager.listeners[port] != nil {
		t.Fatalf("unknown origin used plaintext listener: %v %v", failed, err)
	}
}

func TestRootPreviewRebindBackoffResetsAfterRecovery(t *testing.T) {
	manager, _, port := rootPreviewFixture(t, func(http.ResponseWriter, *http.Request) {})
	addr := ":" + strconv.Itoa(port)
	busy, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	now := time.Now()
	reconcile := func(at time.Time) error {
		t.Helper()
		failures, err := manager.reconcile(context.Background(), true, at)
		if err != nil {
			t.Fatal(err)
		}
		return failures[port]
	}
	for _, delay := range []time.Duration{2, 4, 8, 16, 30, 30} {
		if err := reconcile(now); err == nil {
			t.Fatal("occupied port reported as restored")
		}
		next := now.Add(delay * time.Second)
		if retry := manager.retries[port]; !retry.next.Equal(next) {
			t.Fatalf("retry after %v, want %v seconds", retry.next.Sub(now), delay)
		}
		if err := reconcile(next.Add(-time.Millisecond)); err == nil || !manager.retries[port].next.Equal(next) {
			t.Fatal("port retried before its deadline")
		}
		now = next
	}
	busy.Close()
	if err := reconcile(now); err != nil || manager.listeners[port] == nil || len(manager.retries) != 0 {
		t.Fatalf("port did not recover and reset: %v", err)
	}

}
