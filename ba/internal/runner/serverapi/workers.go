package serverapi

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

// GatewayPythonPrefix reuses the existing service-authenticated control plane
// on both the packaged single listener and the development private listener.
const GatewayPythonPrefix = "/api/internal/runner/python"

// NewGateway keeps Python queries and Go domain calls on their private paths.
func NewGateway(baseURL string, key []byte) (*Client, error) {
	c, err := New(baseURL, key)
	if err != nil {
		return nil, err
	}
	c.baseURL += GatewayPythonPrefix
	c.EnablePluginGateway(baseURL)
	return c, nil
}

// workerPool is shared by Client copies. Only TCP connection establishment can
// fail over: an HTTP request that reached a worker is never replayed elsewhere.
type workerPool struct {
	urls      []*url.URL
	addresses []string
	next      atomic.Uint64
}

func NewPool(workers []string, key []byte) (*Client, error) {
	if len(workers) == 0 {
		return nil, errors.New("Python workers are required")
	}
	c, err := New(workers[0], key)
	if err != nil {
		return nil, err
	}
	pool := &workerPool{}
	for _, raw := range workers {
		u, err := url.Parse(strings.TrimRight(raw, "/"))
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			return nil, errors.New("invalid Python worker URL")
		}
		if len(pool.urls) > 0 && (u.Hostname() != pool.urls[0].Hostname() || u.Scheme != pool.urls[0].Scheme) {
			return nil, errors.New("Python workers must share a hostname and scheme")
		}
		port := u.Port()
		if port == "" {
			port = "80"
			if u.Scheme == "https" {
				port = "443"
			}
		}
		pool.urls = append(pool.urls, u)
		pool.addresses = append(pool.addresses, net.JoinHostPort(u.Hostname(), port))
	}
	c.pool = pool
	transport := c.http.Transport.(*http.Transport)
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		first := -1
		for i, a := range pool.addresses {
			if address == a {
				first = i
				break
			}
		}
		if first < 0 {
			return dialer.DialContext(ctx, network, address)
		}
		var err error
		for offset := range pool.addresses {
			var conn net.Conn
			conn, err = dialer.DialContext(ctx, network, pool.addresses[(first+offset)%len(pool.addresses)])
			if err == nil {
				return conn, nil
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		}
		return nil, err
	}
	return c, nil
}

func (c *Client) requestBase() string {
	// Plugin/platform calls deliberately copy Client and replace baseURL with the
	// Go gateway authority. Those calls must never enter the Python worker pool.
	if c.pool == nil || c.baseURL != c.pool.urls[0].String() {
		return c.baseURL
	}
	return c.pool.pick().String()
}
func (p *workerPool) pick() *url.URL { return p.urls[(p.next.Add(1)-1)%uint64(len(p.urls))] }

// PythonHandler serves only the authenticated private gateway. Device/replay
// callbacks stay on the existing capability worker; stateless queries use the pool.
func (c *Client) PythonHandler(retainedWorker string) (http.Handler, error) {
	retained, err := New(retainedWorker, c.key)
	if err != nil {
		return nil, err
	}
	target, err := url.Parse(retainedWorker)
	if err != nil {
		return nil, err
	}
	stable := httputil.NewSingleHostReverseProxy(target)
	stable.Transport = retained.http.Transport
	pooled := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		target := c.baseURL
		if c.pool != nil {
			target = c.pool.pick().String()
		}
		u, _ := url.Parse(target)
		r.Out.URL.Scheme = u.Scheme
		r.Out.URL.Host = u.Host
		r.Out.Host = u.Host
		r.Out.URL.RawQuery = r.In.URL.RawQuery
		r.SetXForwarded()
	}, Transport: c.http.Transport, FlushInterval: -1}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/daemon/") || r.URL.Path == "/internal/runner/session-maintenance" {
			stable.ServeHTTP(w, r)
			return
		}
		pooled.ServeHTTP(w, r)
	}), nil
}
