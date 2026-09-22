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

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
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

// IdentityResolver performs the complete local authentication chain that
// replaces the Python whoami bridge: credential selection and verification,
// local revocation, BA user resolution, verified-user admission and license.
//
// Client keeps both paths behind one method so the cut-over (#2466, gated on
// the #2467 acceptance) is a single change at assembly instead of an edit in
// every middleware and handler.
type IdentityResolver interface {
	ResolveUserID(ctx context.Context, r *http.Request, allowQueryToken bool) (string, error)
}

// CredentialResolver is the optional richer form of IdentityResolver. A route
// that has to act on the caller's behalf against another service needs the
// credential itself, not just the resulting BA id. Only the local chain can
// provide it: the Python bridge answers with an id and nothing else.
//
// Nothing receives the credential implicitly. There is no context key for it,
// so a handler that does not call UserIDWithCredential cannot reach it by
// accident.
type CredentialResolver interface {
	ResolveCredential(ctx context.Context, r *http.Request, allowQueryToken bool) (string, Credential, error)
}

type Client struct {
	baseURL  string
	http     *http.Client
	identity IdentityResolver
}

// UseIdentityResolver switches this client off the Python bridge. The resolver
// owns AdmitVerifiedUser from that point on: the bridge call below registers
// the verified user itself, and exactly one of the two paths must do it.
func (c *Client) UseIdentityResolver(resolver IdentityResolver) { c.identity = resolver }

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

// UserIDWithCredential returns the caller's BA id together with the credential
// that established it. The credential is empty when identity came from the
// Python bridge, which happens only if the local chain is switched off; a
// caller that needs it must treat the empty value as "unavailable" rather than
// falling back to an unauthenticated request.
func (c *Client) UserIDWithCredential(ctx context.Context, r *http.Request) (string, Credential, error) {
	if resolver, ok := c.identity.(CredentialResolver); ok {
		return resolver.ResolveCredential(ctx, r, false)
	}
	userID, err := c.userID(ctx, r, false)
	return userID, Credential{}, err
}

func (c *Client) UserID(ctx context.Context, r *http.Request) (string, error) {
	return c.userID(ctx, r, false)
}

// UserIDWithQueryToken opts a route into the legacy URL-token authentication path.
func (c *Client) UserIDWithQueryToken(ctx context.Context, r *http.Request) (string, error) {
	return c.userID(ctx, r, true)
}

func (c *Client) userID(ctx context.Context, r *http.Request, allowQueryToken bool) (string, error) {
	if c.identity != nil {
		return c.identity.ResolveUserID(ctx, r, allowQueryToken)
	}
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
	req.Header.Set("X-Request-ID", r.Header.Get("X-Request-ID"))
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
	accesslog.SetIdentity(r.Context(), payload.UserID, "bridge")
	if !admission.AdmitVerifiedUser(r.Context(), payload.UserID) {
		return "", &UpstreamError{
			Status: http.StatusTooManyRequests,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: admission.BusyDetail,
		}
	}
	return payload.UserID, nil
}
