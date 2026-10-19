package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"sort"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

const connectorActivationPath = "/api/sessions/{session_id}/connectors/{name}:activation"

func (h *connectorHandler) selected(ctx context.Context, user, session string) (map[string]bool, error) {
	selected := map[string]bool{}
	if session == "" {
		return selected, nil
	}
	var raw string
	if err := h.store.DB.QueryRowContext(ctx, `SELECT COALESCE(plugin_selection,'[]') FROM sessions WHERE id=$1 AND user_id=$2`, session, user).Scan(&raw); err != nil {
		return nil, err
	}
	var names []string
	if err := json.Unmarshal([]byte(raw), &names); err != nil {
		return nil, err
	}
	for _, name := range names {
		selected[name] = true
	}
	return selected, nil
}

func (h *connectorHandler) activate(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity) {
	session, name := r.PathValue("session_id"), r.PathValue("name")
	if !sessionmcp.IsLocalConnector(name) {
		writeJSONError(w, 422, "请选择连接器列表中的项目")
		return
	}
	var input struct {
		Active bool `json:"active"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil {
		writeJSONError(w, 422, "连接器选择无效")
		return
	}
	var previous string
	err := h.store.DB.QueryRowContext(r.Context(), `SELECT COALESCE(plugin_selection,'[]') FROM sessions WHERE id=$1 AND user_id=$2`, session, id.UserID).Scan(&previous)
	if errors.Is(err, sql.ErrNoRows) {
		writeJSONError(w, 403, "只能修改自己的对话")
		return
	}
	var names []string
	if err != nil || json.Unmarshal([]byte(previous), &names) != nil {
		writeJSONError(w, 503, "对话选择暂时不可用")
		return
	}
	if input.Active {
		root, _, pkg, err := h.packageFor(r, id, name)
		if err != nil || pkg.Connector == nil {
			writeJSONError(w, 422, "连接器包暂时不可用")
			return
		}
		connection, err := h.config.store.ReadConnection(r.Context(), id, name)
		if err != nil || connection.Status != "connected" || !h.store.Local.ConnectionMatches(id.UserID, name, connection.Digest, pkg) {
			writeJSONError(w, 409, "请先连接并验证账号")
			return
		}
		config, err := h.store.Config.Load(r.Context(), id.OrgID, id.UserID, name, root)
		if err != nil || config.Status != "ready" || config.PersonalRevision != connection.ConfigRevision {
			writeJSONError(w, 409, "请先连接并验证账号")
			return
		}
		if err := h.dispatcher.PreparePluginCatalog(r.Context(), sessionmcp.Identity{UserID: id.UserID}, name); err != nil {
			writeJSONError(w, 503, "连接器工具目录未能准备，请重试")
			return
		}
	}
	// CAS preserves another plugin selection made while this request was loading.
	next := []string{}
	for _, value := range names {
		if value != name {
			next = append(next, value)
		}
	}
	if input.Active {
		next = append(next, name)
	}
	sort.Strings(next)
	raw, _ := json.Marshal(next)
	result, err := h.store.DB.ExecContext(r.Context(), `UPDATE sessions SET plugin_selection=$1 WHERE id=$2 AND user_id=$3 AND COALESCE(plugin_selection,'[]')=$4`, string(raw), session, id.UserID, previous)
	if err != nil {
		writeJSONError(w, 503, "对话选择暂时不可用")
		return
	}
	count, err := result.RowsAffected()
	if err != nil || count != 1 {
		writeJSONError(w, 409, "选择已变化，请刷新后重试")
		return
	}
	writeUserJSON(w, 200, map[string]any{"plugin": map[string]any{"name": name, "active": input.Active, "status": "valid", "reason": nil}, "sync_version": 0})
}
