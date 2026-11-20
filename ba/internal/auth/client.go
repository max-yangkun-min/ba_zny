package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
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

// IdentityResolver performs the local authentication chain.
type IdentityResolver interface {
	ResolveUserID(ctx context.Context, r *http.Request, allowQueryToken bool) (string, error)
}

// CredentialResolver is an identity resolver that can also return the credential
// for handlers acting on the caller's behalf.
type CredentialResolver interface {
	ResolveCredential(ctx context.Context, r *http.Request, allowQueryToken bool) (string, Credential, error)
}

type Client struct {
	identity IdentityResolver
}

func NewClient(resolver IdentityResolver) *Client { return &Client{identity: resolver} }

// UserIDWithCredential returns the authenticated user and, when supported by
// the resolver, the credential used to authenticate the request.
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
	if c.identity == nil {
		return "", ErrUnauthorized
	}
	return c.identity.ResolveUserID(ctx, r, allowQueryToken)
}
