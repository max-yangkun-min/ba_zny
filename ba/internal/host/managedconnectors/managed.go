package managedconnectors

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/url"
	"strings"
)

// 托管连接共享绑定、PAT 和附件传输；飞书能力规划由独立策略提供。
func (b *Broker) name() string {
	if b.ConnectorName != "" {
		return b.ConnectorName
	}
	return Name
}
func (b *Broker) Policy() Definition {
	d, _ := Lookup(b.name())
	return d
}
func (b *Broker) UploadLimit() int64   { return b.Policy().UploadLimit }
func (b *Broker) DownloadLimit() int64 { return b.Policy().DownloadLimit }
func (b *Broker) RequireApp() bool     { return b.Policy().RequireApp }

func (b *Broker) authorizeManaged(ctx context.Context, id pluginconfig.Identity, digest, presented string, a Action) (View, error) {
	c, s, err := b.Read(ctx, id)
	if err != nil {
		return nil, err
	}
	token, err := Credential(s.PAT, presented)
	if err != nil {
		return nil, err
	}
	if a.ExpectedConnectionID != "" && a.ExpectedConnectionID != s.ConnectionID {
		return nil, pluginconfig.ErrConflict
	}
	if a.Action == "remove" {
		return b.Remove(ctx, id, c, s, token, a.ExpectedConnectionID)
	}
	if a.Action != "authorize" && a.Action != "credentials" && a.Action != "check" && a.Action != "finish" && a.Action != "bind" && a.Action != "pause" && a.Action != "resume" {
		return nil, errors.New("邮箱授权步骤无效")
	}
	if a.Action == "credentials" && (len(a.Email) > 254 || strings.TrimSpace(a.Email) == "" || len(a.AuthorizationCode) > 256 || strings.TrimSpace(a.AuthorizationCode) == "" || strings.ContainsAny(a.AuthorizationCode, "\r\n\x00")) {
		return nil, errors.New("请填写完整邮箱地址和客户端授权码")
	}
	if c.Digest == "" || (s.ConnectionID == "" && c.Digest != digest) {
		c, err = b.Store.BeginConnection(ctx, id, b.name(), digest, 0)
		if err != nil {
			return nil, err
		}
	}
	// 重填凭据先建立待验证连接；验证失败时保留当前有效绑定。
	if s.ConnectionID == "" || a.Action == "credentials" {
		if a.Action != "authorize" && a.Action != "credentials" {
			return nil, errors.New("请先连接邮箱")
		}
		_, created, e := b.SuperWork.Request(ctx, "POST", "/v1/connections", token, map[string]any{"provider": b.Policy().Provider})
		if e != nil {
			return nil, e
		}
		s.ConnectionID, _ = created["connection_id"].(string)
		if s.ConnectionID == "" {
			return nil, errors.New("SW 未返回连接标识")
		}
		s.ActivationPending = true
	}
	method, route, body := "GET", "/v1/connections/"+url.PathEscape(s.ConnectionID), any(nil)
	if a.Action == "check" || a.Action == "finish" {
		method, route, body = "POST", route+"/checks", map[string]any{}
	}
	switch a.Action {
	case "credentials":
		method, route, body = "PUT", route+"/credentials", map[string]any{"email": a.Email, "authorization_code": a.AuthorizationCode}
	case "bind":
		method, route, body = "POST", "/v1/subscriptions", map[string]any{"connection_id": s.ConnectionID, "push_url": a.PushURL}
	case "pause", "resume":
		method, route, body = "PATCH", "/v1/subscriptions/"+url.PathEscape(s.ConnectionID), map[string]any{"enabled": a.Action == "resume"}
	}
	_, view, err := b.SuperWork.Request(ctx, method, route, token, body)
	if err != nil {
		return nil, err
	}
	s.PAT = token
	s.UpdatePublicBinding(view)
	if a.Action == "finish" || a.Action == "credentials" {
		if view["connected"] != true || view["error"] != nil {
			return s.LocalView(view), errors.New("邮箱尚未连接，请核对邮箱地址和授权码")
		}
		s.Enabled = true
		if a.Enable != nil {
			s.Enabled = *a.Enable
		}
		s.ActivationPending = false
	}
	if err = b.Save(ctx, id, c, s, s.AccountLabel); err != nil {
		return nil, err
	}
	return s.LocalView(view), nil
}
