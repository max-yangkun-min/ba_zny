package lazytools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestProgramBindingsDoNotCollide(t *testing.T) {
	seen := map[string]bool{}
	for _, source := range []string{"session:a-b", "session:a_b", "session:a/b", "plugin:a-b", "platform:a-b"} {
		for _, method := range []string{"foo_bar", "foo-bar", "foo.bar", "1foo", "中文", "foo"} {
			tool := Binding(Tool{Tool: ID(source, method)})
			if seen[tool.CodeName] || tool.CodeName == "" {
				t.Fatal(tool.CodeName)
			}
			seen[tool.CodeName] = true
			if !strings.Contains(tool.Declaration, "Promise<any>") {
				t.Fatal(tool.Declaration)
			}
		}
	}
}
func TestSchemaTypesPreserveReferencedRequiredOutput(t *testing.T) {
	var schema any
	if err := json.Unmarshal([]byte(`{"$defs":{"Row":{"type":"object","properties":{"close":{"type":"number"},"name":{"type":["string","null"]}},"required":["close"],"additionalProperties":false}},"type":"object","properties":{"rows":{"type":"array","items":{"$ref":"#/$defs/Row"}}},"required":["rows"],"additionalProperties":false}`), &schema); err != nil {
		t.Fatal(err)
	}
	got := TypeScript(schema)
	if !strings.Contains(got, `"close": number`) || !strings.Contains(got, `"name"?: (string | null)`) || strings.Contains(got, "unknown") {
		t.Fatal(got)
	}
}

func TestCapabilityDomains(t *testing.T) {
	for id, want := range map[string]string{
		"platform:files/readFile": "ba.platform.files.readFile",
		"skill:strategy/screen":   "ba.userSkills.strategy.screen",
		"session:market/daily":    "ba.lazytools.session_market.daily",
	} {
		if got := Binding(Tool{Tool: id}).CodeName; got != want {
			t.Fatalf("%s != %s", got, want)
		}
	}
}
