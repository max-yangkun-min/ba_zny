package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/license"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"time"
)

type localAuthChain struct {
	verifier   credentialVerifier
	users      *users.Store
	license    licenseChecker
	cookieName string
	purposeKey []byte
}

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

func (c *localAuthChain) resolveVerified(
	ctx context.Context, r *http.Request, allowQueryToken bool,
) (string, auth.Credential, *bladeauth.Claims, error) {
	ctx, cancel := context.WithTimeout(ctx, auth.AuthenticationBudget)
	defer cancel()

	credential := auth.SelectCredential(r, c.cookieName, allowQueryToken)
	ownerCredential := false
	runtimeCredential := strings.HasPrefix(credential.Token, serviceauth.PurposePrefix+"runtime.")
	if credential.Token == "" {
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
	if strings.HasPrefix(credential.Token, serviceauth.PurposePrefix) {
		scoped, err := serviceauth.OpenCredential(c.purposeKey, credential.Token, time.Now())
		if err != nil {
			return "", credential, nil, &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
		}
		if scoped.Purpose == "runtime" && !serviceauth.RuntimeRequestAllowed(r.Method, r.URL.Path) {
			return "", credential, nil, &auth.UpstreamError{Status: http.StatusForbidden, Detail: "Sandbox credentials cannot change owner settings or manage credentials"}
		}
		ownerCredential = scoped.Purpose == "owner"
		credential.Token = scoped.Token
	}
	verified, err := c.verifier.Verify(ctx, credential)
	if err != nil {
		return "", credential, nil, err
	}
	if _, err := c.checkLocalRevocation(ctx, credential.Token); err != nil {
		return "", credential, nil, err
	}

	user, err := c.users.Resolve(ctx, identityFromClaims(verified.Claims))
	if err != nil {
		stats := c.users.DB.Stats()
		slog.Warn("user identity database resolution failed", "request_id", r.Header.Get("X-Request-ID"), "error", err,
			"pool_in_use", stats.InUse, "pool_wait_count", stats.WaitCount, "pool_wait_ms", stats.WaitDuration.Milliseconds())
		return "", credential, nil, userResolutionError(err)
	}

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
	// Only verified interactive credentials may decide directly in Web hosts.
	// Historical default PATs and delegated/runtime credentials never gain this.
	interactive := !runtimeCredential && (ownerCredential || !strings.HasPrefix(credential.Token, bladeauth.PATPrefix) && verified.Kind == "jwt" || verified.Kind == "web_session")
	if interactive && !verified.Claims.IsService() && len(verified.Claims.Act) == 0 {
		*r = *r.WithContext(context.WithValue(r.Context(), authenticatedOwnerCredentialKey{}, true))
	}
	return user.ID, credential, verified.Claims, nil
}

func (c *localAuthChain) checkLocalRevocation(ctx context.Context, token string) (*users.PATStatus, error) {
	if !strings.HasPrefix(token, bladeauth.PATPrefix) {
		return nil, nil
	}
	status, err := c.users.CheckPAT(ctx, token)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil, err
		}
		return nil, &auth.UpstreamError{
			Status: http.StatusServiceUnavailable,
			Header: http.Header{"Retry-After": []string{"1"}},
			Detail: "key status is unavailable",
			Cause:  err,
		}
	}
	if status != nil && !status.Revoked {
		accesslog.SetKeyID(ctx, status.ID)
		return status, nil
	}
	if status != nil && status.Revoked {
		return nil, &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
	}
	return nil, nil
}

func identityFromClaims(claims *bladeauth.Claims) users.Identity {
	identity := users.Identity{
		Provider:        casdoorProvider,
		Username:        firstNonEmpty(claims.PreferredUsername, claims.Name, claims.Email, claims.Sub),
		DisplayName:     &claims.Name,
		SyncDisplayName: true,
	}
	identity.Subject = claims.Sub
	if claims.Picture != "" {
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

func (c *localAuthChain) licenseError(ctx context.Context, token string) error {
	if strings.HasPrefix(token, serviceauth.PurposePrefix) {
		scoped, err := serviceauth.OpenCredential(c.purposeKey, token, time.Now())
		if err != nil {
			return &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
		}
		token = scoped.Token
	}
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

func buildLocalAuthChain(
	ctx context.Context, repoRoot string, database *sql.DB, driver sessions.Driver, databaseOptions db.Options,
) (*localAuthChain, auth.LoginConfig, func(), error) {
	oauth, err := auth.LoadLoginConfig(repoRoot)
	if err != nil {
		return nil, oauth, nil, fmt.Errorf("load OAuth configuration: %w", err)
	}
	verifier, err := auth.NewCredentialVerifier(oauth.Config)
	if err != nil {
		return nil, oauth, nil, fmt.Errorf("configure credential verification: %w", err)
	}
	identityDB := database
	if driver == sessions.SQLite {
		// Business queries must not consume the identity lookup's 500ms budget waiting for the only connection.
		identityDB, err = db.Open(ctx, databaseOptions)
		if err != nil {
			verifier.Close()
			return nil, oauth, nil, fmt.Errorf("open identity database: %w", err)
		}
	}
	verifier.Start(ctx)
	licenses := license.New("", "")
	chain := newLocalAuthChain(
		verifier,
		&users.Store{DB: identityDB, PostgreSQL: driver == sessions.PostgreSQL},
		licenses,
		oauth.Cookie.CookieName(),
	)
	chain.purposeKey, err = serviceauth.LoadOrCreate(databaseOptions.Workspace)
	if err != nil {
		verifier.Close()
		_ = licenses.Close()
		if identityDB != database {
			_ = identityDB.Close()
		}
		return nil, oauth, nil, err
	}
	return chain, oauth, func() {
		verifier.Close()
		_ = licenses.Close()
		if identityDB != database {
			_ = identityDB.Close()
		}
	}, nil
}

// Keep the verified authority and original connection credential together.
func (c *localAuthChain) socketIdentity(ctx context.Context, request *http.Request) (socketiogateway.Identity, error) {
	id, _, claims, err := c.resolveVerified(ctx, request, false)
	if err != nil {
		return socketiogateway.Identity{}, err
	}
	identity := identityFromClaims(claims)
	trustedOwner, _ := request.Context().Value(authenticatedOwnerCredentialKey{}).(bool)
	credential := auth.SelectCredential(request, c.cookieName, false)
	result := socketiogateway.Identity{TrustedOwner: trustedOwner, UserID: id, Username: identity.Username, Name: claims.Name, Token: credential.Token}
	if trustedOwner && !strings.HasPrefix(credential.Token, serviceauth.PurposePrefix) {
		result.VerifyBrowserLogin = func(ctx context.Context) error {
			verified, err := c.verifier.Verify(ctx, credential)
			if err != nil {
				return err
			}
			if verified.Claims.Sub != claims.Sub {
				return &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}
			}
			_, err = c.checkLocalRevocation(ctx, credential.Token)
			return err
		}
	}
	return result, nil
}
