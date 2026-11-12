package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

const connectorRulesPath = "/api/connectors/{name}/rules"

const connectorGuidePath = "/api/connectors/{name}/guide"

const connectorListPath = "/api/connectors"
const connectorConnectionPath = "/api/connectors/{name}/connection"
const connectorVerifyPath = "/api/connectors/{name}/connection:verify"

type connectorHandler struct {
	email          *pluginconfig.EmailService
	cookieName     string
	resolvePAT     func(context.Context, string, string) (string, error)
	managed        map[string]*managedconnectors.Broker
	discoverRemote func(context.Context, string, string) ([]*mcp.Tool, error)
	config         *pluginConfigHandler
	dispatcher     *sessionmcp.Dispatcher
	store          *sessionmcp.Store
}

func (h *connectorHandler) packageFor(r *http.Request, id pluginconfig.Identity, name string) (string, string, *sessionmcp.Package, error) {
	root, digest, pkg, err := h.store.PackageFor(r.Context(), id.UserID, id.OrgID, name)
	if err != nil || pkg == nil || pkg.Connector == nil {
		return "", "", nil, errors.New("连接器声明不可用")
	}
	return root, digest, pkg, nil
}

func (h *connectorHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	user, claims, err := h.config.identity(r.Context(), r)
	if err != nil {
		auth.WriteAuthFailure(w, err)
		return
	}
	if h.config.store == nil {
		configFailure(w, h.config.failure)
		return
	}
	id, err := h.config.identityForUser(r.Context(), user)
	if err != nil {
		configFailure(w, err)
		return
	}
	if h.config.organization != nil {
		current, lookupErr := h.config.organization(r.Context(), r)
		if lookupErr != nil {
			configFailure(w, lookupErr)
			return
		}
		if _, syncErr := h.store.SyncOrganization(r.Context(), user, current); syncErr != nil {
			configFailure(w, syncErr)
			return
		}
		id.OrgID = current
	}
	ctx, cancel := context.WithTimeout(r.Context(), 150*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	if r.URL.Path == fallbackEmailConfigPath {
		h.emailConfiguration(w, r, user, claims)
		return
	}
	if r.URL.Path == feishuBotsPath || strings.HasPrefix(r.URL.Path, feishuBotsPath+"/") {
		subject := ""
		if claims != nil {
			subject = claims.Sub
		}
		h.feishuBots(w, r, id, subject)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/files") || r.PathValue("artifact_id") != "" {
		subject := ""
		if claims != nil {
			subject = claims.Sub
		}
		h.managedConnectorFiles(w, r, id, subject)
		return
	}
	if r.URL.Path == connectorPackageValidationPath {
		h.validatePackage(w, r, id)
		return
	}

	if r.PathValue("session_id") != "" {
		h.activate(w, r, id)
		return
	}
	if r.Method == http.MethodPatch || r.Method == http.MethodPost && r.URL.Path == connectorListPath || r.Method == http.MethodDelete && !strings.HasSuffix(r.URL.Path, "/connection") {
		h.manage(w, r, id)
		return
	}

	if r.URL.Path == connectorListPath {
		h.list(w, r, id)
		return
	}
	name := r.PathValue("name")
	if strings.HasSuffix(r.URL.Path, "/push-settings") {
		subject := ""
		if claims != nil {
			subject = claims.Sub
		}
		h.pushSettings(w, r, id, subject)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/rules") {
		h.rules(w, r, id, name)
		return
	}

	if strings.HasSuffix(r.URL.Path, "/guide") {
		guide, err := h.store.ReadConnectorGuide(r.Context(), sessionmcp.Identity{UserID: user, SessionID: "user:" + user}, name, r.URL.Query().Get("section"))
		if err != nil {
			writeJSONError(w, 422, err.Error())
			return
		}
		writeJSON(w, 200, guide)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/diagnostics") && h.managed[name] == nil {
		writeJSONError(w, http.StatusNotFound, "此连接器暂不提供排查记录")
		return
	}
	if h.managed[name] != nil && (strings.HasSuffix(r.URL.Path, "/authorization") || strings.HasSuffix(r.URL.Path, "/diagnostics")) {
		subject := ""
		if claims != nil {
			subject = claims.Sub
		}
		h.managedAuthorization(w, r, id, subject)
		return
	}
	if r.Method == http.MethodDelete {
		if !sessionmcp.ValidConnectorName(name) {
			writeJSONError(w, 422, "连接器名称无效")
			return
		}
		h.disconnect(w, r, id, name)
		return
	}
	root, _, pkg, err := h.packageFor(r, id, name)
	if err != nil {
		writeJSONError(w, 422, "连接器尚未准备好，请刷新列表后重试")
		return
	}
	contract, err := pluginconfig.LoadConnectorContract(root)
	if err != nil || contract.HasScope("global") {
		configFailure(w, pluginconfig.ErrContract)
		return
	}
	if h.managedPackage(pkg, name) && (r.Method == http.MethodPut || r.Method == http.MethodPost) {
		subject := ""
		if claims != nil {
			subject = claims.Sub
		}
		token, err := h.managedPAT(r, subject)
		if err != nil {
			managedFailure(w, err)
			return
		}
		action := "check"
		if r.Method == http.MethodPut {
			action = "finish"
		}
		if _, err := h.managed[name].Authorize(ctx, id, pkg.AuthorizationDigest, token, managedconnectors.Action{Action: action}); err != nil {
			managedFailure(w, err)
			return
		}
		h.view(w, r, id, name, root, contract, pkg)
		return
	}
	tool := pkg.Connector.Lifecycle.Verify
	loginSession := ""
	if r.Method == http.MethodPut {
		var update struct {
			pluginconfig.Update
			SessionID string `json:"session_id,omitempty"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&update) != nil {
			configFailure(w, pluginconfig.ErrContract)
			return
		}
		if pkg.Connector.Authorization != nil {
			var ownedSession string
			if update.SessionID == "" {
				writeJSONError(w, 403, "请使用自己的沙盒登录页面完成认证")
				return
			}
			lookupErr := h.store.DB.QueryRowContext(ctx, `SELECT id FROM sessions WHERE id=$1 AND user_id=$2`, update.SessionID, user).Scan(&ownedSession)
			if errors.Is(lookupErr, sql.ErrNoRows) {
				writeJSONError(w, 403, "请使用自己的沙盒登录页面完成认证")
				return
			}
			if lookupErr != nil {
				writeJSONError(w, 503, "登录服务暂时不可用，请稍后重试")
				return
			}
			loginSession = update.SessionID
		}
		var revision int64
		if contract == nil || len(contract.Fields) == 0 {
			if len(update.Set) != 0 || len(update.Remove) != 0 || update.ExpectedRevision != nil && *update.ExpectedRevision != "0" {
				configFailure(w, pluginconfig.ErrContract)
				return
			}
			if err := h.config.store.ClearConnection(ctx, id, name); err != nil {
				configFailure(w, err)
				return
			}
		} else {
			state, err := h.config.store.Update(ctx, id, name, "personal", contract, update.Update)
			if err != nil {
				configFailure(w, err)
				return
			}
			revision, _ = strconv.ParseInt(*state.Revision, 10, 64)
		}
		if _, err := h.config.store.BeginConnection(ctx, id, name, pkg.AuthorizationDigest, revision); err != nil {
			configFailure(w, err)
			return
		}
		tool = pkg.Connector.Lifecycle.Connect
	} else if r.Method != http.MethodPost {
		h.view(w, r, id, name, root, contract, pkg)
		return
	}
	// Local connectors bypass Hub installation. Prepare their immutable tool
	// catalog on explicit connection so later lazy search never starts stdio.
	if err := h.dispatcher.PreparePluginCatalog(ctx, sessionmcp.Identity{UserID: user}, name); err != nil {
		writeJSONError(w, 503, "连接器工具目录未能准备，请重试")
		return
	}
	identity := sessionmcp.Identity{UserID: user, SessionID: "user:" + user}
	if loginSession != "" {
		identity.SessionID = loginSession
	}
	result, err := h.dispatcher.AdmitAndDispatch(ctx, identity, "plugin:"+name+"/"+tool.Server, tool.Tool, map[string]any{}, sessionmcp.ConnectionPurpose)
	if err != nil {
		var admission sessionmcp.AdmissionError
		if errors.As(err, &admission) {
			writeJSONError(w, 502, string(admission))
			return
		}
		writeJSONError(w, 502, "连接验证未完成，请重试；原连接状态已更新")
		return
	}
	if result.IsError {
		raw, _ := json.Marshal(result.StructuredContent)
		var failure struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &failure)
		if failure.Message == "" {
			failure.Message = "认证失败或目标不可达，请检查填写信息"
		}
		writeUserJSON(w, 422, map[string]any{"detail": failure.Message})
		return
	}
	h.view(w, r, id, name, root, contract, pkg)
}

func (h *connectorHandler) disconnect(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, name string) {
	ctx := r.Context()
	if err := h.revoke(r, id, name); err != nil {
		configFailure(w, err)
		return
	}
	root, _, pkg, packageErr := h.packageFor(r, id, name)

	if packageErr == nil {
		if contract, err := pluginconfig.LoadConnectorContract(root); err == nil {
			h.view(w, r, id, name, root, contract, pkg)
			return
		}
	}
	connection, err := h.config.store.ReadConnection(ctx, id, name)
	if err != nil {
		configFailure(w, err)
		return
	}
	reason := "连接器包暂时不可用，连接已断开"
	config := &pluginconfig.State{State: "error", Reason: &reason, Values: map[string]any{}, WriteOnly: []string{}, Errors: []map[string]string{}}
	writeUserJSON(w, 200, map[string]any{"name": name, "config": config, "connection": connection})
}

func (h *connectorHandler) view(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, name, root string, contract *pluginconfig.Contract, pkg *sessionmcp.Package) {
	config, err := h.config.store.Read(r.Context(), id, name, "personal", contract)
	if err != nil {
		configFailure(w, err)
		return
	}
	connection, err := h.config.store.ReadConnection(r.Context(), id, name)
	if err != nil {
		configFailure(w, err)
		return
	}
	if !h.connectionMatches(id, name, connection, config, pkg) {
		connection.Status, connection.AccountLabel = "disconnected", ""
	}
	if config.Schema == nil {
		config.Schema = map[string]any{"type": "object", "properties": map[string]any{}}
	}
	writeUserJSON(w, 200, map[string]any{"name": name, "config": config, "connection": connection, "authorization": pkg.Connector.Authorization, "display_name": pkg.DisplayName, "url": remoteConnectorURL(root), "description": pkg.Description})
}

func (h *connectorHandler) connectionMatches(id pluginconfig.Identity, name string, connection *pluginconfig.Connection, config *pluginconfig.State, pkg *sessionmcp.Package) bool {
	revision := "0"
	if config.Revision != nil {
		revision = *config.Revision
	}
	return strconv.FormatInt(connection.ConfigRevision, 10) == revision && h.store.Local.ConnectionMatches(id.UserID, name, connection.Digest, pkg)
}

func (h *connectorHandler) list(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity) {
	if h.store.Local == nil {
		writeJSONError(w, 503, "连接器目录暂时不可用")
		return
	}
	selected, err := h.selected(r.Context(), id.UserID, r.URL.Query().Get("session_id"))
	if err != nil {
		writeJSONError(w, 403, "只能查看自己的对话连接器")
		return
	}
	catalog, err := h.store.Local.ListForManagement(r.Context(), id.UserID)
	if err != nil {
		writeJSONError(w, 503, "连接器目录暂时不可用，请重试")
		return
	}
	items := []map[string]any{}
	sort.Slice(catalog, func(i, j int) bool { return catalog[i].Name < catalog[j].Name })
	for _, item := range catalog {
		if item.Name == pluginconfig.FallbackEmailName && (h.email == nil || !h.email.Available(r.Context())) {
			continue
		}
		if item.Package == nil {
			continue
		}
		contract, err := pluginconfig.LoadConnectorContract(item.Root)
		if err != nil || contract.HasScope("global") {
			continue
		}
		config, err := h.config.store.Read(r.Context(), id, item.Name, "personal", contract)
		if err != nil {
			configFailure(w, err)
			return
		}
		connection, err := h.config.store.ReadConnection(r.Context(), id, item.Name)
		if err != nil {
			configFailure(w, err)
			return
		}
		if !h.connectionMatches(id, item.Name, connection, config, item.Package) {
			connection.Status, connection.AccountLabel = "disconnected", ""
		}
		items = append(items, map[string]any{"name": item.Name, "display_name": item.Package.DisplayName, "icon": item.Icon(), "description": item.Package.Description, "source": item.Source, "connection": connection, "operations": len(item.Package.Connector.Operations), "active": selected[item.Name], "available": true, "authorization": item.Package.Connector.Authorization})
	}
	known := map[string]bool{}
	for _, item := range items {
		known[item["name"].(string)] = true
	}
	candidates := map[string]bool{}
	for name := range selected {
		candidates[name] = true
	}
	for _, item := range catalog {
		if item.Source == "personal" {
			candidates[item.Name] = true
		}
	}
	for name := range candidates {
		if name == pluginconfig.FallbackEmailName && (h.email == nil || !h.email.Available(r.Context())) {
			continue
		}
		if !known[name] && sessionmcp.ValidConnectorName(name) {
			source := "personal"
			if strings.HasPrefix(name, "connector.builtin.") {
				source = "builtin"
			}
			items = append(items, map[string]any{"name": name, "display_name": strings.TrimPrefix(name, "connector."+source+"."), "description": "连接器已移除或暂不可用，可取消选择；个人连接器可删除后重新创建。", "source": source, "operations": 0, "active": selected[name], "available": false, "connection": &pluginconfig.Connection{Status: "disconnected"}})
		}
	}

	writeUserJSON(w, 200, map[string]any{"connectors": items})
}

func (h *connectorHandler) revoke(r *http.Request, id pluginconfig.Identity, name string) error {
	ctx := r.Context()
	identity := sessionmcp.Identity{UserID: id.UserID, SessionID: "user:" + id.UserID}
	_, _, pkg, packageErr := h.packageFor(r, id, name)
	var logout *sessionmcp.Admission
	if packageErr == nil && pkg.Connector.Lifecycle.Disconnect != nil {
		hook := pkg.Connector.Lifecycle.Disconnect
		connection, err := h.config.store.ReadConnection(ctx, id, name)
		if err == nil && connection.Status == "connected" && h.store.Local.ConnectionMatches(id.UserID, name, connection.Digest, pkg) {
			admitted, err := h.store.Admit(ctx, identity, "plugin:"+name+"/"+hook.Server, sessionmcp.ConnectionPurpose)
			if err == nil {
				logout = &admitted
			}
		}
	}
	clear := func() error { return h.config.store.ClearConnection(ctx, id, name) }
	if h.managed[name] != nil && (pkg == nil || h.managedPackage(pkg, name)) {
		clear = func() error { return h.managed[name].Disconnect(ctx, id) }
		logout = nil
	}
	if err := clear(); err != nil {
		return err
	}
	if logout != nil {
		logoutCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		_ = h.dispatcher.Disconnect(logoutCtx, identity, *logout)
		cancel()
	}
	return nil
}

// Mail packages remain stdio until T4. A registered name alone must not change
// the behavior of a package that has not switched to the managed contract.
func (h *connectorHandler) managedPackage(pkg *sessionmcp.Package, name string) bool {
	return h.managed[name] != nil && pkg != nil && pkg.Connector != nil && pkg.Connector.Authorization != nil && (pkg.Connector.Authorization.Type == "device" || pkg.Connector.Authorization.Type == "managed")
}
