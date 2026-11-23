package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"errors"
	"html/template"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/redis/go-redis/v9"
)

const (
	authLoginPath     = "/api/auth/login"
	authCallbackPath  = "/api/auth/oauth/casdoor/callback"
	oauthStateKey     = "blade:auth:oauth_state:"
	oauthStateTTL     = 300 * time.Second
	oauthStateTimeout = 5 * time.Second
)

//go:embed mock_login.html
var mockLoginHTML string

var mockLoginPage = template.Must(template.New("login").Parse(mockLoginHTML))

type oauthLogin struct {
	config auth.LoginConfig
	chain  *localAuthChain
	redis  *redis.Client
	oidc   *bladeauth.OIDCClient
}

func (h *oauthLogin) login(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodPost {
		h.submit(w, r)
		return
	}
	scheme, host := oauthOrigin(r)
	next, hasNext := queryValue(r, "next")
	if !hasNext {
		next = scheme + "://" + host + "/"
	}
	target, err := url.Parse(next)
	if err != nil || target.Host == "" || (strings.ToLower(target.Scheme) != "http" && strings.ToLower(target.Scheme) != "https") {
		writeDetailError(w, http.StatusBadRequest, "next must be an absolute URL")
		return
	}
	hostname := (&url.URL{Host: host}).Hostname()
	if !strings.EqualFold(target.Hostname(), hostname) || hostname == "" {
		writeDetailError(w, http.StatusBadRequest, "next origin is not allowed")
		return
	}
	next = target.String()

	if h.config.OAuth.Mock && !h.config.MockLoginPage {
		h.finishMock(w, r, next, h.config.MockUsers[0])
		return
	}
	state, ok := h.storeState(w, r, next)
	if !ok {
		return
	}
	if h.config.OAuth.Mock {
		message, _ := queryValue(r, "error")
		renderMockLogin(w, http.StatusOK, state, message)
		return
	}

	cfg := h.config.OAuth
	publicBase := strings.TrimRight(cfg.PublicEndpoint, "/")
	if cfg.DeployMode == "box" {
		publicBase = scheme + "://" + net.JoinHostPort(hostname, strconv.Itoa(cfg.PublicPort))
	}
	params := url.Values{
		"client_id": {cfg.ClientID}, "redirect_uri": {h.callbackURL(r)},
		"response_type": {"code"}, "scope": {"openid profile email"}, "state": {state},
	}
	for _, name := range []string{"channel", "channel_id", "channel_token"} {
		value, _ := queryValue(r, name)
		if value = strings.TrimSpace(value); value != "" {
			params.Set("channel", value)
			break
		}
	}
	http.Redirect(w, r, publicBase+cfg.AuthorizePath()+"?"+params.Encode(), http.StatusFound)
}

func (h *oauthLogin) submit(w http.ResponseWriter, r *http.Request) {
	if !h.config.OAuth.Mock || !h.config.MockLoginPage || len(h.config.MockUsers) == 0 {
		writeDetailError(w, http.StatusNotFound, "Not Found")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseMultipartForm(64 << 10); err != nil && !errors.Is(err, http.ErrNotMultipart) {
		writeDetailError(w, http.StatusUnprocessableEntity, "Invalid login form")
		return
	}
	state, username, password := r.PostForm.Get("state"), r.PostForm.Get("username"), r.PostForm.Get("password")
	if state == "" || username == "" || password == "" {
		writeDetailError(w, http.StatusUnprocessableEntity, "state, username and password are required")
		return
	}
	next, ok := h.consumeState(w, r, state)
	if !ok {
		return
	}
	username = strings.TrimSpace(username)
	for _, user := range h.config.MockUsers {
		if username != "" && (username == user.Claims.PreferredUsername || username == user.Claims.Email) &&
			subtle.ConstantTimeCompare([]byte(password), []byte(user.Password)) == 1 {
			h.finishMock(w, r, next, user)
			return
		}
	}
	if retry, ok := h.storeState(w, r, next); ok {
		renderMockLogin(w, http.StatusUnauthorized, retry, "用户名或密码错误")
	}
}

func (h *oauthLogin) callback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	code, hasCode := queryValue(r, "code")
	state, hasState := queryValue(r, "state")
	if !hasCode || !hasState {
		writeDetailError(w, http.StatusUnprocessableEntity, "code and state are required")
		return
	}
	next, ok := h.consumeState(w, r, state)
	if !ok {
		return
	}
	if h.config.OAuth.Mock {
		h.finishMock(w, r, next, h.config.MockUsers[0])
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	tokens, err := h.oidc.ExchangeCode(ctx, code, h.callbackURL(r))
	cancel()
	if err != nil {
		status := http.StatusInternalServerError
		if isOAuthTimeout(err) {
			status = http.StatusGatewayTimeout
		}
		slog.Warn("OAuth code exchange failed", "error", err)
		writeDetailError(w, status, http.StatusText(status))
		return
	}
	h.finish(w, r, next, tokens)
}

func (h *oauthLogin) finishMock(w http.ResponseWriter, r *http.Request, next string, user auth.MockLoginUser) {
	tokens, err := h.config.MintMockLogin(user)
	if err != nil {
		slog.Error("mock login signing failed", "error", err)
		writeDetailError(w, http.StatusInternalServerError, "mock login failed")
		return
	}
	h.finish(w, r, next, tokens)
}

func (h *oauthLogin) finish(w http.ResponseWriter, r *http.Request, next string, tokens *bladeauth.TokenSet) {
	verified, err := h.chain.verifier.Verify(r.Context(), auth.Credential{Token: tokens.AccessToken, Source: auth.BearerSource})
	if err != nil {
		var failure *auth.UpstreamError
		switch {
		case !errors.As(err, &failure):
			writeDetailError(w, http.StatusInternalServerError, "Internal Server Error")
		case failure.Status == http.StatusUnauthorized:
			writeDetailError(w, http.StatusUnauthorized, "Unauthorized")
		default:
			auth.CopyErrorHeaders(w, failure.Header, true)
			writeDetailError(w, http.StatusServiceUnavailable, "authentication service unavailable")
		}
		return
	}
	if _, err := h.chain.users.Resolve(r.Context(), identityFromClaims(verified.Claims)); err != nil {
		auth.WriteAuthFailure(w, userResolutionError(err))
		return
	}

	cfg := h.config.Cookie
	cookie := http.Cookie{Name: cfg.CookieName(), Value: tokens.AccessToken, Path: "/", Domain: cfg.Domain,
		HttpOnly: true, Secure: cfg.Secure, SameSite: http.SameSiteLaxMode, MaxAge: max(0, tokens.ExpiresIn)}
	switch cfg.SameSite {
	case "strict":
		cookie.SameSite = http.SameSiteStrictMode
	case "none":
		cookie.SameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &cookie)
	if tokens.RefreshToken != "" {
		cookie.Name, cookie.Value, cookie.MaxAge = cfg.CookieRefreshName(), tokens.RefreshToken, cfg.RefreshMaxAge
		if cookie.MaxAge <= 0 {
			cookie.MaxAge = 30 * 24 * 3600
		}
		http.SetCookie(w, &cookie)
	}
	http.Redirect(w, r, next, http.StatusFound)
}

func (h *oauthLogin) storeState(w http.ResponseWriter, r *http.Request, next string) (string, bool) {
	var bytes [32]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		writeDetailError(w, http.StatusInternalServerError, "Internal Server Error")
		return "", false
	}
	state := base64.RawURLEncoding.EncodeToString(bytes[:])
	ctx, cancel := context.WithTimeout(r.Context(), oauthStateTimeout)
	defer cancel()
	if err := h.redis.Set(ctx, oauthStateKey+state, next, oauthStateTTL).Err(); err != nil {
		writeOAuthStateError(w, r, err)
		return "", false
	}
	return state, true
}

func (h *oauthLogin) consumeState(w http.ResponseWriter, r *http.Request, state string) (string, bool) {
	ctx, cancel := context.WithTimeout(r.Context(), oauthStateTimeout)
	defer cancel()
	next, err := h.redis.GetDel(ctx, oauthStateKey+state).Result()
	if err != nil {
		writeOAuthStateError(w, r, err)
		return "", false
	}
	return next, true
}

const invalidOAuthStateHTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>登录状态已失效</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f7f8fa;color:#202124;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:420px;margin:24px;padding:32px;border:1px solid #e5e7eb;border-radius:16px;background:#fff;box-shadow:0 8px 30px #00000012}h1{font-size:20px;margin:0 0 12px}p{line-height:1.7;color:#5f6368}a{display:inline-block;margin-top:12px;padding:10px 16px;border-radius:8px;background:#2563eb;color:#fff;text-decoration:none}</style>
<main class="card"><h1>登录状态已失效</h1><p>这次授权链接已经过期，或登录服务刚刚重启。请关闭此页面，在插件中重新点击“登录”，不要使用旧的回调页面。</p><a href="/">返回首页</a></main></html>`

func writeOAuthStateError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, redis.Nil):
		accept := strings.ToLower(r.Header.Get("Accept"))
		isCallback := strings.HasSuffix(strings.TrimRight(r.URL.Path, "/"), "/callback")
		wantsJSON := strings.Contains(accept, "application/json") && !strings.Contains(accept, "text/html")
		if strings.Contains(accept, "text/html") || (isCallback && !wantsJSON) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(invalidOAuthStateHTML))
			return
		}
		writeDetailError(w, http.StatusBadRequest, "登录状态已失效，请重新登录")
	case isOAuthTimeout(err):
		writeDetailError(w, http.StatusGatewayTimeout, "OAuth state store timed out")
	default:
		writeDetailError(w, http.StatusServiceUnavailable, "OAuth state store unavailable")
	}
}

func isOAuthTimeout(err error) bool {
	var timeout net.Error
	return errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout())
}

func oauthOrigin(r *http.Request) (scheme, host string) {
	scheme = requestScheme(r)
	first, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	if forwarded := strings.ToLower(strings.TrimSpace(first)); forwarded == "http" || forwarded == "https" {
		scheme = forwarded
	}
	return scheme, firstNonEmpty(r.Host, "127.0.0.1")
}

func (h *oauthLogin) callbackURL(r *http.Request) string {
	if r.Host == "" {
		return firstNonEmpty(strings.TrimRight(h.config.CallbackBaseURL, "/"), "http://127.0.0.1"+authCallbackPath)
	}
	scheme, host := oauthOrigin(r)
	return scheme + "://" + host + authCallbackPath
}

func renderMockLogin(w http.ResponseWriter, status int, state, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_ = mockLoginPage.Execute(w, struct{ State, Error string }{state, message})
}
