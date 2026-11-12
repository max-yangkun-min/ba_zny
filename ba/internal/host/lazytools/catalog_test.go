package lazytools

import (
	"fmt"
	"strings"
	"testing"
)

func TestIdentifierRoundTrip(t *testing.T) {
	for _, pair := range [][2]string{{"platform:history", "search"}, {"plugin:crm/customer", "search"}, {"session:personal-assistant", "send_user_message"}, {"plugin:space %/server/name", "tool/with%slash"}, {"session:中文", "同名工具"}} {
		id := ID(pair[0], pair[1])
		source, tool, err := Parse(id)
		if err != nil || source != pair[0] || tool != pair[1] {
			t.Fatalf("%q: %q %q %v", id, source, tool, err)
		}
	}
	if ID("plugin:crm/customer", "search") != "plugin:crm/customer/search" {
		t.Fatal("catalog identifier changed")
	}
	for _, id := range []string{"search", "/search", "platform:history/", "plugin:crm/customer/%", "session:crm/tool/", "platform:history/%73earch"} {
		if _, _, err := Parse(id); err == nil {
			t.Fatalf("accepted malformed identifier %q", id)
		}
	}
}

func TestCatalogOnlyExposesSourceMetadata(t *testing.T) {
	source := Source{ID: "plugin:crm/server", Status: "可用", Description: "管理客户"}
	source.Tools = []Tool{{Tool: ID(source.ID, "secret_tool"), Description: "不应注入的工具说明", InputSchema: map[string]any{"hidden": true}}}
	content := Text([]Source{source})
	if !strings.Contains(content, source.ID) || !strings.Contains(content, source.Description) || strings.Contains(content, "secret_tool") || strings.Contains(content, "不应注入") || strings.Contains(content, "hidden") {
		t.Fatalf("tool definitions leaked: %s", content)
	}
	sources := []Source{}
	for i := 0; i < 256; i++ {
		sources = append(sources, Source{ID: fmt.Sprintf("plugin:source_%03d/server", i), Status: "可用", Description: strings.Repeat("用途", 100)})
	}
	if len([]rune(Text(sources))) > catalogTextRunes || !strings.Contains(Text(sources), "已截断") {
		t.Fatal("source catalog overflow")
	}
}

func TestDefinitionVersionTracksUsageAndIgnoresOrdering(t *testing.T) {
	a := Tool{Tool: "search", Description: "Search messages", InputSchema: map[string]any{"type": "object"}}
	b := Tool{Tool: "read", Description: "Read messages"}
	version := DefinitionVersion([]Tool{a, b})
	if version == "" || DefinitionVersion([]Tool{b, a}) != version {
		t.Fatal("catalog order changed its version")
	}
	for _, mutate := range []func(*Tool){
		func(tool *Tool) { tool.Description += "; do not search by name" },
		func(tool *Tool) {
			tool.InputSchema = map[string]any{"type": "object", "properties": map[string]any{"from_ids": map[string]any{"type": "array"}}}
		},
		func(tool *Tool) { tool.OutputSchema = map[string]any{"type": "array"} },
		func(tool *Tool) { tool.Tool = "renamed_search" },
	} {
		changed := a
		mutate(&changed)
		if DefinitionVersion([]Tool{changed, b}) == version {
			t.Fatal("tool definition change was invisible")
		}
	}
	if DefinitionVersion([]Tool{a}) == version {
		t.Fatal("tool removal was invisible")
	}
	// Even a source below the text cap must invalidate the model's old instructions,
	// while keeping internal sha256 hashes out of the model-visible catalog text.
	sources := make([]Source, 256)
	for i := range sources {
		sources[i] = Source{ID: fmt.Sprintf("plugin:%03d/server", i), Description: strings.Repeat("description", 20), ToolsVersion: version}
	}
	if strings.Contains(Text(sources), version) || strings.Contains(Text(sources), "尚未确认") {
		t.Fatalf("internal version leaked into model-visible catalog text: %s", Text(sources))
	}
	previous := CatalogVersion(sources)
	sources[255].ToolsVersion = "changed"
	if CatalogVersion(sources) == previous {
		t.Fatal("truncated source update did not invalidate CatalogVersion")
	}
}

func TestSearchRanksGloballyAndRetainsSchemas(t *testing.T) {
	schema := map[string]any{"type": "object", "properties": map[string]any{"invoiceNumber": map[string]any{"type": "string"}}}
	sources := []Source{
		{ID: "platform:history", Description: "历史对话", Status: "可用", Tools: []Tool{{Tool: "platform:history/search", Description: "查找对话", InputSchema: schema}}},
		{ID: "plugin:finance/server", Description: "发票管理", Status: "可用", Tools: []Tool{{Tool: "plugin:finance/server/lookup", Description: "查询报销发票", InputSchema: schema}}},
		{ID: "session:crm", Status: "未登录", Tools: []Tool{{Tool: "session:crm/invoice", Description: "报销发票", InputSchema: schema}}},
	}
	sources = append(sources, Source{ID: "session:zh", Status: "可用", Tools: []Tool{{Tool: ID("session:zh", "发送消息"), InputSchema: schema}}})
	matches := Search(sources, "发送消息", 8)
	if len(matches) != 1 || matches[0].Tool != ID("session:zh", "发送消息") {
		t.Fatalf("encoded tool name was not searchable: %+v", matches)
	}
	matches = Search(sources, "报销发票", 8)
	if len(matches) != 1 || matches[0].Tool != "plugin:finance/server/lookup" || matches[0].InputSchema == nil {
		t.Fatalf("bad Chinese match: %+v", matches)
	}
	matches = Search(sources, "invoice number", 1)
	if len(matches) != 1 || matches[0].InputSchema == nil {
		t.Fatalf("schema fields not searched: %+v", matches)
	}
	if len(Search(sources, "nonexistent", 8)) != 0 {
		t.Fatal("irrelevant tools returned")
	}
}
