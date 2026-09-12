package server

import (
	"database/sql"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

// The viewer of a preview page sees a sandbox subdomain, not the platform, so
// every refusal that a browser can land on is a page rather than a JSON body.
// Non-browser callers keep the machine-readable answer.
//
// Mirrors _login_challenge, _friendly_error and _preview_access_denied in
// server/src/blade_agent/server/routes/session_port_proxy.py.
const (
	// sdkLoginPath is the SDK's login route; ?next= decides where it returns to.
	sdkLoginPath = "/api/auth/login"
	// platformLoginMarker lets an application subdomain's nginx tell a platform
	// login apart from the application's own.
	platformLoginMarker = "blade_login=1"
)

// writeAuthChallenge answers a request that carries no usable platform
// identity. A browser gets a page with an authorize button; anything else keeps
// the original status and detail, because a dependency failure or an overload
// must not be flattened into "please log in".
func (p *SandboxPortProxy) writeAuthChallenge(w http.ResponseWriter, r *http.Request, path string, err error) {
	var upstream *auth.UpstreamError
	if !errors.As(err, &upstream) || upstream.Status != http.StatusUnauthorized || !wantsHTML(r) {
		auth.WriteAuthFailure(w, err)
		return
	}
	next := externalURL(r, path)
	login := sdkLoginPath + "?next=" + url.QueryEscape(next) + "&" + platformLoginMarker
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = fmt.Fprint(w, loginChallengePage(login, autoLoginScript(r, next)))
}

// writeAuthorizationFailure renders the ownership refusals. A browser that is
// logged in as the wrong user gets a page naming the owner and offering to
// switch accounts; everything else keeps the JSON detail.
func (p *SandboxPortProxy) writeAuthorizationFailure(
	w http.ResponseWriter, r *http.Request, sessionID, path string, failure *proxyError,
) {
	if failure.status == http.StatusForbidden && wantsHTML(r) {
		next := externalURL(r, path)
		login := sdkLoginPath + "?next=" + url.QueryEscape(next) + "&" + platformLoginMarker
		logout := "/api/auth/logout?next=" + url.QueryEscape(login)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = fmt.Fprint(w, previewAccessDeniedPage(p.ownerLabel(r, sessionID), logout))
		return
	}
	writeJSONError(w, failure.status, failure.detail)
}

// ownerLabel names the user whose preview this is. It is only used in a page
// the viewer already reached, and a missing profile degrades to "用户" rather
// than failing the response.
func (p *SandboxPortProxy) ownerLabel(r *http.Request, sessionID string) string {
	var owner sql.NullString
	if err := p.db.QueryRowContext(r.Context(),
		`SELECT user_id FROM sessions WHERE id = $1`, sessionID).Scan(&owner); err != nil || !owner.Valid {
		return "用户"
	}
	var display, username sql.NullString
	if err := p.db.QueryRowContext(r.Context(),
		`SELECT display_name, username FROM users WHERE id = $1`, owner.String).Scan(&display, &username); err != nil {
		return "用户"
	}
	if display.Valid && strings.TrimSpace(display.String) != "" {
		return display.String
	}
	if username.Valid && strings.TrimSpace(username.String) != "" {
		return username.String
	}
	return "用户"
}

// externalURL rebuilds the address the viewer typed. nginx has already
// rewritten the public path into /proxy/{sid}/{port}/..., so the application's
// own path has to come from the route match rather than from the request URL.
func externalURL(r *http.Request, path string) string {
	scheme := r.Header.Get("X-Forwarded-Proto")
	if scheme == "" {
		scheme = requestScheme(r)
	}
	external := scheme + "://" + r.Host + "/" + strings.TrimPrefix(path, "/")
	if query := withoutAuthQuery(r.URL.RawQuery); query != "" {
		external += "?" + query
	}
	return external
}

// autoLoginScript sends an application subdomain straight to the platform login
// once per session. The platform's own host shows the button instead: a
// redirect loop there would be invisible to the user.
func autoLoginScript(r *http.Request, next string) string {
	if !auth.IsAppHostRequest(r) {
		return ""
	}
	key := url.QueryEscape("blade-app-login-auto:" + next)
	return "<script>(function(){" +
		"var key='" + key + "';" +
		"var link=document.getElementById('login-link');" +
		"if(!link)return;" +
		"if(window.self!==window.top){link.target='_blank';link.rel='noopener';return;}" +
		"try{" +
		"if(window.sessionStorage&&sessionStorage.getItem(key)==='1')return;" +
		"if(window.sessionStorage)sessionStorage.setItem(key,'1');" +
		"}catch(e){}" +
		"window.setTimeout(function(){window.location.replace(link.href);},200);" +
		"})();</script>"
}

const pageShell = `<!doctype html><html lang="zh"><head><meta charset="utf-8">` +
	`<meta name="viewport" content="width=device-width,initial-scale=1">` +
	`<title>%s</title></head>` +
	`<body style="font-family:system-ui,-apple-system,sans-serif;color:#1f2937;` +
	`display:flex;min-height:100vh;align-items:center;justify-content:center;` +
	`margin:0;background:#f9fafb">%s</body></html>`

func loginChallengePage(loginURL, autoLogin string) string {
	body := `<div style="text-align:center;max-width:26rem;padding:2rem">` +
		`<h1 style="font-size:1.25rem;margin:0 0 .5rem">在当前浏览器访问此页面需要授权</h1>` +
		`<p style="color:#6b7280;line-height:1.7;margin:0 0 1.5rem">授权一次后即可访问该应用。</p>` +
		`<a id="login-link" href="` + html.EscapeString(loginURL) + `" style="display:inline-block;padding:.6rem 1.6rem;` +
		`background:#2563eb;color:#fff;text-decoration:none;border-radius:.5rem;font-size:.95rem">授权</a>` +
		`</div>` + autoLogin
	return fmt.Sprintf(pageShell, "需要授权", body)
}

func friendlyErrorPage(title, message string) string {
	body := `<div style="text-align:center;max-width:26rem;padding:2rem">` +
		`<h1 style="font-size:1.25rem;margin:0 0 .5rem">` + html.EscapeString(title) + `</h1>` +
		`<p style="color:#6b7280;line-height:1.7;margin:0">` + html.EscapeString(message) + `</p>` +
		`</div>`
	return fmt.Sprintf(pageShell, html.EscapeString(title), body)
}

func previewAccessDeniedPage(ownerName, logoutURL string) string {
	body := `<div style="text-align:center;max-width:28rem;padding:2rem">` +
		`<h1 style="font-size:1.25rem;margin:0 0 .75rem">该页面是` + html.EscapeString(ownerName) + `的测试环境</h1>` +
		`<p style="color:#6b7280;line-height:1.7;margin:0 0 1.5rem">当前用户帐户无权限查看。</p>` +
		`<a id="switch-user" href="` + html.EscapeString(logoutURL) + `" style="display:inline-block;padding:.6rem 1.6rem;` +
		`background:#2563eb;color:#fff;text-decoration:none;border-radius:.5rem;font-size:.95rem">切换用户</a>` +
		`<script>(function(){var link=document.getElementById("switch-user");` +
		`if(!link)return;link.addEventListener("click",function(){` +
		`document.cookie.split(";").forEach(function(item){` +
		`var name=item.split("=")[0].trim();if(name)document.cookie=name+"=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/";` +
		`});});}());</script></div>`
	return fmt.Sprintf(pageShell, "测试环境", body)
}
