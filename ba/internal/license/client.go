// Package license provides the machine license gate independently of Python.
// Call Require only after identity verification, user provisioning and admission.
package license

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

var (
	ErrDenied = errors.New("license unavailable or invalid")
	ErrBusy   = errors.New("license waiter capacity exhausted")
	ErrClosed = errors.New("license client closed")
)

const (
	maxCache   = 4096
	maxWaiters = 256
	cacheTTL   = 300 * time.Second
)

type flight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	valid   bool
	checked time.Time
}
type Client struct {
	work              sync.WaitGroup
	url, serviceToken string
	http              *http.Client
	mu                sync.Mutex
	cache             map[[32]byte]time.Time
	active            *flight
	closed            bool
	now               func() time.Time
}

// New uses the existing service environment settings when arguments are empty.
// Its private transport ignores shell proxies and never follows redirects with
// the service credential. Close releases its idle connections and active work.
func New(baseURL, serviceToken string) *Client {
	if baseURL == "" {
		baseURL = os.Getenv("BLADE_SERVICE_OAUTH_URL")
	}
	if serviceToken == "" {
		serviceToken = os.Getenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.MaxConnsPerHost = 1
	return &Client{url: strings.TrimRight(baseURL, "/"), serviceToken: serviceToken,
		http:  &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		cache: make(map[[32]byte]time.Time), now: time.Now}
}

// Require returns ErrDenied for unknown/invalid license, ErrBusy on bounded
// admission failure, or the caller's context error. It never verifies identity.
func (c *Client) Require(ctx context.Context, token string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return ErrClosed
	}
	if devUnlocked(c.now()) {
		c.mu.Unlock()
		return nil
	}
	key := sha256.Sum256([]byte(token))
	if until := c.cache[key]; until.After(c.now()) {
		c.mu.Unlock()
		return nil
	}
	delete(c.cache, key)
	f := c.active
	if f == nil {
		callCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		f = &flight{done: make(chan struct{}), cancel: cancel}
		c.active = f
		c.work.Add(1)
		go c.validate(callCtx, f)
	}
	if f.waiters >= maxWaiters {
		c.mu.Unlock()
		return ErrBusy
	}
	f.waiters++
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		f.waiters--
		if f.waiters == 0 {
			f.cancel()
			if c.active == f {
				c.active = nil
			}
		}
	}()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-f.done:
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrClosed
	}
	if !f.valid {
		return ErrDenied
	}
	// Anchor grace to the actual check, never to a delayed waiter's wakeup.
	until := f.checked.Add(cacheTTL)
	if exp, ok := tokenExpiry(token); ok && exp.Before(until) {
		until = exp
	}
	if !until.After(c.now()) {
		// An already expired token can pass a fresh license check (identity's clock
		// tolerance belongs to the verifier), but cannot acquire any cached grace.
		if !f.checked.Add(cacheTTL).After(c.now()) {
			return ErrDenied
		}
		return nil
	}
	if len(c.cache) >= maxCache {
		var oldest [32]byte
		var earliest time.Time
		for k, expiry := range c.cache {
			if earliest.IsZero() || expiry.Before(earliest) {
				oldest, earliest = k, expiry
			}
		}
		delete(c.cache, oldest)
	}
	c.cache[key] = until
	return nil
}

func (c *Client) validate(ctx context.Context, f *flight) {
	defer c.work.Done()
	defer f.cancel()
	valid := false
	if c.url != "" {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url+"/api/v1/license/validate", nil)
		if err == nil {
			if c.serviceToken != "" {
				req.Header.Set("Authorization", "Bearer "+c.serviceToken)
			}
			resp, err := c.http.Do(req)
			if err == nil {
				// Drain bounded error bodies too so outages can reuse HTTP/1
				// connections. Oversized responses deliberately lose reuse.
				body, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
				resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					var result struct {
						State    string `json:"state"`
						Validate bool   `json:"validate"`
					}
					valid = err == nil && len(body) <= 65536 && json.Unmarshal(body, &result) == nil && result.State == "valid" && result.Validate
				}
			}
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	f.valid = valid && ctx.Err() == nil
	f.checked = c.now()
	if c.active == f {
		c.active = nil
	}
	close(f.done)
}

func (c *Client) Close() error {
	c.mu.Lock()
	c.closed = true
	clear(c.cache)
	if c.active != nil {
		c.active.cancel()
		c.active = nil
	}
	c.mu.Unlock()
	c.work.Wait()
	c.http.CloseIdleConnections()
	return nil
}

// Unverified exp can only shorten grace; it never authenticates a token.
func tokenExpiry(token string) (time.Time, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false
	}
	data, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return time.Time{}, false
	}
	var claims map[string]json.RawMessage
	if json.Unmarshal(data, &claims) != nil {
		return time.Time{}, false
	}
	var exp float64
	if json.Unmarshal(claims["exp"], &exp) != nil || string(claims["exp"]) == "null" || math.IsInf(exp, 0) || math.IsNaN(exp) {
		return time.Time{}, false
	}
	// Avoid undefined float-to-int conversion for far future numeric claims.
	if exp >= float64(math.MaxInt64) {
		return time.Time{}, false
	}
	if exp <= float64(math.MinInt64) {
		return time.Unix(0, 0), true
	}
	sec, frac := math.Modf(exp)
	return time.Unix(int64(sec), int64(frac*1e9)), true
}
