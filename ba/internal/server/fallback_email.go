package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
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
			{Name: "send_email", Description: "本人邮箱不可用时通过平台邮箱发送；先读连接器说明。重试保留 request_id 和参数；accepted 不表示送达。附件使用当前会话 path 或短文本 content，合计最多 20 MB。", InputSchema: object(map[string]any{"request_id": str, "to": map[string]any{"type": "array", "items": str, "minItems": 1, "maxItems": 10}, "subject": str, "body": str, "html": str, "attachments": map[string]any{"type": "array", "maxItems": 10, "items": object(map[string]any{"filename": str, "path": str, "content": str, "content_type": str}, "filename")}}, "request_id", "to", "subject", "body")},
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
					var in fallbackEmailInput
					e = json.Unmarshal(req.Params.Arguments, &in)
					if e != nil {
						break
					}
					data, e = service.Send(ctx, id.UserID, pluginconfig.EmailInput{RequestID: in.RequestID, To: in.To, Subject: in.Subject, Body: in.Body, HTML: in.HTML}, pluginconfig.EmailDigest(in), func() ([]pluginconfig.EmailAttachment, error) {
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
					})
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
				return readRemoteEmailAttachment(ctx, delegate, name)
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

func readRemoteEmailAttachment(ctx context.Context, delegate DaemonFileDelegate, name string) ([]byte, error) {
	tooLarge := errors.New("邮件附件合计不能超过 20 MB")
	if stream, ok := delegate.(DaemonFileStreamDelegate); ok {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		file, err := stream.OpenFile(ctx, name, false)
		if err != nil {
			return nil, err
		}
		if file.Size > pluginconfig.EmailAttachmentLimit {
			return nil, tooLarge
		}
		content, err := io.ReadAll(io.LimitReader(file.Content, pluginconfig.EmailAttachmentLimit+1))
		if len(content) > pluginconfig.EmailAttachmentLimit {
			return nil, tooLarge
		}
		return content, err
	}
	buffered, ok := delegate.(daemonBufferedFileDelegate)
	if !ok {
		return nil, ErrDaemonDelegateUnavailable
	}
	file, err := buffered.ReadFile(ctx, name)
	if err != nil {
		return nil, err
	}
	if len(file.Content) > pluginconfig.EmailAttachmentLimit {
		return nil, tooLarge
	}
	return file.Content, nil
}
