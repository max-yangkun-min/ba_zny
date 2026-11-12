package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

// adminModelConfigPrefix is the administrator model configuration surface.
//
// Go owns the route, the session-independent authentication and the admin
// gate; Python still renders and mutates the configuration. The response
// carries 33-field model records whose effective values (dialect, reasoning
// levels, thinking mode) come from the dialect resolver, so re-deriving them
// here would risk a silent divergence from what `prepare` later freezes.
const adminModelConfigPrefix = "/api/admin/model-config"

// adminModelConfigMethods mirrors the Python router: reads, provider and model
// mutations, and the probe endpoints.
var adminModelConfigMethods = []string{
	http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete,
}

// maxAdminModelBody matches the largest legitimate payload: a provider list
// with service overrides and per-model request parameters.
const maxAdminModelBody = 1 << 20

// AdminModelConfigHandler proxies the administrator model configuration routes.
type AdminModelConfigHandler struct {
	Identity consoleIdentity
	Admin    Admin
	Upstream adminModelUpstream
}

// adminVerifier reports whether the caller may use administrator surfaces. It
// is the session console's existing check, not a second implementation.
type adminVerifier interface {
	isAdmin(ctx context.Context, userID string, claims *bladeauth.Claims) (bool, error)
}

type adminModelUpstream func(ctx context.Context, method, path string, body []byte, headers map[string]string) (int, []byte, error)

// adminForwardHeaders carries the identity Go already verified. Python rebuilds
// the same AuthenticatedUser from it and repeats the administrator check, so the
// relay cannot widen access on its own.
//
// The claims Go sends must cover every way the platform grants administration,
// not just is_admin: a role-granted administrator has no user_admins row, so
// dropping the role would leave Python with an email-only identity and reject
// them with 403.
func adminForwardHeaders(userID string, claims *bladeauth.Claims) map[string]string {
	headers := map[string]string{"X-Blade-User-ID": userID}
	if claims == nil {
		return headers
	}
	if claims.Email != "" {
		headers["X-Blade-User-Email"] = claims.Email
	}
	if claims.IsAdmin != nil {
		headers["X-Blade-Platform-Admin"] = strconv.FormatBool(*claims.IsAdmin)
	}
	if role := strings.TrimSpace(claims.Role); role != "" {
		headers["X-Blade-User-Role"] = role
	}
	if len(claims.Roles) > 0 {
		headers["X-Blade-User-Roles"] = strings.Join(claims.Roles, ",")
	}
	return headers
}

// Admin is the platform administrator check, wired to the session console rule.
type Admin func(ctx context.Context, userID string, claims *bladeauth.Claims) (bool, error)

// Handler serves /api/admin/model-config and every path below it.
func (h *AdminModelConfigHandler) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		w.Header().Set("Cache-Control", "no-store")
		if h.Identity == nil {
			writeJSONError(w, http.StatusUnauthorized, "请先登录")
			return
		}
		userID, claims, err := h.Identity(r.Context(), r)
		if err != nil || userID == "" {
			auth.WriteAuthFailure(w, err)
			return
		}
		admin, err := h.Admin(r.Context(), userID, claims)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "管理员校验暂不可用，请稍后重试")
			return
		}
		if !admin {
			writeJSONError(w, http.StatusForbidden, "需要管理员权限")
			return
		}
		body, err := readAdminModelBody(r)
		if err != nil {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "请求内容过大")
			return
		}
		path := adminRelayPath(r)
		status, payload, err := h.Upstream(r.Context(), r.Method, path, body, adminForwardHeaders(userID, claims))
		if err != nil {
			if errors.Is(err, errAdminModelUnavailable) {
				writeJSONError(w, http.StatusBadGateway, "模型配置服务暂不可用，请稍后重试")
				return
			}
			writeJSONError(w, http.StatusBadGateway, "模型配置服务暂不可用，请稍后重试")
			return
		}
		switch {
		case status >= 200 && status < 300:
			// Preserve the upstream status: probe creation answers 202 and the
			// caller needs the run id from that response.
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(status)
			_, _ = w.Write(payload)
		case status >= 400 && status < 500:
			// A rejected request (validation, conflict, unknown provider) is the
			// caller's problem and the body already explains it.
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(status)
			_, _ = w.Write(payload)
		default:
			// 5xx bodies may carry tracebacks; do not relay them.
			writeJSONError(w, http.StatusBadGateway, "模型配置服务暂不可用，请稍后重试")
		}
	})
}

// adminRelayPath builds the upstream suffix Go forwards to Python.
//
// Two details matter here:
//   - the escaped path is used, not the decoded one. Model ids may contain `?`
//     or `#`; re-assembling them from r.URL.Path would let those characters be
//     parsed as a query or fragment, so `DELETE /models/a%3Fb` could address
//     model `a` instead of `a?b`.
//   - the bare route keeps an empty suffix (`@router.get("")`). A trailing slash
//     is preserved as-is: nginx accepts that spelling and Python answers it with
//     a redirect, which is the caller's contract to see.
func adminRelayPath(r *http.Request) string {
	escaped := r.URL.EscapedPath()
	if !strings.HasPrefix(escaped, adminModelConfigPrefix) {
		escaped = r.URL.Path
	}
	suffix := strings.TrimPrefix(escaped, adminModelConfigPrefix)
	if r.URL.RawQuery != "" {
		suffix += "?" + r.URL.RawQuery
	}
	return suffix
}

// readAdminModelBody reads the request body for forwarding. GET and DELETE
// carry none, which keeps those paths free of the size limit.
func readAdminModelBody(r *http.Request) ([]byte, error) {
	if r.Body == nil || r.Method == http.MethodGet || r.Method == http.MethodDelete {
		return nil, nil
	}
	limited := io.LimitReader(r.Body, maxAdminModelBody+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if len(body) > maxAdminModelBody {
		return nil, errAdminModelBodyTooLarge
	}
	return body, nil
}

var (
	errAdminModelBodyTooLarge = errors.New("request body too large")
	errAdminModelUnavailable  = errors.New("admin model config upstream unavailable")
)
