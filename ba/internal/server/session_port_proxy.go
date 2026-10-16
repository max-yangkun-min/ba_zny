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
)

const (
	sandboxPortProxyPath     = "/proxy/{session_id}/{port}"
	sandboxPortProxyDeepPath = "/proxy/{session_id}/{port}/{path...}"
)

var sandboxPortProxyMethods = []string{
	http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch,
	http.MethodDelete, http.MethodHead, http.MethodOptions,
}

const platformKeyPrefix = "sk-blade-"

type SandboxPortProxy struct {
	auth  *auth.Client
	db    *sql.DB
	ports *sandboxports.Store
	cookieNames map[string]struct{}
	proxyHost   string
	transport   http.RoundTripper
}

func NewSandboxPortProxy(
	client *auth.Client,
	database *sql.DB,
	ports *sandboxports.Store,
	oauth bladeauth.Config,
) *SandboxPortProxy {
	host := strings.TrimSpace(os.Getenv("BLADE_SANDBOX_PORT_PROXY_HOST"))
	if host == "" {
		host = "127.0.0.1"
	}
	names := map[string]struct{}{
		oauth.Cookie.CookieName():        {},
		oauth.Cookie.CookieRefreshName(): {},
		sdkAuthorizationCookieName:       {},
	}
	return &SandboxPortProxy{
		auth: client, db: database, ports: ports,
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

const sdkAuthorizationCookieName = "blade_sdk_pat"

type appVisitor struct {
	userID string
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

func (p *SandboxPortProxy) authorize(ctx context.Context, sessionID string, port int, userID string) *proxyError {
	if port < 1 || port > 65535 {
		return &proxyError{http.StatusNotFound, "端口不存在"}
	}
	var owner sql.NullString
	err := p.db.QueryRowContext(ctx, `SELECT user_id FROM sessions WHERE id = $1`, sessionID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return &proxyError{http.StatusNotFound, "Session not found"}
	}
	if err != nil {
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
			request.Out.Host = target.Host
			p.rewriteRequestHeaders(request, r, visitor, injectTip)
		},
		ModifyResponse: p.modifyResponse(r, injectTip),
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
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
		out.Del("If-None-Match")
		out.Del("If-Modified-Since")
		out.Set("Accept-Encoding", "identity")
	}
	out.Set("X-Forwarded-Host", original.Host)
	out.Set("X-Forwarded-Proto", requestScheme(original))
}

func requestScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

func withoutAuthQuery(raw string) string {
	if raw == "" {
		return ""
	}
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
