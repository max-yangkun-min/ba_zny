package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"io"
	"mime"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type emailAttachmentInput struct {
	Filename    string  `json:"filename"`
	Path        string  `json:"path,omitempty"`
	Content     *string `json:"content,omitempty"`
	ContentType string  `json:"content_type,omitempty"`
}
type fallbackEmailInput struct {
	RequestID   string                 `json:"request_id"`
	To          []string               `json:"to"`
	Subject     string                 `json:"subject"`
	Body        string                 `json:"body"`
	HTML        *string                `json:"html,omitempty"`
	Attachments []emailAttachmentInput `json:"attachments,omitempty"`
}

func fallbackEmailConnector(service *pluginconfig.EmailService, read func(context.Context, sessionmcp.Identity, string) ([]byte, error), next sessionmcp.Connector) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, a sessionmcp.Admission) (*mcp.ClientSession, error) {
		if spec, ok := sessionmcp.LookupBuiltinConnector(a.Plugin); !ok || spec.Name != pluginconfig.FallbackEmailName || a.Server != spec.Server || a.Transport != "builtin" {
			return next(ctx, id, a)
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "fallback_email", Version: "1"}, nil)
		object := func(properties map[string]any, required ...string) map[string]any {
			if required == nil {
				required = []string{}
			}
			return map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
		}
		str := map[string]any{"type": "string"}
		definitions := []*mcp.Tool{
			{Name: "get_email_identity", Description: "查看平台生成的当前用户发件地址；暂不接收回复", InputSchema: object(map[string]any{})},
			{Name: "get_email_delivery", Description: "按原 request_id 查询回执，unknown/uncertain 时不能换 ID 重发", InputSchema: object(map[string]any{"request_id": str}, "request_id")},
			{Name: "send_email", Description: "本人邮箱不可用时通过平台邮箱发送；先读连接器说明；平台按真实来源生成必要的确认卡，批准前不发送。重试保留 request_id 和参数；accepted 不表示送达。附件使用当前会话 path 或短文本 content，合计最多 20 MB。", InputSchema: object(map[string]any{"request_id": str, "to": map[string]any{"type": "array", "items": str, "minItems": 1, "maxItems": 10}, "subject": str, "body": str, "html": str, "attachments": map[string]any{"type": "array", "maxItems": 10, "items": object(map[string]any{"filename": str, "path": str, "content": str, "content_type": str}, "filename")}}, "request_id", "to", "subject", "body")},
		}
		for _, name := range []string{"connection_connect", "connection_verify", "connection_disconnect"} {
			definitions = append(definitions, &mcp.Tool{Name: name, InputSchema: object(map[string]any{})})
		}
		for _, tool := range definitions {
			server.AddTool(tool, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
				if !service.Available(ctx) {
					return emailToolResult(nil, errors.New("平台邮箱未启用，请使用可用的本人邮箱"))
				}
				var data any
				var e error
				switch req.Params.Name {
				case "connection_connect", "connection_verify":
					data = map[string]any{"status": "connected", "account": map[string]any{"label": "平台助手邮箱"}}
					return &mcp.CallToolResult{StructuredContent: data, Content: []mcp.Content{&mcp.TextContent{Text: "平台邮箱已连接"}}}, nil
				case "connection_disconnect":
					data = map[string]any{"connected": false}
				case "get_email_identity":
					data, e = service.Identity(ctx, id.UserID)
				case "get_email_delivery":
					var input struct {
						RequestID string `json:"request_id"`
					}
					e = json.Unmarshal(req.Params.Arguments, &input)
					if e == nil {
						data, e = service.Delivery(ctx, id.UserID, input.RequestID)
					}
				case "send_email":
					// MCP metadata cannot carry host approval authority.
					e = errors.New("邮件发送必须经过主机确认入口")
				default:
					e = fmt.Errorf("未知邮件操作")
				}
				return emailToolResult(data, e)
			})
		}
		left, right := mcp.NewInMemoryTransports()
		session, e := server.Connect(context.WithoutCancel(ctx), left, nil)
		if e != nil {
			return nil, e
		}
		client, e := sessionmcp.InvocationClient(id, a).Connect(ctx, right, nil)
		if e != nil {
			_ = session.Close()
		}
		return client, e
	}
}

// fallbackEmailAction runs inside sessionmcp's account dispatch lock. Only the
// durable approval executor can supply original; model arguments cannot do so.
func fallbackEmailAction(service *pluginconfig.EmailService, read func(context.Context, sessionmcp.Identity, string) ([]byte, error)) sessionmcp.NativeAction {
	decode := func(args map[string]any) (fallbackEmailInput, error) {
		raw, e := json.Marshal(args)
		var in fallbackEmailInput
		if e == nil {
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.DisallowUnknownFields()
			e = decoder.Decode(&in)
		}
		return in, e
	}
	return sessionmcp.NativeAction{
		Prepare: func(ctx context.Context, id sessionmcp.Identity, args, original map[string]any) (map[string]any, actiongate.Preview, error) {
			in, e := decode(args)
			if e != nil {
				return nil, actiongate.Preview{}, e
			}
			if !service.Available(ctx) {
				return nil, actiongate.Preview{}, errors.New("平台邮箱未启用，请使用可用的本人邮箱")
			}
			message := original
			if message == nil {
				var digest string
				message, digest, e = service.FrozenMessage(ctx, id.UserID, in.RequestID)
				if e != nil {
					return nil, actiongate.Preview{}, e
				}
				if message != nil && digest != pluginconfig.EmailDigest(struct {
					Input   fallbackEmailInput
					Message map[string]any
				}{in, message}) {
					return nil, actiongate.Preview{}, errors.New("request_id 已用于另一封邮件；修改内容必须使用新 ID")
				}
			}
			if message == nil {
				files, e := fallbackEmailAttachments(ctx, id, in, read)
				if e != nil {
					return nil, actiongate.Preview{}, e
				}
				message, e = service.Prepare(ctx, id.UserID, pluginconfig.EmailInput{RequestID: in.RequestID, To: in.To, Subject: in.Subject, Body: in.Body, HTML: in.HTML}, files)
				if e != nil {
					return nil, actiongate.Preview{}, e
				}
			}
			// Normalize struct-backed attachment values to JSON objects before
			// hashing; persisted JSON must rebuild the identical action digest.
			raw, e := json.Marshal(message)
			if e != nil {
				return nil, actiongate.Preview{}, e
			}
			if e = json.Unmarshal(raw, &message); e != nil {
				return nil, actiongate.Preview{}, e
			}
			text := func(key string) string { v, _ := message[key].(string); return v }
			preview := actiongate.Preview{Title: "发送邮件", Account: text("from"), To: anyStrings(message["to"]), Subject: text("subject"), Body: text("text"), Details: map[string]any{"html": message["html"], "attachments": attachmentSummary(message["attachments"])}}
			return message, preview, nil
		},
		Execute: func(ctx context.Context, id sessionmcp.Identity, args, frozen map[string]any) (*mcp.CallToolResult, error) {
			in, e := decode(args)
			if e != nil {
				return nil, e
			}
			data, e := service.SendFrozen(ctx, id.UserID, pluginconfig.EmailInput{RequestID: in.RequestID, To: in.To, Subject: in.Subject, Body: in.Body, HTML: in.HTML}, pluginconfig.EmailDigest(struct {
				Input   fallbackEmailInput
				Message map[string]any
			}{in, frozen}), frozen)
			// A provider/network error after StartRemote is uncertain, not a
			// definitive tool rejection. Let the durable executor retain that.
			if e != nil {
				return nil, e
			}
			return emailToolResult(data, nil)
		},
	}
}
func fallbackEmailAttachments(ctx context.Context, id sessionmcp.Identity, in fallbackEmailInput, read func(context.Context, sessionmcp.Identity, string) ([]byte, error)) ([]pluginconfig.EmailAttachment, error) {
	files := []pluginconfig.EmailAttachment{}
	total := 0
	for _, file := range in.Attachments {
		if file.Filename == "" || strings.ContainsAny(file.Filename, "\r\n\x00") || (file.Path == "") == (file.Content == nil) {
			return nil, errors.New("附件需要文件名，path 和 content 二选一")
		}
		var bytes []byte
		var e error
		if file.Path != "" {
			bytes, e = read(ctx, id, file.Path)
		} else {
			bytes = []byte(*file.Content)
		}
		if e != nil {
			return nil, e
		}
		total += len(bytes)
		if total > pluginconfig.EmailAttachmentLimit {
			return nil, errors.New("邮件附件合计不能超过 20 MB")
		}
		contentType := file.ContentType
		if contentType == "" {
			contentType = mime.TypeByExtension(filepath.Ext(file.Filename))
			if contentType == "" {
				contentType = "application/octet-stream"
			}
		}
		files = append(files, pluginconfig.EmailAttachment{Filename: filepath.Base(file.Filename), Content: base64.StdEncoding.EncodeToString(bytes), ContentType: contentType})
	}
	return files, nil
}

func emailToolResult(data any, e error) (*mcp.CallToolResult, error) {
	if e != nil {
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: e.Error()}}}, nil
	}
	raw, _ := json.Marshal(data)
	return &mcp.CallToolResult{StructuredContent: data, Content: []mcp.Content{&mcp.TextContent{Text: string(raw)}}}, nil
}

func fallbackEmailAttachmentReader(files *WorkspaceFileHandlers) func(context.Context, sessionmcp.Identity, string) ([]byte, error) {
	return func(ctx context.Context, id sessionmcp.Identity, name string) ([]byte, error) {
		if files.DaemonSession != nil {
			delegate, remote, e := files.DaemonSession(ctx, id.SessionID, id.UserID)
			if e != nil {
				return nil, e
			}
			if remote {
				if delegate == nil {
					return nil, ErrDaemonDelegateUnavailable
				}
				f, e := delegate.ReadFile(ctx, name)
				if e != nil {
					return nil, e
				}
				if len(f.Content) > pluginconfig.EmailAttachmentLimit {
					return nil, errors.New("邮件附件合计不能超过 20 MB")
				}
				return f.Content, nil
			}
		}
		f, info, _, e := files.Resolver.OpenRegularForUser(ctx, id.UserID, id.SessionID, name)
		if e != nil {
			return nil, e
		}
		defer f.Close()
		if info.Size() > pluginconfig.EmailAttachmentLimit {
			return nil, errors.New("邮件附件合计不能超过 20 MB")
		}
		return io.ReadAll(io.LimitReader(f, pluginconfig.EmailAttachmentLimit+1))
	}
}

func anyStrings(value any) []string {
	raw, _ := json.Marshal(value)
	var values []string
	_ = json.Unmarshal(raw, &values)
	return values
}
func attachmentSummary(value any) any {
	raw, _ := json.Marshal(value)
	var files []map[string]any
	_ = json.Unmarshal(raw, &files)
	out := []map[string]any{}
	for _, file := range files {
		out = append(out, map[string]any{"name": file["filename"], "type": file["content_type"], "content_digest": actiongate.Digest(file["content"])})
	}
	return out
}
