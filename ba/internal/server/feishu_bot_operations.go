package server

import (
	"net/http"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
)

var feishuBotOperationFields = map[string][]string{
	"im_messages_reply":         {"params", "data", "request_id", "reference_scope"},
	"messages_get":              {"message_id", "chat_id", "chat_type", "identity", "reference_scope"},
	"messages_list":             {"chat_id", "chat_type", "page_token", "identity", "reference_scope"},
	"message_names":             {"message_ids", "chat_ids", "reference_scope"},
	"message_resource_download": {"message_id", "file_key", "type", "identity", "chat_id", "chat_type", "reference_scope"},
	"message_send":              {"chat_id", "user_id", "text", "idempotency_key", "reference_scope", "question", "card_callback_enabled"},
	"message_reply":             {"message_id", "text", "idempotency_key", "reference_scope", "question", "card_callback_enabled"},
	"operations_get":            {"operation_id", "idempotency_key", "request_id", "reference_scope"},
	"docs_documents_get":        {"params", "reference_scope"},
	"users_get":                 {"user_id", "reference_scope"},
	"document_metadata":         {"type", "token", "reference_scope"},
	"im_chat_members_get":       {"params", "reference_scope"},
	"im_chat_members_bots":      {"params", "reference_scope"},
	"im_chats_get":              {"params", "reference_scope"},
	"im_files_upload":           {"data", "request_id", "reference_scope"},
	"im_images_upload":          {"data", "request_id", "reference_scope"},
	"im_messages_create":        {"params", "data", "request_id", "reference_scope"},
}

func (h *connectorHandler) feishuBotOperation(w http.ResponseWriter, r *http.Request, sw *managedconnectors.SuperWorkClient, token, connection string) {
	operation := r.PathValue("operation")
	fields, ok := feishuBotOperationFields[operation]
	if !ok {
		writeJSONError(w, 404, "机器人操作不存在")
		return
	}
	var input map[string]any
	if !decodeBotRequest(w, r, &input) {
		return
	}
	for key := range input {
		allowed := false
		for _, field := range fields {
			if field == key {
				allowed = true
				break
			}
		}
		if !allowed {
			writeJSONError(w, 422, "机器人操作参数无效")
			return
		}
	}
	scope, ok := input["reference_scope"].(map[string]any)
	if !ok || scope["connection_id"] != connection || scope["app_id"] == nil || scope["app_id"] == "" {
		writeJSONError(w, 422, "请保留原消息或资源的连接和应用来源")
		return
	}
	_, result, err := sw.Request(r.Context(), http.MethodPost, "/api/feishu/connections/"+url.PathEscape(connection)+"/operations/"+operation, token, input)
	if err != nil {
		managedFailure(w, err)
		return
	}
	if operation == "message_resource_download" {
		if data, ok := result["data"].(map[string]any); ok {
			public := map[string]any{}
			for _, key := range []string{"artifact_id", "name", "size", "sha256", "content_type", "expires_at", "reference_scope"} {
				if value, exists := data[key]; exists {
					public[key] = value
				}
			}
			if artifact, ok := public["artifact_id"].(string); ok {
				public["download_path"] = feishuBotsPath + "/" + connection + "/files/" + url.PathEscape(artifact)
			}
			result["data"] = public
		}
	}
	writeUserJSON(w, 200, result)
}
