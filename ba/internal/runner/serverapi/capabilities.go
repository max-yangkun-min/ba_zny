package serverapi

import (
	"context"
	"strings"
	"sync"
	"time"
)

type CapabilitySnapshot struct {
	Status       string   `json:"status"`
	Capabilities []string `json:"capabilities"`
	ExpiresAt    string   `json:"expires_at"`
}

type capabilitySnapshotKey struct{}
type capabilitySnapshot struct {
	once  sync.Once
	value CapabilitySnapshot
}

func withCapabilitySnapshot(ctx context.Context, preloaded *CapabilitySnapshot) context.Context {
	shared := &capabilitySnapshot{}
	if preloaded != nil {
		expiry, _ := time.Parse(time.RFC3339Nano, preloaded.ExpiresAt)
		if preloaded.ExpiresAt == "" || time.Now().Before(expiry) {
			shared.once.Do(func() { shared.value = *preloaded })
		}
	}
	return context.WithValue(ctx, capabilitySnapshotKey{}, shared)
}

func (c *Client) capabilities(ctx context.Context, lookup Lookup) CapabilitySnapshot {
	if shared, ok := ctx.Value(capabilitySnapshotKey{}).(*capabilitySnapshot); ok {
		shared.once.Do(func() { shared.value = c.fetchCapabilities(ctx, lookup) })
		return shared.value
	}
	return c.fetchCapabilities(ctx, lookup)
}
func (c *Client) fetchCapabilities(ctx context.Context, lookup Lookup) CapabilitySnapshot {
	var snapshot CapabilitySnapshot
	if c.call(ctx, "capabilities", lookup, &snapshot) != nil {
		snapshot.Status = "unknown"
	}
	return snapshot
}
func (c *Client) capabilityAtom(ctx context.Context, lookup Lookup, disabled ...string) Atom {
	if isToolDisabled(disabled, "bash:Bash", "Bash") && isLazyRuntimeDisabled(disabled) {
		return Atom{Name: "platform_capabilities", Order: 55, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}
	}
	snapshot := c.capabilities(ctx, lookup)
	content := "平台浏览器、图片与视频生成资格暂时无法确认。不要假定已开通；普通命令和文件仍可使用。"
	if snapshot.Status == "known" {
		values := strings.Join(snapshot.Capabilities, "、")
		if values == "" {
			values = "无"
		}
		content = "当前账号平台能力：" + values + "。仅 browser.use 允许使用平台浏览器；缺少能力时向用户说明未开通，普通命令与文件照常使用。图片和视频请通过 lazy_tool_search 搜索 platform:media；视频由你自主查询原任务，禁止因查询失败重新提交。生成成果保存后须通过当前宿主的消息/附件发布工具交付用户。"
	}
	return Atom{Name: "platform_capabilities", Order: 55, Status: "present", UpdateFormat: "diff", InjectionPolicy: "refresh", Value: &ContextValue{Content: content, Source: map[string]any{"kind": "runtime-context", "key": "platform_capabilities", "form": "diff"}, Display: map[string]any{"title": "平台能力"}}}
}
