package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func feishuAction(a Admission, name string, args map[string]any, preview *actiongate.Preview) (bool, bool, bool, func(actiongate.Source) bool, error) {
	effect := a.ManagedOperationEffects[name]
	// Only trusted managed catalog entries classify reads. Unknown tools have no
	// original-place exemption and cannot invent a preview of hidden content.
	if effect == "read" {
		return false, true, true, nil, nil
	}
	target := ""
	conversation := ""
	message := ""
	person := ""
	var previewErr error
	preview.Title = "发送飞书消息"
	preview.Body = argumentText(args, "text")
	preview.Account = "飞书机器人"
	if a.PublicBinding != nil && strings.TrimSpace(a.PublicBinding.AccountLabel) != "" {
		preview.Account = a.PublicBinding.AccountLabel
	}
	switch name {
	case "message_send":
		conversation = argumentText(args, "chat_id")
		target = conversation
		if user := argumentText(args, "user_id"); user != "" {
			if target != "" {
				previewErr = errors.New("请明确一个消息接收对象；尚未执行")
			}
			target = user
			person = user
		}
	case "message_reply":
		message = argumentText(args, "message_id")
		target = message
		// The trusted original event's exact message ID fixes its Feishu chat.
		// Other reply targets require a provider preview contract; do not guess.
	case "im_messages_create":
		data, _ := args["data"].(map[string]any)
		params, _ := args["params"].(map[string]any)
		target = argumentText(data, "receive_id")
		if argumentText(params, "receive_id_type") == "chat_id" {
			conversation = target
		} else if argumentText(params, "receive_id_type") == "open_id" {
			person = target
		}
		if argumentText(data, "msg_type") != "text" {
			previewErr = errors.New("此消息类型暂不能完整预览，请改用文字消息；尚未执行")
		}
		var content map[string]any
		if json.Unmarshal([]byte(argumentText(data, "content")), &content) != nil {
			previewErr = errors.New("消息正文无法核对；尚未执行")
		}
		preview.Body = argumentText(content, "text")
	default:
		return true, true, false, nil, errors.New("此飞书操作暂不能生成完整确认预览；尚未执行")
	}
	if target == "" || preview.Body == "" {
		previewErr = errors.New("请明确飞书接收对象和完整消息正文；尚未执行")
	}
	preview.To = []string{target}
	preview.Details = args
	original := func(source actiongate.Source) bool {
		if !source.Bound || a.PublicBinding == nil || len(source.Places) == 0 {
			return false
		}
		targetChat := conversation
		if message != "" {
			// A known original message establishes the chat, not permission to
			// select an unrelated historical source as the current origin.
			for _, place := range source.Places {
				if place.Message == message {
					targetChat = place.Conversation
					break
				}
			}
		}
		if targetChat == "" && person == "" {
			return false
		}
		for _, place := range source.Places {
			if place.Connector != "feishu" || place.Connection != a.PublicBinding.ConnectionID || place.App != a.PublicBinding.AppID {
				return false
			}
			if person != "" {
				// A group sender is not permission to start a private chat.
				if place.ConversationType != "p2p" || place.Sender != person {
					return false
				}
			} else if place.Conversation != targetChat {
				return false
			}
		}
		return true
	}

	if name == "message_reply" {
		// This error is considered only if confirmation is needed. Owner+allow and
		// verified original-place/no-private-read remain normal replies.
		previewErr = errors.New("此回复需要用户确认，但接收会话暂不能精确预览。请改用message_send，明确chat_id或user_id；尚未执行")
	}
	return true, false, true, original, previewErr
}

// Resolve display names using the existing managed connector tools and current
// connection credentials. This is best effort metadata, never reply authority.
func (d *Dispatcher) feishuRecipientName(ctx context.Context, id Identity, a Admission, tool string, args map[string]any) string {
	if a.PublicBinding == nil {
		return ""
	}
	lookup := ""
	input := map[string]any{"reference_scope": map[string]any{"connection_id": a.PublicBinding.ConnectionID, "app_id": a.PublicBinding.AppID}}
	chat, user := argumentText(args, "chat_id"), argumentText(args, "user_id")
	if tool == "im_messages_create" {
		data, _ := args["data"].(map[string]any)
		params, _ := args["params"].(map[string]any)
		switch argumentText(params, "receive_id_type") {
		case "chat_id":
			chat = argumentText(data, "receive_id")
		case "open_id":
			user = argumentText(data, "receive_id")
		}
	}
	switch {
	case chat != "":
		lookup = "im_chats_get"
		input["params"] = map[string]any{"chat_id": chat}
	case user != "":
		lookup = "users_get"
		input["user_id"] = user
	default:
		return ""
	}
	input, err := withFixedArguments(input, a.FixedArguments)
	if err != nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	entry, err := d.acquireForPurpose(ctx, id, a, AgentPurpose)
	if err != nil {
		return ""
	}
	result, err := entry.session.CallTool(ctx, &mcp.CallToolParams{Name: lookup, Arguments: input, Meta: invocationMeta(id, a)})
	d.release(id, a, entry, err != nil)
	if err != nil || result == nil || result.IsError {
		return ""
	}
	var response map[string]any
	if result.StructuredContent != nil {
		raw, _ := json.Marshal(result.StructuredContent)
		_ = json.Unmarshal(raw, &response)
	} else {
		for _, content := range result.Content {
			if text, ok := content.(*mcp.TextContent); ok && json.Unmarshal([]byte(text.Text), &response) == nil {
				break
			}
		}
	}
	if response["error"] != nil {
		return ""
	}
	data, _ := response["data"].(map[string]any)
	// Managed MCP wraps the platform response in its own data envelope.
	if nested, ok := data["data"].(map[string]any); ok {
		data = nested
	}
	if lookup == "users_get" {
		if user, ok := data["user"].(map[string]any); ok {
			data = user
		}
	}
	return strings.TrimSpace(argumentText(data, "name"))
}
