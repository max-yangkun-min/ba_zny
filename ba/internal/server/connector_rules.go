package server

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"net/http"
)

func (h *connectorHandler) rules(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, name string) {
	var patch map[string]string
	if r.Method == http.MethodPut {
		var input struct {
			Set map[string]string `json:"set"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || input.Set == nil {
			writeJSONError(w, 422, "请提交使用规则设置")
			return
		}
		patch = input.Set
	}
	// Only the settings read/write path fetches current grants. Invocation admission
	// uses cached routing fields, never a remote grant lookup here.
	statuses := map[string]string{}
	if broker := h.managed[name]; broker != nil && broker.Policy().Provider == "feishu" {
		view, err := broker.View(r.Context(), id, "")
		if err == nil {
			raw, _ := json.Marshal(view["operations"])
			var operations []struct {
				ID     string `json:"id"`
				Tool   string `json:"tool_name"`
				Status string `json:"status"`
			}
			if json.Unmarshal(raw, &operations) == nil {
				for _, op := range operations {
					tool := op.Tool
					if tool == "" {
						tool = op.ID
					}
					statuses[tool] = op.Status
				}
			}
		}
	}
	rules, err := h.store.ConnectorRules(r.Context(), sessionmcp.Identity{UserID: id.UserID, SessionID: "user:" + id.UserID}, name, patch)
	if err != nil {
		writeJSONError(w, 422, "使用规则暂不可用，请刷新连接设置后重试")
		return
	}
	if broker := h.managed[name]; broker != nil && broker.Policy().Provider == "feishu" {
		for i := range rules.Groups {
			state := "authorized"
			for _, tool := range rules.Groups[i].Tools {
				status := statuses[tool]
				if status == "" || status == "unknown" || status == "temporarily_unavailable" {
					state = "unknown"
					break
				}
				if status != "available" {
					state = "required"
				}
			}
			rules.Groups[i].Authorization = state
		}
	}
	writeJSON(w, 200, rules)
}
