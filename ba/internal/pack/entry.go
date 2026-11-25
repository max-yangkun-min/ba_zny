package pack

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const MaxUnitNavEntries = 64
const legacyLinkPrefix = "admin-link."

func isLegacyLinkID(id string) bool {
	return strings.HasPrefix(id, legacyLinkPrefix)
}

type Action struct {
	Type   string `json:"type"`
	Prompt string `json:"prompt,omitempty"`
	Send   bool   `json:"send,omitempty"`
	Tag    string `json:"tag,omitempty"`
	Target string `json:"target,omitempty"`
}

var dottedIPv4 = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){3}$`)

func validLinkURL(raw string) bool {
	if utf8.RuneCountInString(raw) > 2048 || strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return false
	}
	link, err := url.Parse(strings.ReplaceAll(raw, "{HOST}", "host.invalid"))
	if err != nil || (link.Scheme != "https" && link.Scheme != "http") || link.Hostname() == "" {
		return false
	}
	if port := link.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return false
		}
	}
	host := link.Hostname()
	if strings.Contains(host, "%") {
		return false
	}
	if dottedIPv4.MatchString(host) {
		for _, part := range strings.Split(host, ".") {
			if _, err := strconv.ParseUint(part, 10, 8); err != nil {
				return false
			}
		}
	}
	return true
}

func validatePackEntry(c Component, components []Component, need func(string) bool) error {
	if c.Icon != "" && navIcons[c.Icon] == "" {
		return fmt.Errorf("未知的组件图标: %s", c.Icon)
	}
	switch c.Kind {
	case "iframe":
		if !slices.Equal(c.Regions, []string{"nav"}) || !need(c.Entry) {
			return fmt.Errorf("包页面须在导航中提供页面文件")
		}
	case "link":
		if !slices.Equal(c.Regions, []string{"nav"}) || !validLinkURL(c.URL) {
			return fmt.Errorf("外链须放在导航中，并使用有效的 HTTP 或 HTTPS 地址")
		}
		if c.OpenMode != "" && c.OpenMode != "window" {
			return fmt.Errorf("外链只能在新标签页打开")
		}
	case "action":
		if len(c.Regions) == 0 || len(c.Regions) > 3 {
			return fmt.Errorf("请指定动作按钮的位置")
		}
		for i, region := range c.Regions {
			if !slices.Contains([]string{"nav", "composer", "composer.more"}, region) || slices.Contains(c.Regions[:i], region) {
				return fmt.Errorf("动作按钮的位置无效: %s", region)
			}
		}
		return validateAction(c.Action, components)
	default:
		return fmt.Errorf("未知的包组件类型: %s", c.Kind)
	}
	return nil
}

func validateAction(action *Action, components []Component) error {
	if action == nil {
		return fmt.Errorf("请指定按钮动作")
	}
	switch action.Type {
	case "new_chat":
		if utf8.RuneCountInString(action.Prompt) > 2000 || action.Send && strings.TrimSpace(action.Prompt) == "" {
			return fmt.Errorf("提示内容最多 2000 字，立即发送时不能为空")
		}
	case "open_tag":
		if strings.TrimSpace(action.Tag) == "" || len(action.Tag) > 256 {
			return fmt.Errorf("对话标签无效")
		}
	case "open":
		if !slices.Contains([]string{"nav.connectors", "nav.skills", "nav.knowledge", "nav.apps", "nav.factory", "nav.group-chat"}, action.Target) &&
			!slices.ContainsFunc(components, func(c Component) bool { return c.ID == action.Target && c.Kind == "iframe" }) {
			return fmt.Errorf("请选择原有入口或本包页面")
		}
	default:
		return fmt.Errorf("未知的按钮动作: %s", action.Type)
	}
	return nil
}
