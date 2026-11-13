package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const approvalMeta = Namespace + "owner_approval"

// Policies are host-maintained. Package descriptions and MCP hints cannot grant
// external-message exemptions or classify an account read as public data.
func mailPolicy(name string) (outbound, private bool, known bool) {
	switch name {
	case "message_send":
		return true, false, true
	case "message_reply", "message_forward":
		return true, true, true
	case "folders_list", "messages_search", "message_get", "attachment_download":
		return false, true, true
	case "message_mark_read", "message_move", "attachment_upload":
		return false, true, true
	case "operations_get":
		return false, true, true
	case "connections_get_capabilities":
		return false, false, true
	}
	return true, true, false
}
func mailConnector(name string) bool {
	return name == "connector.builtin.netease-mail" || name == "connector.builtin.qq-mail" || name == "connector.builtin.gmail"
}
func argumentStrings(value any) []string {
	raw, _ := json.Marshal(value)
	var out []string
	_ = json.Unmarshal(raw, &out)
	return out
}
func argumentText(args map[string]any, name string) string { v, _ := args[name].(string); return v }
func connectionStamp(a Admission) string {
	return actiongate.Digest(struct {
		Package, Credential, Connection string
		Revision                        int64
		Binding                         *PublicBinding
	}{a.Digest, a.CredentialRevision, a.ConnectionDigest, a.ConnectionRevision, a.PublicBinding})
}
func (d *Dispatcher) checkAction(ctx context.Context, id Identity, a Admission, name string, args map[string]any, purpose Purpose, frozen map[string]any, nativePreview *actiongate.Preview) (*mcp.CallToolResult, error) {
	if d.Actions == nil || a.Connector == nil || purpose == ConnectionPurpose || purpose == CatalogPurpose {
		return nil, nil
	}
	invocation := InvocationFromContext(ctx)
	call := actiongate.Call{Owner: id.UserID, Session: id.SessionID, Request: invocation.RequestID, Execution: invocation.ExecutionID, ToolCall: invocation.ToolCallID, InnerCall: invocation.InnerCallID, Adapter: "connector", Source: a.ID, Tool: name, Arguments: args, ConnectionStamp: connectionStamp(a), Preview: actiongate.Preview{Title: a.DisplayName, Account: a.ConnectionAccount, Details: args}}
	if call.Preview.Title == "" {
		call.Preview.Title = "连接器操作"
	}
	if a.PublicBinding != nil {
		call.Preview.Account = a.PublicBinding.AccountLabel
	}
	outbound, private, known := true, true, false
	var previewError error
	var originalPlace func(actiongate.Source) bool
	if mailConnector(a.Plugin) {
		outbound, private, known = mailPolicy(name)
		switch name {
		case "message_send":
			call.Preview = actiongate.Preview{Title: "发送邮件", Account: call.Preview.Account, To: argumentStrings(args["to"]), CC: argumentStrings(args["cc"]), BCC: argumentStrings(args["bcc"]), Subject: argumentText(args, "subject"), Body: argumentText(args, "body")}
			if len(call.Preview.To) == 0 {
				previewError = errors.New("请用message_send明确邮件收件人，再申请确认")
			}
			if len(argumentStrings(args["attachments"])) > 0 {
				previewError = errors.New("邮件附件尚未形成可核对的冻结预览，请先准备明确附件后重试")
			}
		case "message_reply", "message_forward":
			// SW computes Reply-To/From (and forwarded original.eml) during sending.
			// A message ID alone cannot prove the actual SMTP envelope or full content.
			previewError = errors.New("此邮件操作需要用户确认，但暂时无法精确预览实际收件人或原邮件内容。请改用message_send，明确全部收件人和发送内容；尚未执行")
		default:
			call.Preview.Title = "邮箱操作"
			call.Preview.Details = args
		}
	}
	if a.Plugin == "connector.builtin.fallback-email" {
		switch name {
		case "get_email_identity", "get_email_delivery":
			outbound, private, known = false, false, true
		}
	}
	if a.Plugin == "connector.builtin.github" && githubAccountRead(name) {
		outbound, private, known = false, true, true
		call.Preview.Title = "查看GitHub资料"
		if call.Preview.Account == "" {
			call.Preview.Account = "当前已连接的GitHub账号"
		}
	}
	if a.Plugin == "connector.builtin.feishu" {
		outbound, private, known, originalPlace, previewError = feishuAction(a, name, args, &call.Preview)
	}
	if nativePreview != nil {
		outbound, private, known = true, false, true
		call.Preview, call.Frozen = *nativePreview, frozen
	}
	if outbound && nativePreview == nil && (a.PublicBinding == nil || a.PublicBinding.ConnectionID == "" || call.Preview.Account == "") {
		previewError = errors.New("暂时无法核对实际发信账号，请刷新连接器后重新申请；尚未执行")
	}
	if !known {
		previewError = errors.New("此操作暂不能生成可核对的确认预览，请选择明确对象和内容的操作；尚未执行")
	}
	files, _ := ctx.Value(fileRequestKey{}).(FileRequest)
	if len(files.Read) > 0 || files.Write != "" {
		previewError = errors.New("此操作的文件尚未形成冻结快照，暂不能提交确认；尚未执行")
	}
	if permit := approvedAction(ctx); permit != nil {
		actual, err := d.Actions.Get(ctx, id.UserID, permit.ID)
		if err != nil {
			return nil, err
		}
		// Display names are frozen with the proposal, not resolved again at send time.
		call.Preview.ToLabels = actual.Call.Preview.ToLabels
		if actual.State != "executing" || actual.DispatchID != permit.DispatchID || actual.Digest != actiongate.ActionDigest(call) || actual.RemoteStarted {
			return nil, errors.New("已确认的内容、连接或执行状态发生变化；尚未执行，请重新申请")
		}
		if private {
			if err := d.Actions.MarkPrivate(ctx, id.UserID, id.SessionID, InvocationFromContext(ctx).RequestID, InvocationFromContext(ctx).ExecutionID); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	// Only an authoritative original-target resolver can grant this exemption.
	// Mail's present Reply-To contract cannot establish it from a thread/id alone.
	var prepare []actiongate.PreviewPreparer
	if a.Plugin == "connector.builtin.feishu" && outbound && previewError == nil {
		prepare = append(prepare, func(ctx context.Context, previous *actiongate.Preview) (actiongate.Preview, error) {
			preview := call.Preview
			if previous != nil {
				preview.ToLabels = previous.ToLabels
			} else {
				preview.ToLabels = []string{d.feishuRecipientName(ctx, id, a, name, args)}
			}
			return preview, nil
		})
	}
	pending, err := d.Actions.Check(ctx, call, a.RuleValues[name], outbound, private, originalPlace, previewError, prepare...)
	if err != nil || pending == nil {
		return nil, err
	}
	text := "已提交用户确认，尚未执行。请等待所有者在个人助手中处理确认卡；不要把它当成业务执行成功，也不要改写参数后重复发送。"
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: text}}, Meta: mcp.Meta{approvalMeta: pending.Public()}}, nil
}

func (d *Dispatcher) markResourcePrivate(ctx context.Context, id Identity, a Admission) error {
	if d.Actions == nil || a.Connector == nil {
		return nil
	}
	return d.Actions.MarkPrivate(ctx, id.UserID, id.SessionID, InvocationFromContext(ctx).RequestID, InvocationFromContext(ctx).ExecutionID)
}

// This private context value is set only by the durable server executor. It is
// never decoded from HTTP/tool arguments, headers or MCP metadata.
type approvedActionKey struct{}

func WithApprovedAction(ctx context.Context, approval actiongate.Approval) context.Context {
	return context.WithValue(ctx, approvedActionKey{}, approval)
}
func approvedAction(ctx context.Context) *actiongate.Approval {
	value, ok := ctx.Value(approvedActionKey{}).(actiongate.Approval)
	if !ok {
		return nil
	}
	return &value
}

// These shipped GitHub operations are host-reviewed reads. Never infer this
// exemption from a tool name pattern, user manifest or MCP readOnlyHint.
func githubAccountRead(name string) bool {
	switch name {
	case "get_me", "get_file_contents", "get_commit", "list_branches", "list_commits", "list_tags", "list_issues", "issue_read", "pull_request_read", "search_repositories", "search_issues", "search_pull_requests", "search_code", "search_users":
		return true
	}
	return false
}
