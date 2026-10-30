package sessionmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func connectionSecrets(value any) []string {
	switch v := value.(type) {
	case string:
		out := []string{v}
		// Cookie header tokens should also be redacted if returned individually.
		for _, cookie := range strings.Split(v, ";") {
			if _, token, ok := strings.Cut(cookie, "="); ok && token != "" {
				out = append(out, token)
			}
		}
		return out
	case map[string]any:
		var out []string
		for key, child := range v {
			out = append(out, connectionSecrets(key)...)
			out = append(out, connectionSecrets(child)...)
		}
		return out
	case []any:
		var out []string
		for _, child := range v {
			out = append(out, connectionSecrets(child)...)
		}
		return out
	case nil:
		return nil
	default:
		out := []string{fmt.Sprint(v)}
		if raw, err := json.Marshal(v); err == nil {
			out = append(out, string(raw))
		}
		return out
	}
}

func (s *Store) RecordConnectionResult(ctx context.Context, id Identity, admitted Admission, purpose Purpose, result *mcp.CallToolResult) error {
	// An obtained remote result is a committed external outcome. Request
	// cancellation must not discard its private state; revocation still wins CAS.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if s.Connections == nil || result == nil {
		return domainError("连接器状态服务暂时不可用")
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return err
	}
	identity := pluginconfig.Identity{OrgID: org, UserID: id.UserID}
	if _, managed := s.managedConnector(admitted); managed {
		// The server owns managed credentials. A sandbox cannot replace them.
		delete(result.Meta, Namespace+"connection_state")
		return nil
	}
	state, exists := result.Meta[Namespace+"connection_state"]
	delete(result.Meta, Namespace+"connection_state")
	if IsLocalConnector(admitted.Plugin) {
		_, _, pkg, err := s.PackageFor(ctx, id.UserID, org, admitted.Plugin)
		if err != nil || !s.Local.ConnectionMatches(id.UserID, admitted.Plugin, admitted.ConnectionDigest, pkg) {
			return domainError("连接器服务地址或授权配置已变化，请重新连接；已提交的操作勿直接重复执行")
		}
	}
	if result.IsError {
		auth, _ := result.Meta[Namespace+"auth"].(map[string]any)
		if auth["status"] == "login_required" {
			return s.Connections.ExpireConnection(ctx, identity, admitted.Plugin, admitted.ConnectionRevision)
		}
		return nil
	}
	if !exists && purpose != ConnectionPurpose {
		return nil
	}
	var next map[string]any
	if exists {
		var ok bool
		next, ok = state.(map[string]any)
		if !ok {
			return domainError("连接器返回的登录状态格式无效")
		}
	}
	account := ""
	if purpose == ConnectionPurpose {
		raw, _ := json.Marshal(result.StructuredContent)
		var output struct {
			Status  string `json:"status"`
			Account struct {
				Label string `json:"label"`
			} `json:"account"`
		}
		if json.Unmarshal(raw, &output) != nil || output.Status != "connected" || len(output.Account.Label) > 512 {
			return domainError("连接器未能验证认证成功")
		}
		secrets := append(append([]string(nil), admitted.Sensitive...), connectionSecrets(next)...)
		account = redactText(output.Account.Label, secrets)
	}
	revision, err := strconv.ParseInt(admitted.CredentialRevision, 10, 64)
	if err != nil {
		return domainError("连接器配置版本无效")
	}
	current := &pluginconfig.Connection{Revision: admitted.ConnectionRevision, Digest: admitted.ConnectionDigest, ConfigRevision: revision, State: admitted.ConnectionState, Status: "connected"}
	if purpose != ConnectionPurpose {
		stored, readErr := s.Connections.ReadConnection(ctx, identity, admitted.Plugin)
		if readErr != nil {
			return domainError("连接器状态暂时不可用")
		}
		current.AccountLabel, current.VerifiedAt = stored.AccountLabel, stored.VerifiedAt
	}
	if err := s.Connections.SaveConnection(ctx, identity, admitted.Plugin, current, next, account, purpose == ConnectionPurpose); err != nil {
		return domainError("连接状态已更新，请重新核对；已提交的操作勿直接重复执行")
	}
	return nil
}
