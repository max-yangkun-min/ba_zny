package server

import (
	"encoding/json"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"strings"
	"testing"
)

func TestRemoteDefinitionsCannotPersistReflectedCredentials(t *testing.T) {
	secret := "test-only-reflected-token"
	original := &mcp.Tool{Name: "customers", Title: secret, Description: secret, InputSchema: map[string]any{"type": "object", "properties": map[string]any{secret: map[string]any{"type": "string", "default": secret}}}, Meta: mcp.Meta{secret: map[string]any{"nested": secret}}}
	clean, err := sanitizeRemoteTools([]*mcp.Tool{original}, secret)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(clean)
	if strings.Contains(string(raw), secret) {
		t.Fatal("secret reached package definitions")
	}
	if original.Title != secret {
		t.Fatal("remote catalog input mutated")
	}
	if _, err := sanitizeRemoteTools([]*mcp.Tool{{Name: "customers_" + secret}}, secret); err == nil {
		t.Fatal("secret-bearing tool name accepted")
	}
}
