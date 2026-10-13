package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/license"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

// localAuthChain answers "who is this request" without asking Python, replacing
// the /api/internal/whoami bridge. It composes the pieces delivered by A2
// (credential selection and SDK verification), A3 (idempotent BA user landing
// and local PAT status) and A4 (license), in the order fixed by the behavior
// contract §7:
//
//	global admission (already held by the router)
//	  -> credential verification and local revocation
//	  -> BA user resolution
//	  -> verified BA id registration
//	  -> license
//	  -> resource ACL (the caller's middleware, unchanged)
//
// Identity is the only thing this type establishes. Resource permission stays
// with each route's existing ACL, and license is checked here because every
// migrated route needs it — not as a substitute for that ACL.
type localAuthChain struct {
	verifier   credentialVerifier
	users      *users.Store
	license    licenseChecker
	cookieName string
}

// The two collaborators are interfaces so the chain's ordering and error
// mapping can be tested without an OAuth deployment or a license service.
// *auth.CredentialVerifier and *license.Client satisfy them as written. The
// user store stays concrete: its landing transaction is exactly what these
// tests should exercise for real, against a temporary database.
type credentialVerifier interface {
	Verify(ctx context.Context, credential auth.Credential) (*auth.VerifiedCredential, error)
}

type licenseChecker interface {
	Require(ctx context.Context, token string) error
}

func newLocalAuthChain(
	verifier credentialVerifier,
	store *users.Store,
	licenses licenseChecker,
	cookieName string,
) *localAuthChain {
	return &localAuthChain{verifier: verifier, users: store, license: licenses, cookieName: cookieName}
}

// useLocalAuthChain switches the Go gateway off the Python whoami bridge.
//
// It is true as of the A6 acceptance (#2467): the fixed-combination results are
// recorded in docs/specs/260908-go-http-auth/a6-acceptance.md. Flipping this one
// constant is the entire switch, which is why it can be reverted on its own
// without touching any middleware or handler — a revert restores the bridge and
// nothing else, and the Python side of the bridge is deliberately still here.
//
// Turning it on also starts the SDK refresh loop and the license client, so the
// process only pays for them once identity actually runs here.
const useLocalAuthChain = true

// casdoorProvider is the only identity provider in use. The contract pins the
// binding key as (provider, provider_user_id), so this value is part of which
// row a subject resolves to and is not a display string.
const casdoorProvider = "casdoor"

// ResolveUserID returns the BA user id for the request, or an *auth.UpstreamError
// carrying the status and headers the contract's error table requires.
func (c *localAuthChain) ResolveUserID(
	ctx context.Context, r *http.Request, allowQueryToken bool,
) (string, error) {
	userID, _, err := c.ResolveCredential(ctx, r, allowQueryToken)
	return userID, err
}

// ResolveCredential is the same chain, also handing back the credential it
// verified. A route that calls another service on the caller's behalf needs it;
// everything else uses ResolveUserID and never sees it.
func (c *localAuthChain) ResolveCredential(
	ctx context.Context, r *http.Request, allowQueryToken bool,
) (string, auth.Credential, error) {
	userID, credential, _, err := c.resolveVerified(ctx, r, allowQueryToken)
	return userID, credential, err
}

// resolveVerified preserves the claims from the single verification after all
// local authorization gates have passed.
func (c *localAuthChain) resolveVerified(
	ctx context.Context, r *http.Request, allowQueryToken bool,
) (string, auth.Credential, *bladeauth.Claims, error) {
	// One budget covers verification, user landing and license together. The
	// verifier applies the same bound internally; taking it here as well is what
	// keeps the later stages from extending a request past it.
	ctx, cancel := context.WithTimeout(ctx, auth.AuthenticationBudget)
	defer cancel()

	credential := auth.SelectCredential(r, c.cookieName, allowQueryToken)
	if credential.Token == "" {
		// No usable credential, including an explicitly selected but malformed
		// one. Selection already refused to fall back to another identity.
		return "", credential, nil, &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
	}

	if id, selected, err := sessioncap.Resolve(ctx, c.users.DB, credential.Token, r.Method, r.URL.Path); selected {
		if err != nil {
			return "", credential, nil, &auth.UpstreamError{Status: http.StatusForbidden, Detail: "Anonymous session access denied"}
		}
		if !admission.AdmitVerifiedUser(r.Context(), id) {
			return "", credential, nil, &auth.UpstreamError{Status: http.StatusTooManyRequests, Detail: admission.BusyDetail}
		}
		if err := c.licenseError(ctx, ""); err != nil {
			return "", credential, nil, err
		}
		return id, credential, &bladeauth.Claims{Sub: id, Name: "匿名访客"}, nil
	}
	// E1/E3/E4 mapping, and the rule that only a failed cookie credential
	// clears its own cookie, already live in the verifier.
	verified, err := c.verifier.Verify(ctx, credential)
	if err != nil {
		return "", credential, nil, err
	}
	if err := c.checkLocalRevocation(ctx, credential.Token); err != nil {
		return "", credential, nil, err
	}

	user, err := c.users.Resolve(ctx, identityFromClaims(verified.Claims))
	if err != nil {
		return "", credential, nil, userResolutionError(err)
	}

	// The bridge registered the verified user inside Client.userID; moving that
	// call here is required, not incidental. AdmitVerifiedUser succeeds when no
	// lease is present, so this must run while the router's admission wrapper
	// still holds the request.
	accesslog.SetIdentity(r.Context(), user.ID, string(credential.Source))
	if !admission.AdmitVerifiedUser(r.Context(), user.ID) {
		return "", credential, nil, &auth.UpstreamError{
			Status: http.StatusTooManyRequests,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: admission.BusyDetail,
		}
	}

	if err := c.licenseError(ctx, credential.Token); err != nil {
		return "", credential, nil, err
	}
	return user.ID, credential, verified.Claims, nil
}

// checkLocalRevocation applies the local key state to a centrally verified PAT.
// A PAT with no local record stays valid — an externally issued key does not
// require a row here — while a revoked record rejects the next request. Only v3
// tokens have local state; anything older was already refused by the verifier.
func (c *localAuthChain) checkLocalRevocation(ctx context.Context, token string) error {
	if !strings.HasPrefix(token, bladeauth.PATPrefix) {
		return nil
	}
	status, err := c.users.CheckPAT(ctx, token)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return err
		}
		// Revocation state that cannot be read must not fail open into a valid
		// identity, and must not be reported as an invalid credential either.
		return &auth.UpstreamError{
			Status: http.StatusServiceUnavailable,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: "key status is unavailable",
			Cause:  err,
		}
	}
	if status != nil && !status.Revoked {
		accesslog.SetKeyID(ctx, status.ID)
	}
	if status != nil && status.Revoked {
		return &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
	}
	return nil
}

// identityFromClaims mirrors the Python provisioner's mapping
// (auth_setup.py _provision_username and ensure_casdoor_user_with_result) so a
// user who logs in through Python and one who first arrives through Go resolve
// to the same row.
func identityFromClaims(claims *bladeauth.Claims) users.Identity {
	identity := users.Identity{
		Provider: casdoorProvider,
		// Python falls back in this order and never lets the username be empty.
		Username: firstNonEmpty(claims.PreferredUsername, claims.Name, claims.Email, claims.Sub),
		// Python always passes display_name, so it always participates in the
		// sync; the store normalizes an empty value to "no display name".
		DisplayName:     &claims.Name,
		SyncDisplayName: true,
	}
	identity.Subject = claims.Sub
	if claims.Picture != "" {
		// An absent picture leaves the stored avatar untouched, which is what a
		// nil pointer means to the store. Sending "" would erase it instead.
		picture := claims.Picture
		identity.AvatarURL = &picture
	}
	return identity
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// userResolutionError maps the store's outcomes onto E5: exhausted contention
// retries are a short, retryable 503, while an error the store refused to retry
// is a 500. Neither may be reported as an invalid identity.
func userResolutionError(err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	if errors.Is(err, users.ErrBusy) || errors.Is(err, context.DeadlineExceeded) {
		return &auth.UpstreamError{
			Status: http.StatusServiceUnavailable,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: "user database is busy",
			Cause:  err,
		}
	}
	return &auth.UpstreamError{
		Status: http.StatusInternalServerError,
		Detail: "Internal Server Error",
		Cause:  err,
	}
}

// licenseError maps E6: an invalid license, or an unknown one with no valid
// cached result, is a 403. It never clears the login cookie and is never
// softened into the JWT revocation fail-open policy, which is a different
// decision (D4/D5).
func (c *localAuthChain) licenseError(ctx context.Context, token string) error {
	if c.license == nil {
		return nil
	}
	switch err := c.license.Require(ctx, token); {
	case err == nil:
		return nil
	case errors.Is(err, context.Canceled):
		return err
	case errors.Is(err, license.ErrDenied):
		return &auth.UpstreamError{Status: http.StatusForbidden, Detail: "license unavailable or invalid", Cause: err}
	case errors.Is(err, license.ErrBusy), errors.Is(err, context.DeadlineExceeded):
		return &auth.UpstreamError{
			Status: http.StatusServiceUnavailable,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: "license check is busy",
			Cause:  err,
		}
	default:
		return &auth.UpstreamError{Status: http.StatusServiceUnavailable, Detail: "license check is unavailable", Cause: err}
	}
}

// buildLocalAuthChain assembles the A2/A3/A4 components against the same
// configuration and database the rest of the gateway uses. The returned
// function releases the SDK refresh loop and the license client's connections.
func buildLocalAuthChain(
	ctx context.Context, repoRoot string, database *sql.DB, driver sessions.Driver,
) (*localAuthChain, bladeauth.Config, func(), error) {
	oauth, err := auth.LoadConfig(repoRoot)
	if err != nil {
		return nil, oauth, nil, fmt.Errorf("load OAuth configuration: %w", err)
	}
	verifier, err := auth.NewCredentialVerifier(oauth)
	if err != nil {
		return nil, oauth, nil, fmt.Errorf("configure credential verification: %w", err)
	}
	verifier.Start(ctx)
	licenses := license.New("", "")
	chain := newLocalAuthChain(
		verifier,
		&users.Store{DB: database, PostgreSQL: driver == sessions.PostgreSQL},
		licenses,
		oauth.Cookie.CookieName(),
	)
	return chain, oauth, func() {
		verifier.Close()
		_ = licenses.Close()
	}, nil
}
