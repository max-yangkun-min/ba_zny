package sessionmcp

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
)

type ConnectorDefinition struct {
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
		if c.Authorization.Type == "device" {
			if c.Authorization.URL != "" {
				return errors.New("扫码授权不接受自定义地址")
			}
		} else if err != nil || c.Authorization.Type != "browser" || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil {
			return errors.New("连接器登录页面必须使用有效的 HTTP 或 HTTPS 地址")
		}
	}
	seen := map[EntityTool]bool{}
	refs := []EntityTool{c.Lifecycle.Connect, c.Lifecycle.Verify}
	if c.Lifecycle.Disconnect != nil {
		refs = append(refs, *c.Lifecycle.Disconnect)
	}
	refs = append(refs, c.Operations...)
	for _, ref := range refs {
		if ref.Server == "" || ref.Tool == "" || seen[ref] {
			return errors.New("连接器工具引用缺失或重复")
		}
		server, ok := servers[ref.Server]
		// Device authorization is restricted to the built-in Feishu package by
		// loadConnectorPackage. Its HTTP destination and PAT are supplied by the
		// host's deployment binding, rather than a sandbox stdio process.
		managedHTTP := c.Authorization != nil && c.Authorization.Type == "device" && server.Type == "streamable-http"
		if !ok || (server.Type != "stdio" && !managedHTTP) {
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
