package server

import (
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/http"
)

const connectorAuthorizationPath = "/api/connectors/{name}/authorization"
const connectorDiagnosticsPath = "/api/connectors/{name}/diagnostics"

func (h *connectorHandler) feishuAuthorization(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, subject string) {
	if h.feishu == nil {
		writeJSONError(w, 503, "飞书连接服务暂不可用")
		return
	}
	_, _, pkg, e := h.packageFor(r, id, feishu.Name)
	if e != nil {
		writeJSONError(w, 422, "飞书连接器暂不可用")
		return
	}
	token, e := h.feishuPAT(r, subject)
	if e != nil {
		feishuFailure(w, e)
		return
	}
	if r.URL.Path == "/api/connectors/"+feishu.Name+"/diagnostics" {
		result, e := h.feishu.Diagnostics(r.Context(), id, token)
		if e != nil {
			feishuFailure(w, e)
			return
		}
		writeUserJSON(w, 200, result)
		return
	}
	if r.Method == http.MethodGet {
		v, e := h.feishu.View(r.Context(), id, token)
		if e != nil {
			feishuFailure(w, e)
			return
		}
		writeUserJSON(w, 200, v)
		return
	}
	var input feishu.Action
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil {
		writeJSONError(w, 422, "授权请求无效")
		return
	}
	v, e := h.feishu.Authorize(r.Context(), id, pkg.AuthorizationDigest, token, input)
	if e != nil {
		feishuFailure(w, e)
		return
	}
	writeUserJSON(w, 200, v)
}
func feishuFailure(w http.ResponseWriter, e error) {
	var remote *feishu.RemoteError
	if errors.As(e, &remote) {
		status := remote.Status
		if status < 400 || status > 599 {
			status = 502
		}
		writeUserJSON(w, status, map[string]any{"detail": remote.Message, "code": remote.Code, "trace_id": remote.TraceID})
		return
	}
	if errors.Is(e, pluginconfig.ErrConflict) {
		writeJSONError(w, 409, "连接状态已变化，请刷新查看当前绑定后重试；不会覆盖新连接")
		return
	}
	writeJSONError(w, 422, e.Error())
}
