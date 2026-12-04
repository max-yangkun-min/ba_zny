package tools

import (
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// TestLazySourcesContainNoBuiltinTools pins why a lite session can keep lazy
// discovery while having Bash disabled.
//
// Lazy search draws from two places: the plugin catalog and the platform tool
// catalog. Bash and the file tools are neither — they are registry tools that a
// session's disable list removes before the prompt is built. So lazy search
// cannot reach a tool the session was not offered, and blocking lazy would only
// remove the one route the model has to a platform tool it was not told about.
func TestLazySourcesContainNoBuiltinTools(t *testing.T) {
	for _, source := range serverapi.PlatformSourcesForTest() {
		if !strings.HasPrefix(source.ID, "platform:") {
			t.Fatalf("unexpected lazy source %q; if a non-platform source can appear, "+
				"re-check whether it can reach Bash", source.ID)
		}
		for _, tool := range source.Tools {
			for _, builtin := range []string{"Bash", "BgBash", "Read", "Write", "Edit"} {
				if strings.HasSuffix(tool.Tool, ":"+builtin) {
					t.Fatalf("lazy source %q exposes builtin tool %q", source.ID, tool.Tool)
				}
			}
		}
	}
}
