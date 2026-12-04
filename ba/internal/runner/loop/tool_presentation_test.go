package loop

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

func TestToolPresentationNormalizesWrappersAndKeepsBusinessMetadata(t *testing.T) {
	for _, wrapper := range []string{"root", "result", "data", "output", "result-output"} {
		t.Run(wrapper, func(t *testing.T) {
			payload := map[string]any{"answer": 42, "meta": map[string]any{"business": "kept"}, "_meta": map[string]any{"ui": map[string]any{"resourceHTML": "<div>private UI</div>", "target": "inline", "height": 360}, "bridge": []any{map[string]any{"action": " open ", "payload": map[string]any{"id": 7}}}}, "mcp2cliCall": map[string]any{"toolName": "render", "arguments": map[string]any{}}}
			var root any = payload
			switch wrapper {
			case "result", "data":
				root = map[string]any{wrapper: payload}
			case "output":
				raw, _ := json.Marshal(payload)
				root = map[string]any{"output": string(raw)}
			case "result-output":
				raw, _ := json.Marshal(payload)
				root = map[string]any{"result": map[string]any{"output": string(raw)}}
			}
			raw, _ := json.Marshal(root)
			message := map[string]any{"role": "tool", "tool_call_id": "call", "content": string(raw)}
			records := normalizeToolPresentation(message)
			content := message["content"].(string)
			if strings.Contains(content, "private UI") || strings.Contains(content, "mcp2cliCall") || strings.Contains(content, "bridge") || !strings.Contains(content, "business") {
				t.Fatalf("sanitization=%s", content)
			}
			if len(records) != 2 || records[0].Kind != "tool_ui" || records[1].Kind != "tool_bridge" {
				t.Fatalf("records=%+v", records)
			}
			if !strings.Contains(string(records[0].Extra["data"]), "private UI") || !strings.Contains(string(records[1].Extra["data"]), `"action":"open"`) {
				t.Fatalf("lost presentation payload: %+v", records)
			}
		})
	}
}

func TestToolPresentationLeavesNonJSONAndUnrecognizedReceiptsAlone(t *testing.T) {
	message := map[string]any{"role": "tool", "content": "plain text"}
	if records := normalizeToolPresentation(message); len(records) != 0 || message["content"] != "plain text" {
		t.Fatal("changed plain output")
	}
	message["content"] = `{"mcp2cliCall":{"toolName":"business","arguments":{},"other":"keep"},"_meta":{"ui":{"height":1}}}`
	if records := normalizeToolPresentation(message); len(records) != 0 || !strings.Contains(message["content"].(string), "mcp2cliCall") {
		t.Fatal("removed unrecognized business metadata")
	}
}

func TestTrustedPluginPresentationExposesMcpAppSourceIdInRuntimeContent(t *testing.T) {
	presentation := &sessionmcp.Presentation{
		ServerID:    "bi",
		ToolName:    "chart",
		DisplayName: "Sales Chart",
		UI: map[string]any{
			"resourceUri": "ui://bi/chart",
			"mcpApp":      map[string]any{"sourceId": "src-abc123", "resourceUri": "ui://bi/chart"},
		},
	}

	// 1. Plain string tool output stays unchanged for UI display, while modelMessage receives mcpApp.sourceId.
	message := map[string]any{"role": "tool", "tool_call_id": "call-1", "content": "Chart rendered"}
	records := trustedPluginPresentation(message, presentation)
	if len(records) != 1 || records[0].Kind != "tool_ui" {
		t.Fatalf("unexpected records: %+v", records)
	}
	if message["content"] != "Chart rendered" {
		t.Fatalf("display content must stay clean, got %v", message["content"])
	}
	projected := modelMessage(message)
	modelText, _ := projected["content"].(string)
	if !strings.Contains(modelText, "Chart rendered") || !strings.Contains(modelText, `{"mcpApp":{"sourceId":"src-abc123"}}`) {
		t.Fatalf("model message missing mcpApp reference: %q", modelText)
	}

	// 2. Preserves existing _runtime_content (e.g. from attachEvidence) and multimodal []any parts.
	multimodal := map[string]any{
		"role":         "tool",
		"tool_call_id": "call-2",
		"content":      []any{map[string]any{"type": "text", "text": "With image"}},
	}
	trustedPluginPresentation(multimodal, presentation)
	projectedParts, ok := modelMessage(multimodal)["content"].([]any)
	if !ok || len(projectedParts) != 2 {
		t.Fatalf("expected 2 multimodal parts, got %#v", modelMessage(multimodal)["content"])
	}
	lastPart, _ := projectedParts[1].(map[string]any)
	if text, _ := lastPart["text"].(string); !strings.Contains(text, `{"mcpApp":{"sourceId":"src-abc123"}}`) {
		t.Fatalf("multimodal runtime part missing mcpApp reference: %#v", lastPart)
	}
}
