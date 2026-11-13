package sessionmcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuideValidationAndSections(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	good := "---\nname: 服务\ndescription: 中文说明\n---\n\n## 首次连接引导\n先提问。\n\n## 其他\n不属于引导。\n"
	cases := []struct {
		name, content string
		ok            bool
	}{
		{"valid", good, true}, {"missing metadata", "正文", false},
		{"bad description", "---\nname: a\ndescription: []\n---\n", false},
		{"invalid utf8", good + string([]byte{255}), false},
		{"too long", good + strings.Repeat("中", 20000), false},
		{"line overhead", good + strings.Repeat("\n", 2600), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(dir, "CONNECTOR.md"), []byte(tc.content), 0600); err != nil {
				t.Fatal(err)
			}
			guide, err := loadConnectorGuide(root, "CONNECTOR.md")
			if (err == nil) != tc.ok {
				t.Fatal(guide, err)
			}
			if tc.ok {
				section, err := guide.section("first-connection")
				if err != nil || !strings.Contains(section, "先提问") || strings.Contains(section, "不属于引导") {
					t.Fatal(section, err)
				}
			}
		})
	}
	for _, path := range []string{"../outside", "/etc/passwd", "https://example.com/guide", "missing.md"} {
		if _, err := loadConnectorGuide(root, path); err == nil {
			t.Fatal("unsafe path", path)
		}
	}
}

func TestBuiltinGuidesAreBoundedAndSelfContained(t *testing.T) {
	for _, name := range []string{"feishu", "github", "qq-mail", "netease-mail"} {
		pkg, err := LoadConnectorPackage(filepath.Join("../../../../builtin/connectors", name), name)
		if err != nil || pkg.Guide == nil {
			t.Fatal(name, pkg, err)
		}
		if name == "feishu" {
			if _, err := pkg.Guide.section("first-connection"); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestFeishuFirstConnectionGuideQuestionsAndPriorityRule(t *testing.T) {
	pkg, err := LoadConnectorPackage("../../../../builtin/connectors/feishu", "feishu")
	if err != nil {
		t.Fatal(err)
	}
	section, err := pkg.Guide.section("first-connection")
	if err != nil {
		t.Fatal(err)
	}
	questions := 0
	for _, line := range strings.Split(section, "\n") {
		if len(line) > 2 && line[0] >= '1' && line[0] <= '9' && line[1:3] == ". " {
			questions++
			if !strings.Contains(line, "推荐：") {
				t.Fatalf("question lacks recommendation: %s", line)
			}
		}
	}
	if questions != 4 {
		t.Fatalf("expected four card questions, got %d", questions)
	}
	for _, required := range []string{
		"群里有人 @ 我时怎么处理？推荐：直接回复，尽量帮我处理。",
		"回复风格？推荐：简洁友好，偶尔加表情。",
		"正式，不加表情；轻松活泼，多用表情",
		"私聊机器人或在群里 @ 机器人时，要先回一个表情表示收到吗？",
		"仅作用于发给机器人的消息",
		"以机器人身份",
		"OnIt（收到）表情",
		"有没有需要优先处理的人或群？",
		"保持：xxx",
		"第一位",
		"主题：答案",
		"群里被 @ 时：直接回复，尽量帮我处理",
		"回复风格：轻松活泼，多用表情",
		"第③题是飞书网关的先回表情开关",
		"智能体自己不用再回表情",
		"答是开启、答否关闭",
		"不保存为普通规则",
		"不修改表情回应工具组",
		"优先处理：张总（财务部群）的消息尽量第一时间回复",
		"暂时没有",
		"delete_rule",
		"按主题",
		"source=connector.builtin.feishu",
		"第③题",
		"reaction 选择（yes/no/skip）",
		"确认后保存规则",
	} {
		if !strings.Contains(section, required) {
			t.Fatalf("missing guide contract: %s", required)
		}
	}
	for _, removed := range []string{"按已确认规则直接处理", "先用 send_user_message 提问", "谁是你的上级", "回复里加不加表情？", "收到消息先回一个表情表示收到吗？", "收到的所有消息", "收到消息：先回一个表情表示收到", "收到消息：不自动回表情", "选是设为放行", "恢复默认问我", "四个主题固定"} {
		if strings.Contains(section, removed) {
			t.Fatalf("guide retains replaced question: %s", removed)
		}
	}
}

type guideAuthority struct {
	available bool
	guide     *ConnectorGuide
}

func (a *guideAuthority) List(context.Context, Identity) ([]Entry, error) { return nil, nil }
func (a *guideAuthority) Admit(context.Context, Identity, string, Purpose) (Admission, error) {
	status := "未登录"
	if a.available {
		status = "可用"
	}
	return Admission{ID: "source", Status: status, Guide: a.guide}, nil
}
func (a *guideAuthority) Expire(context.Context, Identity, Admission) error { return nil }

func TestGuideResourceRechecksAvailabilityWithoutTransport(t *testing.T) {
	a := &guideAuthority{available: true, guide: &ConnectorGuide{Description: "读取", Content: "说明正文"}}
	d := NewDispatcher(a, nil)
	defer d.Close()
	result, err := d.ReadResource(context.Background(), Identity{UserID: "alice", SessionID: "one"}, "source", ConnectorGuideURI)
	if err != nil || result.Contents[0].Text != "说明正文" {
		t.Fatal(result, err)
	}
	a.available = false
	if _, err := d.ReadResource(context.Background(), Identity{UserID: "alice", SessionID: "one"}, "source", ConnectorGuideURI); err == nil {
		t.Fatal("disconnected guide remained available")
	}
}

func TestGuideRunKeepsUnicodeTextWithinReadLimit(t *testing.T) {
	a := &guideAuthority{available: true, guide: &ConnectorGuide{Content: strings.Repeat("中", 10000)}}
	d := NewDispatcher(a, nil)
	defer d.Close()
	result, err := d.Run(context.Background(), Identity{UserID: "alice", SessionID: "one"}, "source", ConnectorGuideTool, map[string]any{}, AgentPurpose, "")
	if err != nil || strings.Count(result.Output, "中") != 10000 {
		t.Fatal("Unicode guide truncated", len(result.Output), err)
	}
}

func TestGuideCacheReusesVerifiedSnapshotWithoutDiskRead(t *testing.T) {
	base := t.TempDir()
	home := filepath.Join(base, "home")
	source := filepath.Join(home, ".blade/connectors/erpnext")
	if err := os.CopyFS(source, os.DirFS("../../../../tests/fixtures/connectors/erpnext")); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(source, "plugin.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var manifest map[string]any
	if err = json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)["connector"].(map[string]any)["guide"] = "CONNECTOR.md"
	raw, _ = json.Marshal(manifest)
	if err = os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(source, "CONNECTOR.md"), []byte("---\nname: erp\ndescription: 采购\n---\n说明\n"), 0600); err != nil {
		t.Fatal(err)
	}
	c := &LocalConnectors{CacheRoot: filepath.Join(base, "cache"), UserHome: func(context.Context, string) (string, error) { return home, nil }}
	item, err := c.Resolve(context.Background(), "alice", "connector.personal.erpnext")
	if err != nil {
		t.Fatal(err)
	}
	if item.Package.Guide.Formatted == "" {
		t.Fatal("formatted text not cached")
	}
	// The already verified immutable snapshot is unavailable on disk. A cache
	// hit must return the same parsed guide without opening/parsing it again.
	if err = os.Rename(item.Root, item.Root+".hidden"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		pkg, err := c.loadSnapshotPackage(item.Root, item.Digest, "erpnext", "personal")
		if err != nil || pkg != item.Package {
			t.Fatal("cache hit read snapshot again", pkg, err)
		}
	}
	// A changed digest is never served from the old cache entry.
	if _, err = c.loadSnapshotPackage(item.Root, "changed", "erpnext", "personal"); err == nil {
		t.Fatal("changed digest reused old guide")
	}
}

func TestFeishuGuideUsesPlatformApprovalInsteadOfMarkdownPermission(t *testing.T) {
	pkg, err := LoadConnectorPackage("../../../../builtin/connectors/feishu", "feishu")
	if err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{"是否需要确认由平台决定", "按当前使用规则调用工具", "平台自动生成确认卡", "不要自己用文字或Markdown请求批准", "不模仿历史卡片"} {
		if !strings.Contains(pkg.Guide.Content, required) {
			t.Fatalf("missing approval contract: %s", required)
		}
	}
}
