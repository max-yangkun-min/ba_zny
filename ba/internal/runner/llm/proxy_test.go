package llm

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTransportPolicyEnvironmentProxy(t *testing.T) {
	// net/http caches proxy environment variables for the process. Each case
	// needs a fresh process, independent of other tests and the caller's env.
	if os.Getenv("LLM_PROXY_TEST") == "" {
		for _, name := range []string{"http", "https", "https-skip-verify", "http-no-proxy", "https-no-proxy", "http-lowercase", "https-reject"} {
			t.Run(name, func(t *testing.T) {
				cmd := exec.Command(os.Args[0], "-test.run=^TestTransportPolicyEnvironmentProxy$", "-test.timeout=15s")
				cmd.Env = append(os.Environ(), "LLM_PROXY_TEST="+name)
				if output, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("proxy subprocess: %v\n%s", err, output)
				}
			})
		}
		return
	}
	name := os.Getenv("LLM_PROXY_TEST")
	secure := strings.HasPrefix(name, "https")
	bypass := strings.Contains(name, "no-proxy")
	reject := strings.Contains(name, "reject")
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "REQUEST_METHOD"} {
		t.Setenv(key, "")
	}

	var originRequests, proxyRequests atomic.Int32
	origin := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		originRequests.Add(1)
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("proxy credentials reached the provider")
		}
		_, _ = io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	}))
	if secure {
		origin.StartTLS()
	} else {
		origin.Start()
	}
	defer origin.Close()
	originURL, _ := url.Parse(origin.URL)
	forward := httputil.NewSingleHostReverseProxy(originURL)
	direct := forward.Director
	forward.Director = func(r *http.Request) {
		direct(r)
		r.Header.Del("Proxy-Authorization")
	}
	forward.Transport = origin.Client().Transport
	if forward.Transport == nil {
		forward.Transport = &http.Transport{}
	}

	const user, password = "proxy-user", "proxy-secret"
	proxyAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+password))
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyRequests.Add(1)
		if r.Header.Get("Proxy-Authorization") != proxyAuth {
			t.Error("proxy did not receive its credentials")
		}
		if reject {
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		if !secure {
			if !r.URL.IsAbs() || r.URL.Host != "example.com" {
				t.Error("HTTP proxy did not receive an absolute provider URL")
			}
			forward.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodConnect || r.Host != "example.com:443" {
			t.Error("HTTPS proxy did not receive CONNECT for the provider")
			http.Error(w, "expected CONNECT", http.StatusBadRequest)
			return
		}
		upstream, err := net.DialTimeout("tcp", originURL.Host, time.Second)
		if err != nil {
			t.Error(err)
			return
		}
		defer upstream.Close()
		conn, buffered, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		fmt.Fprint(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() {
			_, _ = io.Copy(upstream, buffered)
			upstream.Close()
		}()
		_, _ = io.Copy(conn, upstream)
	}))
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL)
	proxyURL.User = url.UserPassword(user, password)
	proxyKey := strings.ToUpper(originURL.Scheme) + "_PROXY"
	if strings.Contains(name, "lowercase") {
		proxyKey = strings.ToLower(proxyKey)
	}
	t.Setenv(proxyKey, proxyURL.String())
	if bypass {
		t.Setenv("NO_PROXY", "example.com")
	}

	client := New()
	defer func() {
		client.HTTP.CloseIdleConnections()
		if client.insecureHTTP != nil {
			client.insecureHTTP.CloseIdleConnections()
		}
	}()
	transport := client.HTTP.Transport.(*http.Transport)
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		// Keep the request host non-loopback so net/http doesn't implicitly
		// bypass the proxy; all actual connections still stay on localhost.
		if strings.HasPrefix(address, "example.com:") {
			address = originURL.Host
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	if secure {
		roots := x509.NewCertPool()
		if !strings.Contains(name, "skip-verify") {
			roots.AddCert(origin.Certificate())
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: roots}
	}
	observed := 0
	client.Observe = func(_ context.Context, attempt Attempt) error {
		observed++
		raw, err := json.Marshal(attempt)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{user, password, proxyAuth} {
			if strings.Contains(string(raw), secret) {
				t.Error("proxy credentials reached payload observation")
			}
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(WithCallIdentity(context.Background(), CallIdentity{SessionID: "proxy-test"}), 5*time.Second)
	defer cancel()
	req := Request{URL: originURL.Scheme + "://example.com/v1/chat/completions", Model: "m"}
	if strings.Contains(name, "skip-verify") {
		verify := false
		req.VerifyTLS = &verify
	}
	message, err := client.Complete(ctx, req, nil)
	if reject {
		if err == nil || originRequests.Load() != 0 {
			t.Fatal("rejected proxy request reached the provider or succeeded")
		}
		for _, secret := range []string{user, password, proxyAuth} {
			if strings.Contains(err.Error(), secret) {
				t.Error("proxy credentials reached the returned error")
			}
		}
	} else if err != nil || message.Content != "ok" || originRequests.Load() != 1 {
		t.Fatalf("provider completion failed: content=%q err=%v requests=%d", message.Content, err, originRequests.Load())
	}
	wantProxy := int32(1)
	if bypass {
		wantProxy = 0
	}
	if proxyRequests.Load() != wantProxy || observed != 1 {
		t.Fatalf("proxy requests=%d, want %d; observations=%d, want 1", proxyRequests.Load(), wantProxy, observed)
	}
}
