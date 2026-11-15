package sessionmcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuideValidation(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	good := "---\nname: 服务\ndescription: 中文说明\n---\n\n## 使用说明\n先提问。\n\n## 其他\n不属于引导。\n"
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
			if tc.ok && guide.Description != "中文说明" {
				t.Fatal(guide)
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

	}
}

func TestFeishuQuestionnaire(t *testing.T) {
	pkg, err := LoadConnectorPackage("../../../../builtin/connectors/feishu", "feishu")
	if err != nil {
		t.Fatal(err)
	}
	var definition struct {
		Questions []struct {
			ID      string `json:"id"`
			Default string `json:"default"`
			Topic   string `json:"topic"`
			Options []struct {
				Value string `json:"value"`
				Rule  string `json:"rule"`
			} `json:"options"`
		} `json:"questions"`
	}
	if err := json.Unmarshal(pkg.Guide.Questionnaire, &definition); err != nil {
		t.Fatal(err)
	}
	if len(definition.Questions) != 5 {
		t.Fatal("need five questions")
	}
	for _, q := range definition.Questions {
		found := false
		for _, o := range q.Options {
			if o.Value == q.Default {
				found = true
				if q.Topic != "" && o.Rule == "" {
					t.Fatal("missing default rule", q.ID)
				}
			}
		}
		if !found {
			t.Fatal("missing default option", q.ID)
		}
	}
	if !strings.Contains(string(pkg.Guide.Questionnaire), "@我的消息都直接处理并回复") {
		t.Fatal("missing active default")
	}
}

func TestQuestionnaireValidation(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := os.WriteFile(filepath.Join(dir, "CONNECTOR.md"), []byte("---\nname: x\ndescription: x\n---\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{`{`, `{"questions":[]}`, `{"questions":[{"id":"x","title":"x","default":"missing","options":[{"value":"a","label":"a"}]}]}`, `{"questions":[{"id":"x","title":"x","topic":"响应程度","default":"a","options":[{"value":"a","label":"a"}]}]}`} {
		if err := os.WriteFile(filepath.Join(dir, "guide.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadConnectorGuide(root, "CONNECTOR.md"); err == nil {
			t.Fatal("invalid questionnaire accepted", raw)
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
