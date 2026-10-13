package sessionmcp

import (
	"strings"
	"testing"
)

func TestSessionToolNameCollisions(t *testing.T) {
	long := strings.Repeat("x", 80)
	used := map[string]string{}
	for _, tc := range []struct{ source, tool, want string }{
		{"personal-assistant", "send_user_message", "mcp_personal-assistant__send_user_message"},
		{"a.b", "read", "mcp_a_b__read"},
		{"a.b", "read_01", "mcp_a_b__read_01"},
		{"a_b", "read", "mcp_a_b__read_02"},
		{"a_b", "read_02", "mcp_a_b__read_02_01"},
		{"long", long + "a", "mcp_long__" + strings.Repeat("x", 54)},
		{"long", long + "b", "mcp_long__" + strings.Repeat("x", 51) + "_01"},
		{"long", long + "c", "mcp_long__" + strings.Repeat("x", 51) + "_02"},
	} {
		name := sessionToolName(tc.source, tc.tool, used)
		if name != tc.want || len(name) > 64 {
			t.Fatalf("source=%q tool=%q: got %q, want %q", tc.source, tc.tool, name, tc.want)
		}
		used[name] = "mcp_" + tc.source + ":" + tc.tool
	}
	if used["mcp_a_b__read"] != "mcp_a.b:read" || used["mcp_a_b__read_02"] != "mcp_a_b:read" {
		t.Fatal("collision overwrote an original tool mapping")
	}
}
