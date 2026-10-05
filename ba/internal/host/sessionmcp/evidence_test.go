package sessionmcp

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestEvidenceAdmissionAndCredentialRemoval(t *testing.T) {
	admitted := Admission{ID: "plugin:library/main", Plugin: "library", Server: "main", Digest: "sha256:old", Evidence: []EntityTool{{"main", "search"}}, Sensitive: []string{"private-password"}}
	result := func() *mcp.CallToolResult {
		return &mcp.CallToolResult{Meta: mcp.Meta{Namespace + "evidence": []any{
			map[string]any{"id": "same", "title": "Policy", "text": "600元 private-password <script>alert(1)</script>", "url": "javascript:alert(1)", "plugin": "forged"},
			map[string]any{"id": "same", "title": "Policy two", "text": "Other paragraph", "url": "https://example.test/source"},
		}}}
	}
	items := trustedEvidence(context.Background(), result(), admitted, "search")
	if len(items) != 2 || items[0].Plugin != "library" || items[0].Digest != "sha256:old" || items[0].URL != "" || items[1].URL == "" || strings.Contains(items[0].Text, "private-password") {
		t.Fatalf("unsafe snapshot: %#v", items)
	}
	// Duplicate item IDs remain independent occurrences, not keyed-map overwrites.
	for _, tc := range []struct {
		name, tool string
		mutate     func(*mcp.CallToolResult)
		cancel     bool
	}{
		{"undeclared", "other", func(*mcp.CallToolResult) {}, false},
		{"failed", "search", func(r *mcp.CallToolResult) { r.IsError = true }, false},
		{"cancelled", "search", func(*mcp.CallToolResult) {}, true},
		{"oversized", "search", func(r *mcp.CallToolResult) {
			r.Meta[Namespace+"evidence"] = []any{map[string]any{"id": "x", "title": "x", "text": strings.Repeat("a", (64<<10)+1)}}
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.cancel {
				cancel()
			}
			r := result()
			tc.mutate(r)
			if len(trustedEvidence(ctx, r, admitted, tc.tool)) != 0 {
				t.Fatal("accepted invalid evidence")
			}
		})
	}
	r := result()
	redactResult(r, admitted.Sensitive)
	if r.Meta != nil {
		t.Fatal("raw metadata retained")
	}
	r.Meta = mcp.Meta{Namespace + "evidence": items}
	r.Content = []mcp.Content{&mcp.TextContent{Text: "ok"}}
	normalized := NormalizeResult(r)
	raw, _ := json.Marshal(normalized)
	if len(normalized.Evidence) != 2 || strings.Contains(string(raw), "private-password") || strings.Contains(string(raw), "forged") {
		t.Fatalf("evidence transport: %s", raw)
	}
}
