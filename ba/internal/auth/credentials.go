package auth

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

// AuthenticationBudget also covers user mapping and license in the A5 caller.
const AuthenticationBudget = 2 * time.Second

type CredentialSource string

const (
	BearerSource CredentialSource = "bearer"
	QuerySource  CredentialSource = "query"
	CookieSource CredentialSource = "cookie"
)

// Credential is request-local. Never log it or forward it as a trusted identity.
type Credential struct {
	Token  string
	Source CredentialSource
}

type VerifiedCredential struct {
	Credential
	Claims *bladeauth.Claims
	Kind   string // jwt, pat or web_session; none is a BA user ID
}

// SelectCredential selects once; invalid explicit credentials never fall back.
// URL tokens remain opt-in per route. The SDK authorization cookie is not an
// ordinary API credential and is deliberately absent here.
func SelectCredential(r *http.Request, cookieName string, allowQuery bool) Credential {
	r = WithoutAppDomainCookies(r)
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	scheme, token := header, ""
	if split := strings.IndexFunc(header, unicode.IsSpace); split >= 0 {
		scheme, token = header[:split], header[split:]
	}
	if strings.EqualFold(scheme, "bearer") {
		return Credential{Token: strings.TrimSpace(token), Source: BearerSource}
	}
	if allowQuery {
		if credential := queryCredential(r.URL.RawQuery); credential.Source != "" {
			return credential
		}
	}
	return cookieCredential(r.Header.Values("Cookie"), cookieName)
}

// Select the raw winner before parsing it. net/http drops malformed cookie
// fields; doing that first could resurrect a preceding user's valid value.
func cookieCredential(headers []string, name string) Credential {
	var selected string
	found := false
	for _, raw := range headers {
		for _, field := range strings.Split(raw, ";") {
			key, value, hasValue := strings.Cut(field, "=")
			if hasValue && strings.TrimSpace(key) == name {
				selected, found = strings.TrimSpace(value), true
			}
		}
	}
	if !found || selected == "" {
		return Credential{}
	}
	request := http.Request{Header: http.Header{"Cookie": []string{name + "=" + selected}}}
	cookies := request.Cookies()
	if len(cookies) == 0 {
		return Credential{Source: CookieSource}
	}
	if cookies[0].Value == "" {
		return Credential{}
	}
	return Credential{Token: cookies[0].Value, Source: CookieSource}
}

// Parse only the token field: net/url.ParseQuery drops malformed escapes and
// rejects semicolons, whereas Python keeps these explicit values. A malformed
// selected value is an invalid QuerySource credential, never a Cookie fallback.
func queryCredential(raw string) Credential {
	var selected Credential
	for _, pair := range strings.Split(raw, "&") {
		key, value, _ := strings.Cut(pair, "=")
		name, err := url.QueryUnescape(key)
		if err != nil || name != "token" {
			continue
		}
		token, err := url.QueryUnescape(value)
		selected = Credential{}
		if err != nil {
			selected.Source = QuerySource
			continue
		}
		if token = strings.TrimSpace(token); token != "" {
			selected = Credential{Token: token, Source: QuerySource}
		}
	}
	return selected
}

type CredentialVerifier struct {
	sdk    *bladeauth.Verifier
	config bladeauth.Config
}

func NewCredentialVerifier(config bladeauth.Config) (*CredentialVerifier, error) {
	if err := validateConfig(config); err != nil {
		return nil, err
	}
	return &CredentialVerifier{sdk: bladeauth.NewVerifier(config), config: config}, nil
}

func (v *CredentialVerifier) Start(ctx context.Context) { v.sdk.StartBackgroundRefresh(ctx) }
func (v *CredentialVerifier) Close()                    { v.sdk.Close() }

// Verify leaves local PAT revocation, BA user mapping, admission, license and
// resource ACL to the composing BA handler. SDK caches never cache those gates.
func (v *CredentialVerifier) Verify(ctx context.Context, credential Credential) (*VerifiedCredential, error) {
	if err := ctx.Err(); err != nil {
		return nil, v.failure(err, credential)
	}
	ctx, cancel := context.WithTimeout(ctx, AuthenticationBudget)
	defer cancel()
	if credential.Token == "" || (strings.HasPrefix(credential.Token, "sk-blade-") && !strings.HasPrefix(credential.Token, bladeauth.PATPrefix)) {
		return nil, v.failure(bladeauth.ErrInvalidToken, credential)
	}
	claims, err := v.sdk.VerifyContext(ctx, credential.Token)
	if ctx.Err() != nil {
		return nil, v.failure(ctx.Err(), credential)
	}
	if err != nil {
		return nil, v.failure(err, credential)
	}
	kind := "jwt"
	if strings.HasPrefix(credential.Token, bladeauth.PATPrefix) {
		kind = "pat"
	}
	if strings.HasPrefix(credential.Token, bladeauth.PATPrefix+"web-") {
		kind = "web_session"
	}
	return &VerifiedCredential{Credential: credential, Claims: claims, Kind: kind}, nil
}

func (v *CredentialVerifier) failure(err error, credential Credential) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &UpstreamError{Status: http.StatusServiceUnavailable, Detail: "authentication budget exceeded", Header: http.Header{"Retry-After": []string{"1"}}, Cause: err}
	}
	status := http.StatusBadGateway
	detail := "authentication service unavailable"
	header := make(http.Header)
	var upstream *bladeauth.AuthError
	if errors.As(err, &upstream) && (upstream.StatusCode == 429 || upstream.StatusCode == 503) {
		status = upstream.StatusCode
		if upstream.RetryAfter != "" {
			header.Set("Retry-After", upstream.RetryAfter)
		}
	} else if errors.Is(err, bladeauth.ErrOverloaded) {
		status = http.StatusServiceUnavailable
		header.Set("Retry-After", "1")
	} else if errors.Is(err, bladeauth.ErrInvalidToken) || errors.Is(err, bladeauth.ErrExpiredToken) || errors.Is(err, bladeauth.ErrInvalidPAT) || errors.Is(err, bladeauth.ErrTokenPolicy) {
		status, detail = http.StatusUnauthorized, "Unauthorized"
		if credential.Source == CookieSource {
			sameSite := http.SameSiteLaxMode
			switch v.config.Cookie.SameSite {
			case "none":
				sameSite = http.SameSiteNoneMode
			case "strict":
				sameSite = http.SameSiteStrictMode
			}
			cookie := http.Cookie{Name: v.config.Cookie.CookieName(), Path: "/", Domain: v.config.Cookie.Domain, MaxAge: -1, Expires: time.Unix(0, 0), HttpOnly: true, Secure: v.config.Cookie.Secure, SameSite: sameSite}
			header.Add("Set-Cookie", cookie.String())
		}
	}
	return &UpstreamError{Status: status, Header: header, Detail: detail, Cause: err}
}
