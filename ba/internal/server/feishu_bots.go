package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

const feishuBotsPath = "/api/feishu/bots"
const feishuBotPath = feishuBotsPath + "/{connection_id}"
const feishuBotActionsPath = feishuBotPath + "/actions"
const feishuBotSubscriptionPath = feishuBotPath + "/subscription"
const feishuBotDisconnectPath = feishuBotPath + "/disconnect"
const feishuBotOperationPath = feishuBotPath + "/operations/{operation}"
const feishuBotFilesPath = feishuBotPath + "/files"
const feishuBotFilePath = feishuBotFilesPath + "/{artifact_id}"

var feishuBotIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,160}$`)

func decodeBotRequest(w http.ResponseWriter, r *http.Request, input any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(input) != nil || decoder.Decode(new(any)) != io.EOF {
		writeJSONError(w, 422, "机器人请求无效")
		return false
	}
	return true
}

func (h *connectorHandler) feishuBots(w http.ResponseWriter, r *http.Request, _ pluginconfig.Identity, subject string) {
	broker := h.managed[feishu.Name]
	if broker == nil || !broker.SuperWork.Configured() {
		writeJSONError(w, 503, "机器人连接服务暂不可用")
		return
	}
	token, err := h.managedPAT(r, subject)
	if err != nil {
		managedFailure(w, err)
		return
	}
	connection := r.PathValue("connection_id")
	if connection != "" && !feishuBotIdentifier.MatchString(connection) {
		writeJSONError(w, 422, "机器人连接标识无效")
		return
	}
	method, route := r.Method, "/api/feishu/connections"
	var body any
	if connection == "" {
		if method == http.MethodPost {
			var input struct {
				RequestID string `json:"request_id"`
			}
			if !decodeBotRequest(w, r, &input) {
				return
			}
			if input.RequestID == "" {
				writeJSONError(w, 422, "创建机器人需要原请求编号")
				return
			}
			body = map[string]any{"purpose": "bot", "request_id": input.RequestID}
		}
	} else {
		route += "/" + url.PathEscape(connection)
		switch {
		case r.URL.Path == feishuBotsPath+"/"+connection+"/actions":
			var input struct {
				Action       string   `json:"action"`
				AttemptID    string   `json:"attempt_id,omitempty"`
				Capabilities []string `json:"capabilities,omitempty"`
			}
			if !decodeBotRequest(w, r, &input) {
				return
			}
			switch input.Action {
			case "app", "poll", "cancel", "check", "finish", "permissions", "authorize":
			default:
				writeJSONError(w, 422, "机器人授权步骤无效")
				return
			}
			route += "/actions"
			body = input
		case r.URL.Path == feishuBotsPath+"/"+connection+"/subscription":
			if method == http.MethodPost {
				var input struct {
					PushURL string `json:"push_url"`
				}
				if !decodeBotRequest(w, r, &input) {
					return
				}
				route = "/v1/subscriptions"
				body = map[string]any{"connection_id": connection, "push_url": input.PushURL}
			} else {
				var input struct {
					Enabled *bool `json:"enabled"`
				}
				if !decodeBotRequest(w, r, &input) {
					return
				}
				if input.Enabled == nil {
					writeJSONError(w, 422, "请明确是否启用推送")
					return
				}
				route = "/v1/subscriptions/" + url.PathEscape(connection)
				body = input
			}
		case r.URL.Path == feishuBotsPath+"/"+connection+"/disconnect":
			route = "/v1/connections/" + url.PathEscape(connection) + "/disconnect"
			body = map[string]any{}
		case r.PathValue("operation") != "":
			h.feishuBotOperation(w, r, broker.SuperWork, token, connection)
			return
		case r.PathValue("artifact_id") != "" || r.URL.Path == feishuBotsPath+"/"+connection+"/files":
			h.feishuBotFiles(w, r, broker, token, connection)
			return
		}
	}
	_, result, err := broker.SuperWork.Request(r.Context(), method, route, token, body)
	if err != nil {
		managedFailure(w, err)
		return
	}
	if connection == "" && method == http.MethodGet {
		items := []any{}
		if all, ok := result["items"].([]any); ok {
			for _, item := range all {
				if view, ok := item.(map[string]any); ok && view["purpose"] == "bot" {
					items = append(items, view)
				}
			}
		}
		result = map[string]any{"items": items}
	}
	writeUserJSON(w, 200, result)
}
