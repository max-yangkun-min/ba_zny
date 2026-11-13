package serverapi

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

func (c *Client) connectorAtom(ctx context.Context, lookup Lookup, disabled ...string) Atom {
	atom := Atom{Name: "connector-catalog", Order: 532, Status: "absent", UpdateFormat: "snapshot", InjectionPolicy: "refresh", UnavailableRetention: "baseline"}
	if isLazyRuntimeDisabled(disabled) {
		return atom
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var entries []sessionmcp.Entry
	if err := c.plugin(ctx, lookup, "connector-catalog", "", "", nil, &entries); err != nil {
		atom.Status, atom.ErrorCode = "unavailable", "connector-catalog-read-failed"
		return atom
	}
	if len(entries) == 0 {
		return atom
	}
	slices.SortFunc(entries, func(a, b sessionmcp.Entry) int { return strings.Compare(a.ID, b.ID) })
	text := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	attribute := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\"", "&quot;", "'", "&#x27;")
	lines := []string{"<available_connectors>", "以下是当前用户已连接的服务；按任务需要搜索并调用其工具。"}
	for _, entry := range entries {
		name := entry.DisplayName
		if name == "" {
			name = entry.ID
		}
		identity := ""
		if binding := entry.PublicBinding; binding != nil {
			// Only public identity fields enter Context; credentials stay in the gateway.
			attrs := []string{}
			for _, field := range [][2]string{{"connection_id", binding.ConnectionID}, {"app_id", binding.AppID}, {"account_label", binding.AccountLabel}} {
				if field[1] != "" {
					attrs = append(attrs, fmt.Sprintf(`%s="%s"`, field[0], attribute.Replace(field[1])))
				}
			}
			identity = "<binding " + strings.Join(attrs, " ") + "/>"
			if binding.AppID == "" {
				identity += "应用身份尚未刷新；不可推测归属，可从当前查询结果的 reference_scope 确认。"
			}
		}
		if len(entry.Rules) > 0 {
			identity += "<usage_rules>当前完整使用规则，替换此前同一连接器设置。"
			for _, rule := range entry.Rules {
				label := map[string]string{"allow": "放行", "ask": "问我（调用后由平台自动生成确认卡）", "off": "关闭"}[rule.Value]
				identity += fmt.Sprintf(`<rule id="%s" value="%s">%s：%s</rule>`, attribute.Replace(rule.ID), attribute.Replace(rule.Value), text.Replace(rule.Label), label)
			}
			identity += "是否需要确认由平台决定；按当前规则调用工具，不要自己用文字请求批准。</usage_rules>"
		}
		if entry.GuideDescription != "" {
			identity += "说明书：" + text.Replace(entry.GuideDescription) + "。使用前先通过 lazy_tool_run 读取 " + text.Replace(lazytools.ID(entry.ID, sessionmcp.ConnectorGuideTool)) + "（参数 {}）。"
		}
		lines = append(lines, fmt.Sprintf(`  <connector source="%s" name="%s">%s%s</connector>`, attribute.Replace(entry.ID), attribute.Replace(name), text.Replace(entry.Description), identity))
	}
	lines = append(lines, "</available_connectors>")
	atom.Status = "present"
	atom.Value = &ContextValue{Content: strings.Join(lines, "\n"), Source: map[string]any{
		"kind": "connector-catalog", "form": "catalog", "key": "connected-connectors", "version": 1, "data": map[string]any{},
	}, Display: map[string]any{"title": "已连接的服务"}}
	return atom
}
