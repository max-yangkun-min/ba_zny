package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/pluginhost"
)

const pluginHostPath = "/api/sessions/{session_id}/plugins/{name}/host"
const pluginConfigPath = "/api/sessions/{session_id}/plugins/{name}/config"
const pluginConfigPreparePath = "/api/sessions/{session_id}/plugins/{name}:prepare-config"

type pluginConfigHandler struct {
	store           *pluginconfig.Store
	database        *sql.DB
	identity        consoleIdentity
	admin           *sessionConsoleHandler
	python          string
	builtinPackages sessionmcp.BuiltinPackages
	failure         error
	organization    func(context.Context, *http.Request) (string, error)
	host            *pluginHostGateway
}

func (h *pluginConfigHandler) identityForUser(ctx context.Context, user string) (pluginconfig.Identity, error) {
	id := pluginconfig.Identity{UserID: user}
	var org sql.NullString
	err := h.database.QueryRowContext(ctx, `SELECT org_id FROM users WHERE id=$1`, user).Scan(&org)
	if err != nil {
		return id, err
	}
	id.OrgID = org.String

	return id, nil
}
func configFailure(w http.ResponseWriter, err error) {
	status := http.StatusServiceUnavailable
	message := "插件配置暂时不可用，请稍后重试"
	switch {
	case errors.Is(err, pluginconfig.ErrForbidden):
		status = 403
		message = err.Error()
	case errors.Is(err, pluginconfig.ErrConflict):
		writeUserJSON(w, http.StatusConflict, map[string]any{"detail": map[string]string{"code": "plugin_config_conflict", "message": err.Error()}})
		return
	case errors.Is(err, pluginconfig.ErrInvalid):
		status = 422
		message = err.Error()
	case errors.Is(err, pluginconfig.ErrContract):
		status = 422
		message = err.Error()
	case errors.Is(err, pluginconfig.ErrRestore):
		message = err.Error()
	}
	writeJSONError(w, status, message)
}

func (h *pluginConfigHandler) packageFor(r *http.Request, name string) (string, error) {
	if pkg, ok := h.builtinPackages[name]; ok {
		return pkg.Root, nil
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.python+"/api/internal/plugin-config/package?name="+url.QueryEscape(name), nil)
	if err != nil {
		return "", err
	}
	for _, key := range []string{"Authorization", "Cookie"} {
		req.Header.Set(key, r.Header.Get(key))
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return "", errors.New("插件商店暂不可用")
	}
	var out struct {
		Package string `json:"package"`
	}
	err = json.NewDecoder(io.LimitReader(response.Body, 16<<10)).Decode(&out)
	if err != nil || out.Package == "" {
		return "", pluginconfig.ErrContract
	}
	return out.Package, nil
}
func (h *pluginConfigHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	if h.identity == nil {
		configFailure(w, errors.New("identity unavailable"))
		return
	}
	user, claims, err := h.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	sessionID := r.PathValue("session_id")
	accountConfig := sessionID == "_account"
	if accountConfig {
		if strings.HasSuffix(r.URL.Path, "/host") || (r.URL.Query().Get("scope") != "" && r.URL.Query().Get("scope") != "personal") {
			configFailure(w, pluginconfig.ErrForbidden)
			return
		}
	} else {
		var owner sql.NullString
		if err = h.database.QueryRowContext(r.Context(), `SELECT user_id FROM sessions WHERE id=$1`, sessionID).Scan(&owner); err != nil || !owner.Valid || owner.String != user {
			writeJSONError(w, 403, "只能配置自己的插件")
			return
		}
	}
	id, err := h.identityForUser(r.Context(), user)
	if err != nil {
		configFailure(w, err)
		return
	}
	id.Admin, err = h.admin.admin(r.Context(), user, claims)
	if err != nil {
		configFailure(w, err)
		return
	}
	scope := r.URL.Query().Get("scope")
	if scope == "" {
		scope = "personal"
	}
	if scope != "personal" && scope != "global" {
		configFailure(w, pluginconfig.ErrContract)
		return
	}
	if scope == "global" && !id.Admin {
		configFailure(w, pluginconfig.ErrForbidden)
		return
	}
	name := r.PathValue("name")
	root, err := h.packageFor(r, name)
	if err != nil {
		configFailure(w, err)
		return
	}
	contract, err := pluginconfig.LoadContract(root)
	if err != nil {
		configFailure(w, err)
		return
	}
	needsConfig := contract != nil && len(contract.Fields) > 0
	if needsConfig && (h.failure != nil || h.store == nil) {
		configFailure(w, h.failure)
		return
	}
	hostControl := strings.HasSuffix(r.URL.Path, "/host")
	hosted := hostedPackage(root, name)
	if needsConfig || hostControl || hosted {
		if h.organization != nil {
			current, lookupErr := h.organization(r.Context(), r)
			if lookupErr != nil {
				configFailure(w, lookupErr)
				return
			}
			changed, syncErr := (&sessionmcp.Store{DB: h.database}).SyncOrganization(r.Context(), user, current)
			if syncErr != nil {
				configFailure(w, syncErr)
				return
			}
			id.OrgID = current
			if changed && h.host != nil {
				h.host.notify()
			}
		}
		if (hostControl || hosted || contract.HasScope("global")) && id.OrgID == "" {
			writeJSONError(w, http.StatusConflict, "当前账号尚未加入组织，请联系管理员")
			return
		}
	}
	if hostControl {
		if !id.Admin {
			configFailure(w, pluginconfig.ErrForbidden)
			return
		}
		if h.host == nil {
			writeJSONError(w, 503, "插件服务暂时不可用")
			return
		}
		if r.Method == http.MethodPost {
			request, _ := http.NewRequestWithContext(r.Context(), "POST", h.host.hostURL+"/restart?key="+pluginhost.Key(id.OrgID, name), nil)
			request.Header.Set("Authorization", "Bearer "+h.host.token)
			response, callErr := h.host.client.Do(request)
			if callErr != nil {
				writeJSONError(w, 503, "插件服务暂时不可用")
				return
			}
			response.Body.Close()
			if response.StatusCode != 202 {
				writeJSONError(w, 503, "插件服务暂时不可用")
				return
			}
		}
		writeUserJSON(w, 200, map[string]any{"host": h.hostSummary(r.Context(), id.OrgID, name, root)})
		return
	}
	var state *pluginconfig.State
	if r.Method == http.MethodPut {
		var update pluginconfig.Update
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&update) != nil {
			configFailure(w, pluginconfig.ErrContract)
			return
		}
		state, err = h.store.Update(r.Context(), id, name, scope, contract, update)
		if err == nil && h.host != nil {
			h.host.notify()
		}
	} else {
		state, err = h.store.Read(r.Context(), id, name, scope, contract)
	}
	if err != nil {
		configFailure(w, err)
		return
	}
	result := map[string]any{"plugin": name, "config": state}
	if !accountConfig {
		result["can_configure_global"] = id.Admin && contract.HasScope("global")
		result["host"] = h.hostSummary(r.Context(), id.OrgID, name, root)
	}
	writeUserJSON(w, 200, result)
}

func (h *pluginConfigHandler) activation(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		configFailure(w, h.failure)
		return
	}
	var in struct {
		SessionID string `json:"session_id"`
		Plugin    string `json:"plugin"`
		Package   string `json:"package"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in) != nil {
		configFailure(w, pluginconfig.ErrContract)
		return
	}
	var user string
	if err := h.database.QueryRowContext(r.Context(), `SELECT user_id FROM sessions WHERE id=$1`, in.SessionID).Scan(&user); err != nil {
		configFailure(w, err)
		return
	}
	id, err := h.identityForUser(r.Context(), user)
	if err != nil {
		configFailure(w, err)
		return
	}
	c, err := pluginconfig.LoadContract(in.Package)
	if err != nil {
		configFailure(w, err)
		return
	}
	state, err := h.store.Read(r.Context(), id, in.Plugin, "personal", c)
	if err != nil {
		configFailure(w, err)
		return
	}
	state.Values = map[string]any{}
	state.WriteOnly = []string{}
	state.Schema = nil
	if !state.GlobalReady {
		state.State = "required"
		reason := "请联系管理员填写共享配置"
		state.Reason = &reason
	}
	writeUserJSON(w, 200, map[string]any{"config": state})
}

func (h *pluginConfigHandler) catalog(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	if h.identity == nil {
		configFailure(w, errors.New("identity unavailable"))
		return
	}
	user, _, err := h.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.python+"/api/plugins/catalog", nil)
	if err != nil {
		configFailure(w, err)
		return
	}
	for _, key := range []string{"Authorization", "Cookie"} {
		req.Header.Set(key, r.Header.Get(key))
	}
	response, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
	if err != nil {
		configFailure(w, err)
		return
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		configFailure(w, errors.New("catalog unavailable"))
		return
	}
	var out struct {
		Plugins  []map[string]any `json:"plugins"`
		Complete *bool            `json:"complete,omitempty"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 2<<20)).Decode(&out) != nil {
		configFailure(w, pluginconfig.ErrContract)
		return
	}
	// Image packages carry no account installation to bind to an organization.
	var needsAccount bool
	for _, entry := range out.Plugins {
		name, _ := entry["name"].(string)
		required, _ := entry["auth_required"].(bool)
		if _, bundled := h.builtinPackages[name]; !bundled || required {
			needsAccount = true
			break
		}
	}
	if needsAccount && h.organization != nil {
		if current, lookupErr := h.organization(r.Context(), r); lookupErr == nil {
			changed, syncErr := (&sessionmcp.Store{DB: h.database}).SyncOrganization(r.Context(), user, current)
			if syncErr == nil && changed && h.host != nil {
				h.host.notify()
			}
		}
	}
	statuses := map[string]string{}
	if needsAccount && h.store != nil {
		var id pluginconfig.Identity
		id, err = h.identityForUser(r.Context(), user)
		if err == nil {
			statuses, err = h.store.AuthStatuses(r.Context(), id)
		}
	}
	configAvailable := err == nil && h.store != nil
	for _, entry := range out.Plugins {
		required, _ := entry["auth_required"].(bool)
		delete(entry, "auth_required")
		status := "ready"
		if required {
			status = "login_required"
			if !configAvailable {
				status = "unavailable"
			}
		}
		name, _ := entry["name"].(string)
		_, bundled := h.builtinPackages[name]
		if current, ok := statuses[name]; ok && (!bundled || required) {
			status = current
		}
		entry["auth_status"] = status
	}
	writeUserJSON(w, 200, out)
}
