package sessionmcp

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestResultNormalizationPreservesMediaOrderAndUTF8Budget(t *testing.T) {
	picture := image.NewRGBA(image.Rect(0, 0, 1, 1))
	picture.Set(0, 0, color.White)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, picture); err != nil {
		t.Fatal(err)
	}
	result := NormalizeResult(&mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "before"}, &mcp.ImageContent{MIMEType: "image/png", Data: encoded.Bytes()}, &mcp.TextContent{Text: "after"}}, Meta: mcp.Meta{Namespace + "credentials": "secret"}})
	if result.Output != "before" || len(result.ExtraContent) != 2 {
		t.Fatalf("media order lost: %+v", result)
	}
	wire, _ := json.Marshal(result)
	if strings.Contains(string(wire), "secret") {
		t.Fatal("private metadata exposed")
	}
	result = NormalizeResult(&mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: strings.Repeat("汉", 10000)}}})
	if len(result.Output) > 20000 || !utf8.ValidString(result.Output) || !strings.Contains(result.Output, "结果已截断") {
		t.Fatalf("invalid text budget: %d", len(result.Output))
	}
	structured := NormalizeResult(&mcp.CallToolResult{StructuredContent: map[string]any{"customer": nil}})
	if structured.Output != `{"customer":null}` {
		t.Fatalf("structured fallback lost: %+v", structured)
	}
}

func TestAppWireResultRemovesPrivateMediaMetaAndNumericSecrets(t *testing.T) {
	result := &mcp.CallToolResult{Content: []mcp.Content{
		&mcp.ImageContent{MIMEType: "image/png", Meta: mcp.Meta{Namespace + "credentials": "private"}},
	}, StructuredContent: map[string]any{"pin": float64(1234), "text": "token-value"}, Meta: mcp.Meta{Namespace + "user": "private-user"}}
	redactResult(result, []string{"1234", "token-value"})
	wire, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"_meta", "private", "1234", "token-value"} {
		if strings.Contains(string(wire), forbidden) {
			t.Fatalf("App archive secret leaked: %s", wire)
		}
	}
}
