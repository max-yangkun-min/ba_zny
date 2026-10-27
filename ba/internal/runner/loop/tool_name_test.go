package loop

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestResolveToolNameUsesOnlyUnambiguousRegisteredMCPNames(t *testing.T) {
	const canonical = "mcp_personal-assistant__send_user_message"
	const runtime = "mcp_personal-assistant:send_user_message"
	for _, tc := range []struct {
		name, wire, want string
		registered       map[string]string
	}{
		{"canonical", canonical, runtime, map[string]string{canonical: runtime}},
		{"model spelling", "mcp_personal_assistant__send_user_message", runtime, map[string]string{canonical: runtime}},
		{"other PA tool", "mcp_personal_assistant__delegate_task", "mcp_personal-assistant:delegate_task", map[string]string{"mcp_personal-assistant__delegate_task": "mcp_personal-assistant:delegate_task"}},
		{"exact wins", "mcp_a_b__read", "mcp_exact:read", map[string]string{"mcp_a_b__read": "mcp_exact:read", "mcp_a-b__read": "mcp_other:read"}},
		{"collision", "mcp_a_b_c__read", "", map[string]string{"mcp_a-b_c__read": "mcp_one:read", "mcp_a_b-c__read": "mcp_two:read"}},
		{"unknown", "mcp_personal_assistant__delete_everything", "", map[string]string{canonical: runtime}},
		{"non MCP wire", "work_flow", "", map[string]string{"work-flow": "mcp_source:action"}},
		{"non MCP runtime", "mcp_work_flow", "", map[string]string{"mcp_work-flow": "workflow:run"}},
		{"builtin exact", "Bash", "builtin:Bash", map[string]string{"Bash": "builtin:Bash"}},
		{"empty exact blocks fallback", "mcp_a_b", "", map[string]string{"mcp_a_b": "", "mcp_a-b": "mcp_source:action"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Deserializing the same frozen registry used by resume/recovery must suffice;
			// resolving does not augment it with a derived alias or current tools.
			raw, err := json.Marshal(tc.registered)
			if err != nil {
				t.Fatal(err)
			}
			var frozen map[string]string
			if err = json.Unmarshal(raw, &frozen); err != nil {
				t.Fatal(err)
			}
			if got := resolveToolName(frozen, tc.wire); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if !reflect.DeepEqual(frozen, tc.registered) {
				t.Fatal("frozen registry was expanded")
			}
		})
	}
}
