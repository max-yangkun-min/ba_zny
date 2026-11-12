package sessionmcp

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
)

type ConnectorDefinition struct {
	Rules         []ConnectorRule       `json:"rules,omitempty"`
	Guide         string                `json:"guide,omitempty"`
	Authorization *BrowserAuthorization `json:"authorization,omitempty"`
	Lifecycle     struct {
		Connect    EntityTool  `json:"connect"`
		Verify     EntityTool  `json:"verify"`
		Disconnect *EntityTool `json:"disconnect,omitempty"`
	} `json:"lifecycle"`
	Operations []EntityTool `json:"operations"`
}

type BrowserAuthorization struct {
	Type string `json:"type"`
	URL  string `json:"url"`
}

func parseConnector(value any) (*ConnectorDefinition, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, errors.New("连接器声明无效")
	}
	var definition ConnectorDefinition
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&definition) != nil || definition.Operations == nil {
		return nil, errors.New("连接器需要声明认证入口与 operations（可为空数组）")
	}
	return &definition, nil
}

func (c *ConnectorDefinition) validate(servers map[string]ServerDefinition) error {
	if c.Authorization != nil {
		u, err := url.Parse(c.Authorization.URL)
		if c.Authorization.Type == "device" || c.Authorization.Type == "managed" {
			if c.Authorization.URL != "" {
				return errors.New("托管授权不接受自定义地址")
			}
		} else if err != nil || c.Authorization.Type != "browser" || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil {
			return errors.New("连接器登录页面必须使用有效的 HTTP 或 HTTPS 地址")
		}
	}
	if err := c.validateRules(); err != nil {
		return err
	}
	seen := map[EntityTool]bool{}
	refs := []EntityTool{c.Lifecycle.Connect, c.Lifecycle.Verify}
	if c.Lifecycle.Disconnect != nil {
		refs = append(refs, *c.Lifecycle.Disconnect)
	}
	refs = append(refs, c.Operations...)
	for _, ref := range refs {
		if c.Guide != "" && ref.Tool == ConnectorGuideTool {
			return errors.New("连接器工具名称与说明书读取入口冲突")
		}
		if ref.Server == "" || ref.Tool == "" || seen[ref] {
			return errors.New("连接器工具引用缺失或重复")
		}
		server, ok := servers[ref.Server]
		// 托管 HTTP 仅由内置注册表准入，地址和 PAT 由部署绑定提供。
		managedHTTP := c.Authorization != nil && (c.Authorization.Type == "device" || c.Authorization.Type == "managed") && server.Type == "streamable-http"
		if !ok || (server.Type != "stdio" && server.Type != "builtin" && !managedHTTP) {
			return errors.New("连接器工具必须引用包内有效的 stdio 服务")
		}
		seen[ref] = true
	}
	return nil
}

func (c *ConnectorDefinition) tools(server string, purpose Purpose) []string {
	refs := c.Operations
	if purpose == ConnectionPurpose {
		refs = []EntityTool{c.Lifecycle.Connect, c.Lifecycle.Verify}
		if c.Lifecycle.Disconnect != nil {
			refs = append(refs, *c.Lifecycle.Disconnect)
		}
	}
	out := []string{}
	for _, ref := range refs {
		if ref.Server == server {
			out = append(out, ref.Tool)
		}
	}
	return out
}
