// Package auth contains credential verification and the temporary Python bridge.
// The bridge remains wired until the A5 integration (#2466).
package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/admission"
)

var ErrUnauthorized = errors.New("unauthorized")

type UpstreamError struct {
	Status int
	Header http.Header
	Detail string
	Cause  error
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("auth upstream rejected request (%d)", e.Status)
}

func (e *UpstreamError) Unwrap() error { return e.Cause }

type Client struct {
	baseURL string
	http    *http.Client
}

func NewClient(baseURL string, httpClient *http.Client, ttl time.Duration) (*Client, error) {
	u, err := url.Parse(strings.TrimRight(baseURL, "/"))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("invalid auth upstream URL")
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 2 * time.Second}
	}
	return &Client{baseURL: u.String(), http: httpClient}, nil
}

func (c *Client) UserID(ctx context.Context, r *http.Request) (string, error) {
	return c.userID(ctx, r, false)
}

// UserIDWithQueryToken opts a route into the legacy URL-token authentication path.
func (c *Client) UserIDWithQueryToken(ctx context.Context, r *http.Request) (string, error) {
	return c.userID(ctx, r, true)
}

func (c *Client) userID(ctx context.Context, r *http.Request, allowQueryToken bool) (string, error) {
	r = WithoutAppDomainCookies(r)
	auth, cookie := r.Header.Get("Authorization"), r.Header.Get("Cookie")
	query := r.URL.Query().Get("token")
	u := c.baseURL + "/api/internal/whoami"
	if allowQueryToken && query != "" {
		u += "?token=" + url.QueryEscape(query)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return "", &UpstreamError{Status: http.StatusBadGateway}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		var detail struct {
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal(body, &detail)
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests, http.StatusServiceUnavailable:
			return "", &UpstreamError{Status: resp.StatusCode, Header: resp.Header.Clone(), Detail: detail.Detail}
		}
		return "", &UpstreamError{Status: http.StatusBadGateway}
	}
	var payload struct {
		UserID string `json:"user_id"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || payload.UserID == "" {
		return "", &UpstreamError{Status: http.StatusBadGateway}
	}
	if !admission.AdmitVerifiedUser(r.Context(), payload.UserID) {
		return "", &UpstreamError{
			Status: http.StatusTooManyRequests,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: admission.BusyDetail,
		}
	}
	return payload.UserID, nil
}
