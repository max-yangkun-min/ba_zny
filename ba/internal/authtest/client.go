// Package authtest adapts the existing HTTP identity fixtures into an injected resolver.
package authtest

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

type resolver struct {
	baseURL string
	http    *http.Client
}

func NewClient(baseURL string, httpClient *http.Client) (*auth.Client, error) {
	u, err := url.Parse(strings.TrimRight(baseURL, "/"))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("invalid test upstream URL")
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 2 * time.Second}
	}
	return auth.NewClient(&resolver{baseURL: u.String(), http: httpClient}), nil
}

func (c *resolver) ResolveUserID(ctx context.Context, r *http.Request, allowQueryToken bool) (string, error) {
	r = auth.WithoutAppDomainCookies(r)
	authorization, cookie := r.Header.Get("Authorization"), r.Header.Get("Cookie")
	query := r.URL.Query().Get("token")
	u := c.baseURL + "/api/internal/whoami"
	if allowQueryToken && query != "" {
		u += "?token=" + url.QueryEscape(query)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		req.Header.Set("Origin", origin)
	}
	req.Header.Set("X-Request-ID", r.Header.Get("X-Request-ID"))
	resp, err := c.http.Do(req)
	if err != nil {
		return "", &auth.UpstreamError{Status: http.StatusBadGateway}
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
			return "", &auth.UpstreamError{Status: resp.StatusCode, Header: resp.Header.Clone(), Detail: detail.Detail}
		}
		return "", &auth.UpstreamError{Status: http.StatusBadGateway}
	}
	var payload struct {
		UserID string `json:"user_id"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || payload.UserID == "" {
		return "", &auth.UpstreamError{Status: http.StatusBadGateway}
	}
	accesslog.SetIdentity(r.Context(), payload.UserID, "bridge")
	if !admission.AdmitVerifiedUser(r.Context(), payload.UserID) {
		return "", &auth.UpstreamError{
			Status: http.StatusTooManyRequests,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: admission.BusyDetail,
		}
	}
	return payload.UserID, nil
}
