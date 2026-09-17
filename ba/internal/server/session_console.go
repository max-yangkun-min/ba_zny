package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionconsole"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

type consoleIdentity func(context.Context, *http.Request) (string, *bladeauth.Claims, error)

// Console identity uses the same selection, revocation, admission and license
// chain. Only verified claims are used; a request cannot supply admin metadata.
func (c *localAuthChain) consoleIdentity(ctx context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
	id, _, claims, e := c.resolveVerified(ctx, r, false)
	return id, claims, e
}

type sessionConsoleHandler struct {
	service  *sessionconsole.Service
	database *sql.DB
	identity consoleIdentity
}

func (h *sessionConsoleHandler) admin(ctx context.Context, id string, claims *bladeauth.Claims) (bool, error) {
	if claims == nil {
		return false, errors.New("verified claims unavailable")
	}
	// Match resolve_admin's read decision. Bootstrap/grant writes remain with
	// their existing identity endpoints; monitoring never grants permissions.
	declared := claims.IsAdmin != nil || claims.Role != "" || len(claims.Roles) > 0
	if claims.IsAdmin != nil && *claims.IsAdmin {
		return true, nil
	}
	for _, role := range append([]string{claims.Role}, claims.Roles...) {
		role = strings.TrimSpace(role)
		if strings.EqualFold(role, "admin") || strings.EqualFold(role, "superadmin") {
			return true, nil
		}
	}
	for _, v := range strings.Split(os.Getenv("BLADE_ADMIN_USER_IDS"), ",") {
		if strings.TrimSpace(v) == id {
			return true, nil
		}
	}
	for _, v := range strings.Split(os.Getenv("BLADE_ADMIN_EMAILS"), ",") {
		if claims.Email != "" && strings.EqualFold(strings.TrimSpace(v), strings.TrimSpace(claims.Email)) {
			return true, nil
		}
	}
	var source string
	e := h.database.QueryRowContext(ctx, `SELECT source FROM user_admins WHERE user_id=$1`, id).Scan(&source)
	if errors.Is(e, sql.ErrNoRows) {
		return false, nil
	}
	if e != nil {
		return false, e
	}
	if declared && (source == "oauth" || source == "bootstrap") {
		return false, nil
	}
	return true, nil
}
func (h *sessionConsoleHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	if h.identity == nil {
		writeSearchProblem(w, 503, "控制台身份服务不可用")
		return
	}
	id, claims, e := h.identity(r.Context(), r)
	if e != nil {
		auth.WriteAuthFailure(w, e)
		return
	}
	admin, e := h.admin(r.Context(), id, claims)
	if e != nil {
		writeSearchProblem(w, 503, "权限暂时不可用")
		return
	}
	route := strings.TrimSuffix(r.URL.Path, "/")
	list := route == "/api/sessions/console"
	if !list && !admin {
		writeSearchProblem(w, 403, "需要管理员权限")
		return
	}
	if h.service == nil {
		writeSearchProblem(w, 503, "会话统计暂时不可用")
		return
	}
	q := r.URL.Query()
	if e = h.service.CheckNode(q.Get("node_id")); e != nil {
		writeSearchProblem(w, 409, "node_mismatch")
		return
	}
	if route == "/api/sessions/console/users" {
		writeSearchJSON(w, 200, map[string]any{"items": h.service.Users()})
		return
	}
	if strings.HasSuffix(route, "/series") {
		key := r.PathValue("console_id")
		v, ok := h.service.Series(key)
		if !ok {
			writeSearchProblem(w, 404, "会话不存在")
			return
		}
		writeSearchJSON(w, 200, map[string]any{"resources": v})
		return
	}
	target := q.Get("target_user_id")
	if target == "" {
		target = id
	}
	if target != id && !admin {
		writeSearchProblem(w, 403, "无权查看其他用户会话")
		return
	}
	state := q.Get("run_state")
	if state == "" {
		state = q.Get("filter")
	}
	sandboxView := route == "/api/sessions/console/sandboxes"
	switch {
	case sandboxView && (state == "" || state == "all" || state == "running" || state == "sleeping" || state == "other"):
	case sandboxView:
		writeSearchProblem(w, 422, "无效的沙盒状态筛选")
		return
	default:
		switch state {
		case "", "all", "running", "live", "stale", "waiting", "completed", "failed", "interrupted", "active", "error":
		default:
			writeSearchProblem(w, 422, "无效的状态筛选")
			return
		}
	}
	size, page := 24, 1
	for key, dst := range map[string]*int{"page": &page, "page_size": &size} {
		if raw := q.Get(key); raw != "" {
			v, e := strconv.Atoi(raw)
			if e != nil || v < 1 || v > 100000 {
				writeSearchProblem(w, 422, "无效的分页")
				return
			}
			*dst = v
		}
	}
	var exactOffset *int
	if list {
		size = 20
		if raw := q.Get("limit"); raw != "" {
			size, e = strconv.Atoi(raw)
			if e != nil {
				size = 0
			}
		}
		offset := 0
		if raw := q.Get("offset"); raw != "" {
			offset, e = strconv.Atoi(raw)
			if e != nil || offset < 0 {
				writeSearchProblem(w, 422, "无效的分页")
				return
			}
		}
		exactOffset = &offset
		if size > 0 {
			page = offset/size + 1
		}
	}
	if size < 1 || size > 100 {
		writeSearchProblem(w, 422, "每页数量应为 1–100")
		return
	}
	if sandboxView {
		writeSearchJSON(w, 200, h.service.SandboxView(sessionconsole.Options{User: target, AllUsers: target == "all", Query: q.Get("q"), State: state, Page: page, Size: size, Presentation: q.Get("presentation") == "true"}))
		return
	}
	view := h.service.View(sessionconsole.Options{User: target, AllUsers: admin && target == "all", Query: q.Get("q"), State: state, Page: page, Size: size, Offset: exactOffset, Today: !list, Presentation: q.Get("presentation") == "true"})
	if !admin {
		view.Resources = nil
		view.Online = 0
		view.Totals = sessionconsole.Counts{}
		for i := range view.Items {
			view.Items[i].Resources = []string{}
			view.Items[i].Counts = sessionconsole.Counts{}
			view.Items[i].UserID = ""
		}
	}
	if list {
		writeSearchJSON(w, 200, struct {
			sessionconsole.Snapshot
			Limit  int `json:"limit"`
			Offset int `json:"offset"`
		}{view, size, *exactOffset})
		return
	}
	writeSearchJSON(w, 200, view)
}
