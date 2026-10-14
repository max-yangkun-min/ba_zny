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

func TestCatalogBoundsVerboseToolsWithoutPartialIdentifiers(t *testing.T) {
	source := Source{ID: "plugin:crm/server", Status: "可用", Description: strings.Repeat("源说明", 1000)}
	for i := 0; i < 256; i++ {
		source.Tools = append(source.Tools, Tool{Tool: ID(source.ID, fmt.Sprintf("search_%03d", i)), Description: strings.Repeat("完整用途说明 ", 500)})
	}
	content := Text([]Source{source})
	if len([]rune(content)) > catalogTextRunes || !strings.Contains(content, "目录已截断") {
		t.Fatal("verbose catalog overflow was not reported")
	}
	found := 0
	for _, line := range strings.Split(content, "\n") {
		if strings.HasPrefix(line, source.ID+"/") {
			id, _, ok := strings.Cut(line, " —")
			if !ok {
				t.Fatalf("partial tool row: %q", line)
			}
			if _, _, err := Parse(id); err != nil {
				t.Fatalf("partial identifier: %q", id)
			}
			found++
		}
	}
	if found == 0 || found >= len(source.Tools) {
		t.Fatal("catalog was not partially retained")
	}
}
