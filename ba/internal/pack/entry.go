package pack

import (
	"errors"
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

var errActionPlacement = errors.New("快捷按钮只能放在左侧导航或输入框的「快捷操作」中")

// retiredActionRegion is where quick actions could be placed before the "+" menu
// redesign. They now live in the menu's quick-action group (composer.more), so stored
// unit settings are read with that meaning instead of blocking every later save (I5).
const retiredActionRegion = "composer"

func normalizeRetiredActionRegions(m *Manifest) {
	actions := map[string]bool{}
	for i := range m.Components {
		c := &m.Components[i]
		if c.Kind != "action" || !slices.Contains(c.Regions, retiredActionRegion) {
			if c.Kind == "action" {
				actions[c.ID] = true
			}
			continue
		}
		actions[c.ID] = true
		regions := make([]string, 0, len(c.Regions))
		for _, region := range c.Regions {
			if region == retiredActionRegion {
				region = "composer.more"
			}
			if !slices.Contains(regions, region) {
				regions = append(regions, region)
			}
		}
		c.Regions = regions
	}
	for i := range m.Layout {
		op := &m.Layout[i]
		id := op.Target
		if id == "" {
			id = op.Component
		}
		if (op.Op == "add" || op.Op == "move") && op.Region == retiredActionRegion && actions[id] {
			op.Region = "composer.more"
		}
	}
}

func validActionRegion(region string) bool {
	return region == "nav" || region == "composer.more"
}

func isLegacyLinkID(id string) bool {
	return strings.HasPrefix(id, legacyLinkPrefix)
}

type Action struct {
	Type   string `json:"type"`
	Prompt string `json:"prompt,omitempty"`
	Send   bool   `json:"send,omitempty"`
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

func validatePackEntry(c Component, components []Component, need func(string) bool, miniapp bool) error {
	if c.Icon != "" && navIcons[c.Icon] == "" {
		return fmt.Errorf("未知的组件图标: %s", c.Icon)
	}
	switch c.Kind {
	case "iframe":
		if !(slices.Equal(c.Regions, []string{"nav"}) || miniapp && slices.Equal(c.Regions, []string{"right"})) || !need(c.Entry) {
			return fmt.Errorf("请为入口区域提供页面文件")
		}
	case "link":
		if !slices.Equal(c.Regions, []string{"nav"}) || !validLinkURL(c.URL) {
			return fmt.Errorf("外链须放在导航中，并使用有效的 HTTP 或 HTTPS 地址")
		}
		if c.OpenMode != "" && c.OpenMode != "window" {
			return fmt.Errorf("外链只能在新标签页打开")
		}
	case "action":
		if len(c.Regions) == 0 {
			return errActionPlacement
		}
		for i, region := range c.Regions {
			if !validActionRegion(region) || slices.Contains(c.Regions[:i], region) {
				return errActionPlacement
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
		return fmt.Errorf("快捷按钮仅支持新建对话或打开页面，不能按标签打开对话")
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
