package loop

import (
	"encoding/json"
	"strings"
	"testing"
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
