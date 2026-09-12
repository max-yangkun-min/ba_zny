package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/diag"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxports"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// The sandbox development port proxy: everything a preview page loads goes
// through here, so it is a byte pump before it is anything else.
//
// Mirrors the /proxy/ half of
// server/src/blade_agent/server/routes/session_port_proxy.py. The /app-proxy/
// half stays on Python — it resolves published applications through Blade OS.
const (
	sandboxPortProxyPath     = "/proxy/{session_id}/{port}"
	sandboxPortProxyDeepPath = "/proxy/{session_id}/{port}/{path...}"
)

// sandboxPortProxyMethods mirrors _PROXY_METHODS in Python: a preview serves a
// whole application, so every ordinary method reaches it.
var sandboxPortProxyMethods = []string{
	http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch,
	http.MethodDelete, http.MethodHead, http.MethodOptions,
}

// platformKeyPrefix marks a credential as belonging to the platform. Such a
// credential failing verification is a rejection, never a reason to try another
// identity. Mirrors api_keys.KEY_PREFIX.
const platformKeyPrefix = "sk-blade-"

type SandboxPortProxy struct {
	auth     *auth.Client
	db       *sql.DB
	runtimes *sessions.Reader
	ports    *sandboxports.Store
	// cookieNames is the platform cookie family. Requests never carry it to the
	// application, and the application may never set it.
	cookieNames map[string]struct{}
	proxyHost   string
	transport   http.RoundTripper
}

func NewSandboxPortProxy(
	client *auth.Client,
	database *sql.DB,
	runtimes *sessions.Reader,
	ports *sandboxports.Store,
	oauth bladeauth.Config,
) *SandboxPortProxy {
	host := strings.TrimSpace(os.Getenv("BLADE_SANDBOX_PORT_PROXY_HOST"))
	if host == "" {
		host = "127.0.0.1"
	}
	// Python reads the raw configured names; the SDK accessors apply the
	// documented defaults. Using the defaults strips more, never less, which is
	// the safe direction for "the application must not see platform cookies".
	names := map[string]struct{}{
		oauth.Cookie.CookieName():        {},
		oauth.Cookie.CookieRefreshName(): {},
		sdkAuthorizationCookieName:       {},
	}
	return &SandboxPortProxy{
		auth: client, db: database, runtimes: runtimes, ports: ports,
		cookieNames: names, proxyHost: host,
		// The target is a loopback port on this machine. An application that
		// terminates TLS itself presents a certificate for its public name, so
		// verifying it against 127.0.0.1 always fails the handshake; the risk
		// model here is "another port on the same host", not the open internet.
		// Redirects are never followed: the platform must not issue a second
		// request on the user's behalf.
		transport: insecureLoopbackTransport(),
	}
}

// sdkAuthorizationCookieName mirrors api_key_middleware.SDK_PAT_COOKIE_NAME.
const sdkAuthorizationCookieName = "blade_sdk_pat"

type appVisitor struct {
	userID string
	// platformBearer means the Authorization header held a platform credential.
	// It is stripped before forwarding: handing it to an untrusted application
	// once is handing it over for good.
	platformBearer bool
}

type proxyError struct {
	status int
	detail string
}

func (p *SandboxPortProxy) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sessionID := r.PathValue("session_id")
		port, err := strconv.Atoi(r.PathValue("port"))
		if err != nil {
			port = 0
		}
		path := r.PathValue("path")

		visitor, authErr := p.authenticate(r)
		if authErr != nil {
			p.writeAuthChallenge(w, r, path, authErr)
			return
		}
		if failure := p.authorize(r.Context(), sessionID, port, visitor.userID); failure != nil {
			p.writeAuthorizationFailure(w, r, sessionID, path, failure)
			return
		}
		p.forward(w, r, port, path, visitor)
	})
}

// authenticate resolves the platform visitor while leaving credentials that
// belong to the application alone. A verified Bearer is the platform's and is
// stripped before forwarding; a Bearer in the platform namespace that fails
// verification is a rejection. Any other Bearer may be the application's own,
// so identity falls back to the platform cookie after a 401 — but only after a
// 401: a dependency failure keeps its own meaning instead of being retried as
// if the credential were foreign.
func (p *SandboxPortProxy) authenticate(r *http.Request) (appVisitor, error) {
	bearer := bearerCredential(r.Header.Get("Authorization"))
	userID, credential, err := p.auth.UserIDWithCredential(r.Context(), r)
	if err == nil {
		return appVisitor{userID: userID, platformBearer: credential.Source == auth.BearerSource}, nil
	}
	var upstream *auth.UpstreamError
	if bearer == "" || strings.HasPrefix(bearer, platformKeyPrefix) ||
		!errors.As(err, &upstream) || upstream.Status != http.StatusUnauthorized {
		return appVisitor{}, err
	}
	// Retry as if the application's Authorization header were not there.
	withoutBearer := r.Clone(r.Context())
	withoutBearer.Header.Del("Authorization")
	userID, _, err = p.auth.UserIDWithCredential(r.Context(), withoutBearer)
	if err != nil {
		return appVisitor{}, err
	}
	return appVisitor{userID: userID}, nil
}

func bearerCredential(header string) string {
	scheme, value, found := strings.Cut(strings.TrimSpace(header), " ")
	if !found || !strings.EqualFold(scheme, "bearer") {
		return ""
	}
	return strings.TrimSpace(value)
}

// authorize is the ownership chain: a port only answers for the session that
// owns it, for the user that owns that session, on this host.
func (p *SandboxPortProxy) authorize(ctx context.Context, sessionID string, port int, userID string) *proxyError {
	if port < 1 || port > 65535 {
		return &proxyError{http.StatusNotFound, "端口不存在"}
	}
	// A closing binding still belongs to the daemon. Treating a lookup failure
	// as "sandbox" would proxy a desktop session to an unrelated local
	// container, which is why the runtime type decides before anything else.
	runtime, err := p.runtimes.GetRuntime(ctx, sessionID)
	if err != nil {
		return &proxyError{http.StatusServiceUnavailable, "session runtime routing is unavailable"}
	}
	if runtime != nil && daemonBackedRuntime(runtime.RuntimeType) {
		return &proxyError{http.StatusNotFound, "该会话没有沙盒端口"}
	}
	var owner sql.NullString
	err = p.db.QueryRowContext(ctx, `SELECT user_id FROM sessions WHERE id = $1`, sessionID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return &proxyError{http.StatusNotFound, "Session not found"}
	}
	if err != nil {
		// Same opaque body as the auth middleware, so the error only survives here.
		diag.Report("port_proxy_owner_lookup", err, diag.Fields{
			Route: "/proxy/", SessionID: sessionID, UserID: userID,
		})
		return &proxyError{http.StatusInternalServerError, "Internal Server Error"}
	}
	if !owner.Valid || owner.String != userID {
		return &proxyError{http.StatusForbidden, "Access denied"}
	}
	owns, err := p.ports.OwnsPort(ctx, owner.String, port)
	if err != nil {
		diag.Report("port_proxy_port_ownership", err, diag.Fields{
			Route: "/proxy/", SessionID: sessionID, UserID: userID,
		})
		return &proxyError{http.StatusInternalServerError, "Internal Server Error"}
	}
	if !owns {
		return &proxyError{http.StatusForbidden, "端口不属于当前会话用户的沙盒"}
	}
	return nil
}

// forward proxies the request to the sandbox port. The response is streamed;
// the one exception is an HTML page, which is buffered so the preview notice
// can be injected.
func (p *SandboxPortProxy) forward(w http.ResponseWriter, r *http.Request, port int, path string, visitor appVisitor) {
	target := &url.URL{
		Scheme:   "http",
		Host:     net.JoinHostPort(p.proxyHost, strconv.Itoa(port)),
		Path:     "/" + strings.TrimPrefix(path, "/"),
		RawQuery: withoutAuthQuery(r.URL.RawQuery),
	}
	injectTip := r.Method == http.MethodGet
	proxy := &httputil.ReverseProxy{
		Transport: p.transport,
		Rewrite: func(request *httputil.ProxyRequest) {
			request.Out.URL = target
			// Host comes from the target, matching Python: the sandbox is
			// addressed by loopback and never told the public name.
			request.Out.Host = target.Host
			p.rewriteRequestHeaders(request, r, visitor, injectTip)
		},
		ModifyResponse: p.modifyResponse(r, injectTip),
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				// The viewer navigated away; there is nobody to answer.
				return
			}
			writeFriendlyProxyError(w, r, http.StatusBadGateway, "应用暂时无法访问",
				"可能是服务未启动或异常退出。请让智能体进行排查或重启后再访问。")
		},
	}
	proxy.ServeHTTP(w, r)
}

func (p *SandboxPortProxy) rewriteRequestHeaders(
	request *httputil.ProxyRequest, original *http.Request, visitor appVisitor, injectTip bool,
) {
	out := request.Out.Header
	// ReverseProxy already removed the standard hop-by-hop fields. Python also
	// drops these two from the forwarded request.
	out.Del("Date")
	out.Del("Server")
	if visitor.platformBearer {
		out.Del("Authorization")
	}
	if cookie := out.Get("Cookie"); cookie != "" {
		if stripped := p.withoutPlatformCookies(cookie); stripped != "" {
			out.Set("Cookie", stripped)
		} else {
			out.Del("Cookie")
		}
	}
	if injectTip {
		// The notice can only be injected into a body we actually receive, so a
		// conditional or compressed answer has to be refused up front.
		out.Del("If-None-Match")
		out.Del("If-Modified-Since")
		out.Set("Accept-Encoding", "identity")
	}
	// Python forwards these two and does not add X-Forwarded-For; an existing
	// one from nginx passes through untouched.
	out.Set("X-Forwarded-Host", original.Host)
	out.Set("X-Forwarded-Proto", requestScheme(original))
}

func requestScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

// withoutAuthQuery removes the platform's URL token before the request leaves
// for the application. The sandbox runs project code; a token on the query
// string would be readable in its access log.
//
// Every other parameter keeps its original spelling and position. Re-encoding
// the whole query would reorder it (url.Values sorts) and normalize escapes,
// and an application that signs or hashes its query string would see a
// different one than the caller sent.
func withoutAuthQuery(raw string) string {
	if raw == "" {
		return ""
	}
	// No shortcut on the raw text: "%74oken" decodes to "token", and Python's
	// parser decodes before comparing. Skipping the scan would forward the
	// platform's token to the application under an escaped spelling.
	kept := make([]string, 0, strings.Count(raw, "&")+1)
	removed := false
	for _, pair := range strings.Split(raw, "&") {
		name, _, _ := strings.Cut(pair, "=")
		decoded, err := url.QueryUnescape(name)
		if err == nil && decoded == "token" {
			removed = true
			continue
		}
		kept = append(kept, pair)
	}
	if !removed {
		return raw
	}
	return strings.Join(kept, "&")
}

func (p *SandboxPortProxy) withoutPlatformCookies(header string) string {
	kept := make([]string, 0, 4)
	for _, part := range strings.Split(header, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		name, _, _ := strings.Cut(part, "=")
		if _, platform := p.cookieNames[strings.TrimSpace(name)]; platform {
			continue
		}
		kept = append(kept, part)
	}
	return strings.Join(kept, "; ")
}

func (p *SandboxPortProxy) isPlatformCookie(setCookie string) bool {
	first, _, _ := strings.Cut(setCookie, ";")
	name, _, _ := strings.Cut(first, "=")
	_, platform := p.cookieNames[strings.TrimSpace(name)]
	return platform
}

// setsCookieDomain reports whether the application tried to widen a cookie to a
// parent domain. Such a cookie would travel to the platform's own hosts.
func setsCookieDomain(setCookie string) bool {
	parts := strings.Split(setCookie, ";")
	for _, part := range parts[1:] {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(part)), "domain=") {
			return true
		}
	}
	return false
}

func writeFriendlyProxyError(w http.ResponseWriter, r *http.Request, status int, title, message string) {
	if !wantsHTML(r) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(message))
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprint(w, friendlyErrorPage(title, message))
}

func wantsHTML(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}
