package serverapi

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"
)

func TestToolDescriptionsCoverNativeLazyAndExternalToolsWithoutChangingBusinessFields(t *testing.T) {
	tools, names := lazyDefinitions("executing")
	tools = append(tools, json.RawMessage(`{"type":"function","function":{"name":"CD","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}}}`),
		json.RawMessage(`{"type":"function","function":{"name":"StrictExternal","parameters":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}}}`),
		json.RawMessage(`{"type":"function","function":{"name":"External","parameters":{"type":"object","properties":{"description":{"type":"string","description":"Business description"}},"required":[]}}}`))
	names["CD"], names["External"] = "workspace:CD", "mcp_crm:edit"
	names["StrictExternal"] = "mcp_crm:lookup"
	before := string(tools[len(tools)-1])
	intentOnly, err := installToolDescriptions(tools, names, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range tools {
		var definition struct {
			Function struct {
				Name       string
				Parameters struct {
					Properties map[string]any
					Required   []string
				}
			}
		}
		if err := json.Unmarshal(raw, &definition); err != nil {
			t.Fatal(err)
		}
		if definition.Function.Parameters.Properties["description"] == nil {
			t.Fatalf("missing description: %s", raw)
		}
		if definition.Function.Name != "External" && !intentOnly[names[definition.Function.Name]] {
			t.Fatalf("description would leak into business input: %s", raw)
		}
		if definition.Function.Name != "External" && !slices.Contains(definition.Function.Parameters.Required, "description") {
			t.Fatalf("call description must be requested from the model: %s", raw)
		}
	}
	if intentOnly["mcp_crm:edit"] || string(tools[len(tools)-1]) != before {
		t.Fatal("existing business description changed")
	}
	frozen, _ := json.Marshal(intentOnly)
	var restored map[string]bool
	_ = json.Unmarshal(frozen, &restored)
	again, err := installToolDescriptions(tools, names, restored)
	if err != nil || !reflect.DeepEqual(again, intentOnly) {
		t.Fatalf("restored descriptions lost execution semantics: %v %v", again, err)
	}
}
