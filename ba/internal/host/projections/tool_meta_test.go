package projections

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestExtractToolBridgePayloadTopLevelAndNested(t *testing.T) {
	sanitized, bridges := ExtractToolBridgePayload(`{"message":"m","_meta":{"bridge":[{"action":" map.highlight ","payload":{"ids":[1]}},{"payload":1},{"action":"map.zoom"}],"trace":"keep"}}`)
	if len(bridges) != 2 || bridges[0]["action"] != "map.highlight" || bridges[1]["payload"] != nil {
		t.Fatalf("bridges=%#v", bridges)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(sanitized), &got); err != nil {
		t.Fatal(err)
	}
	if _, ok := got["_meta"].(map[string]any)["bridge"]; ok {
		t.Fatalf("bridge leaked: %s", sanitized)
	}
	if got["_meta"].(map[string]any)["trace"] != "keep" {
		t.Fatalf("unrelated metadata lost: %s", sanitized)
	}

	sanitized, bridges = ExtractToolBridgePayload(`{"result":{"_meta":{"bridge":{"action":"crm.open"}}}}`)
	if len(bridges) != 1 || bridges[0]["action"] != "crm.open" || !strings.Contains(sanitized, `"result": {}`) {
		t.Fatalf("nested result: %s %#v", sanitized, bridges)
	}
}

func TestExtractToolBridgePayloadBashOutputWritesBack(t *testing.T) {
	inner := `{"message":"ok","_meta":{"bridge":{"action":"map.highlight"}}}`
	sanitized, bridges := ExtractToolBridgePayload(`{"output":` + strconvQuote(inner) + `,"exit_code":0}`)
	if len(bridges) != 1 {
		t.Fatalf("bridges=%#v", bridges)
	}
	var outer map[string]any
	if err := json.Unmarshal([]byte(sanitized), &outer); err != nil {
		t.Fatal(err)
	}
	var parsedInner map[string]any
	if err := json.Unmarshal([]byte(outer["output"].(string)), &parsedInner); err != nil {
		t.Fatal(err)
	}
	if _, ok := parsedInner["_meta"]; ok {
		t.Fatalf("nested metadata leaked: %s", outer["output"])
	}
}

func TestExtractToolMetaInvalidAndNoMatchSemantics(t *testing.T) {
	for _, input := range []string{"not json", `[]`, `{"x":1} trailing`} {
		sanitized, bridges := ExtractToolBridgePayload(input)
		if sanitized != input || bridges != nil {
			t.Fatalf("bridge input=%q got=%q %#v", input, sanitized, bridges)
		}
		sanitized, ui := ExtractToolUIPayload(input)
		if sanitized != input || ui != nil {
			t.Fatalf("ui input=%q got=%q %#v", input, sanitized, ui)
		}
	}
	// A valid object with no metadata is normalized, as in Python's json.dumps.
	sanitized, bridges := ExtractToolBridgePayload(`{"x":1}`)
	if sanitized != `{"x": 1}` || bridges != nil {
		t.Fatalf("no match=%s %#v", sanitized, bridges)
	}
}

func TestExtractToolBridgePayloadRemovesValidShapeEvenWhenItemsAreInvalid(t *testing.T) {
	sanitized, bridges := ExtractToolBridgePayload(`{"_meta":{"bridge":[{"payload":1},"bad"]},"keep":true}`)
	if bridges != nil {
		t.Fatalf("invalid bridge items should produce nil payload: %#v", bridges)
	}
	if sanitized != `{"_meta":{},"keep": true}` && sanitized != `{"keep": true}` {
		// The implementation may omit an empty _meta object; either form has the
		// same Python-visible semantics only when _meta was emptied.  Keep this
		// assertion structural below so formatting does not hide a leak.
		var got map[string]any
		if err := json.Unmarshal([]byte(sanitized), &got); err != nil {
			t.Fatal(err)
		}
		if _, ok := got["_meta"]; ok {
			t.Fatalf("bridge leaked: %s", sanitized)
		}
	}
}

func TestExtractToolMetaPreservesUnicodeAndRejectsTrailingData(t *testing.T) {
	sanitized, ui := ExtractToolUIPayload(`{"_meta":{"ui":{"resourceHTML":"<p>你好</p>"}},"label":"地区"}`)
	if ui["resourceHTML"] != "<p>你好</p>" || !strings.Contains(sanitized, "地区") || strings.Contains(sanitized, `"ui"`) {
		t.Fatalf("unicode/ui=%#v %s", ui, sanitized)
	}
	for _, input := range []string{`{"_meta":{"ui":{"resourceHTML":"x"}}} trailing`, `{"_meta":{"bridge":{"action":"x"}}} 2`} {
		if got, _ := ExtractToolUIPayload(input); got != input {
			t.Fatalf("trailing input changed: %q -> %q", input, got)
		}
		if got, _ := ExtractToolBridgePayload(input); got != input {
			t.Fatalf("trailing bridge input changed: %q -> %q", input, got)
		}
	}
}

func TestExtractToolMetaPreservesLineSeparatorRunes(t *testing.T) {
	input := "{\"line\":\"before\u2028after\",\"key\u2029\":1,\"_meta\":{\"ui\":{\"resourceHTML\":\"x\"}}}"
	sanitized, ui := ExtractToolUIPayload(input)
	if ui["resourceHTML"] != "x" {
		t.Fatalf("ui=%#v", ui)
	}
	if strings.Contains(sanitized, `\\u2028`) || strings.Contains(sanitized, `\\u2029`) {
		t.Fatalf("line separator runes were escaped: %q", sanitized)
	}
	if !strings.Contains(sanitized, "before\u2028after") || !strings.Contains(sanitized, "key\u2029") {
		t.Fatalf("line separator runes were lost: %q", sanitized)
	}

	// A literal backslash-u sequence is data and must not be converted to a
	// line-separator rune during the same replacement pass.
	literal := `{"value":"\\u2028","_meta":{"ui":{"resourceHTML":"x"}}}`
	literalSanitized, _ := ExtractToolUIPayload(literal)
	if !strings.Contains(literalSanitized, `"value": "\\u2028"`) {
		t.Fatalf("literal escape changed: %q", literalSanitized)
	}
}

func TestExtractToolUIPayloadPositiveIntBoundaries(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  int
	}{
		{`{"_meta":{"ui":{"resourceHTML":"x","height":1.9}}}`, 1},
		{`{"_meta":{"ui":{"resourceHTML":"x","height":true}}}`, 1},
		{`{"_meta":{"ui":{"resourceHTML":"x","height":false}}}`, 240},
		{`{"_meta":{"ui":{"resourceHTML":"x","height":1e999}}}`, 240},
	} {
		_, ui := ExtractToolUIPayload(tc.input)
		if ui["height"] != tc.want {
			t.Errorf("input=%s height=%#v want %d", tc.input, ui["height"], tc.want)
		}
	}
}

func TestExtractToolMetaMatchesPythonNumberAndKeyOrderNormalization(t *testing.T) {
	input := `{"z":1e3,"a":1.2300,"zero":-0,"_meta":{"bridge":{"action":"x"}}}`
	sanitized, bridges := ExtractToolBridgePayload(input)
	if len(bridges) != 1 {
		t.Fatalf("bridges=%#v", bridges)
	}
	// json.loads/json.dumps keeps insertion order and normalizes parsed float
	// values (1e3 -> 1000.0, 1.2300 -> 1.23, -0 -> 0).
	want := `{"z": 1000.0, "a": 1.23, "zero": 0}`
	if sanitized != want {
		t.Fatalf("sanitized=%q want=%q", sanitized, want)
	}
}

func TestExtractToolMetaAcceptsPythonNonFiniteConstants(t *testing.T) {
	for _, input := range []string{
		`{"value":NaN,"_meta":{"ui":{"resourceHTML":"x"}}}`,
		`{"value":Infinity,"_meta":{"bridge":{"action":"x"}}}`,
		`{"value":-Infinity,"_meta":{"ui":{"resourceHTML":"x"}}}`,
	} {
		sanitized, _ := ExtractToolUIPayload(input)
		if !strings.Contains(sanitized, "NaN") && !strings.Contains(sanitized, "Infinity") {
			t.Fatalf("non-finite value was lost: input=%q output=%q", input, sanitized)
		}
	}
}

func TestExtractToolBridgePayloadNormalizesNonFinitePayloadValues(t *testing.T) {
	sanitized, bridges := ExtractToolBridgePayload(`{"_meta":{"bridge":{"action":"x","payload":{"nan":NaN,"inf":[Infinity,-Infinity],"text":"NaN"}}}}`)
	if sanitized != `{}` {
		t.Fatalf("sanitized=%q", sanitized)
	}
	if len(bridges) != 1 {
		t.Fatalf("bridges=%#v", bridges)
	}
	payload, ok := bridges[0]["payload"].(map[string]any)
	if !ok {
		t.Fatalf("payload=%#v", bridges[0]["payload"])
	}
	if payload["nan"] != nil {
		t.Fatalf("nan=%#v", payload["nan"])
	}
	values, ok := payload["inf"].([]any)
	if !ok || len(values) != 2 || values[0] != nil || values[1] != nil {
		t.Fatalf("inf=%#v", payload["inf"])
	}
	if payload["text"] != "NaN" {
		t.Fatalf("text=%#v", payload["text"])
	}

	block := ContentBlock{Type: ContentToolBridge, Content: bridges[0]}
	if _, err := json.Marshal(block); err != nil {
		t.Fatalf("normalized bridge must marshal: %v", err)
	}
}

func TestExtractToolMetaDoesNotTreatMarkerLikeStringsAsNumbers(t *testing.T) {
	input := `{"literal":"\u0000blade-json-NaN","_meta":{"ui":{"resourceHTML":"x"}}}`
	sanitized, _ := ExtractToolUIPayload(input)
	var got map[string]any
	if err := json.Unmarshal([]byte(sanitized), &got); err != nil {
		t.Fatal(err)
	}
	if got["literal"] != "\x00blade-json-NaN" {
		t.Fatalf("literal=%#v sanitized=%q", got["literal"], sanitized)
	}
}

func TestExtractToolMetaPreservesLoneSurrogateEscapes(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  string
	}{
		{
			name:  "high surrogate value",
			input: `{"text":"\ud800","_meta":{"ui":{"resourceHTML":"x"}}}`,
			want:  `{"text": "\ud800"}`,
		},
		{
			name:  "paired surrogate value",
			input: `{"text":"\ud800\udc00","_meta":{"ui":{"resourceHTML":"x"}}}`,
			want:  `{"text": "𐀀"}`,
		},
		{
			name:  "low surrogate value",
			input: `{"text":"\udc00","_meta":{"ui":{"resourceHTML":"x"}}}`,
			want:  `{"text": "\udc00"}`,
		},
		{
			name:  "surrogate object key",
			input: `{"\ud800":1,"_meta":{"ui":{"resourceHTML":"x"}}}`,
			want:  `{"\ud800": 1}`,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ui := ExtractToolUIPayload(tc.input)
			if ui == nil {
				t.Fatalf("ui metadata was not extracted")
			}
			if got != tc.want {
				t.Fatalf("sanitized=%q want=%q", got, tc.want)
			}
		})
	}
}

func TestExtractToolBridgePayloadPreservesLoneSurrogatePayloadStrings(t *testing.T) {
	_, bridges := ExtractToolBridgePayload(`{"_meta":{"bridge":{"action":"x","payload":{"text":"\ud800","\udc00":"\udc00"}}}}`)
	if len(bridges) != 1 {
		t.Fatalf("bridges=%#v", bridges)
	}
	block := ContentBlock{Type: ContentToolBridge, Content: bridges[0]}
	encoded, err := json.Marshal(block)
	if err != nil {
		t.Fatal(err)
	}
	encodedText := string(encoded)
	for _, fragment := range []string{
		`"text":"\ud800"`,
		`"\udc00":"\udc00"`,
	} {
		if !strings.Contains(encodedText, fragment) {
			t.Fatalf("encoded=%q missing %q", encoded, fragment)
		}
	}
	if strings.Contains(encodedText, "blade-json-") {
		t.Fatalf("private surrogate marker leaked: %q", encoded)
	}
	direct, err := json.Marshal(bridges[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(direct), "blade-json-") || !strings.Contains(string(direct), `\ud800`) {
		t.Fatalf("direct bridge encoding lost surrogate: %q", direct)
	}
}

func TestExtractToolBridgePayloadSurrogateKeyKeepsNonFinitePayloadSemantics(t *testing.T) {
	_, bridges := ExtractToolBridgePayload(`{"_meta":{"bridge":{"action":"x","payload":{"\ud800":NaN}}}}`)
	if len(bridges) != 1 {
		t.Fatalf("bridges=%#v", bridges)
	}
	block := ContentBlock{Type: ContentToolBridge, Content: bridges[0]}
	encoded, err := json.Marshal(block)
	if err != nil {
		t.Fatal(err)
	}
	encodedText := string(encoded)
	if !strings.Contains(encodedText, `"\ud800":null`) {
		t.Fatalf("surrogate/non-finite payload changed: %q", encoded)
	}
}

func TestExtractToolUIPayloadPreservesLoneSurrogateDescriptorStrings(t *testing.T) {
	_, ui := ExtractToolUIPayload(`{"_meta":{"ui":{"resourceHTML":"<p>\ud800</p>","title":"\udc00"}}}`)
	if ui == nil {
		t.Fatalf("ui metadata was not extracted")
	}
	block := ContentBlock{Type: ContentToolUI, Content: ui}
	encoded, err := json.Marshal(block)
	if err != nil {
		t.Fatal(err)
	}
	encodedText := string(encoded)
	for _, fragment := range []string{`\ud800`, `\udc00`} {
		if !strings.Contains(encodedText, fragment) {
			t.Fatalf("encoded=%q missing %q", encoded, fragment)
		}
	}
	if strings.Contains(encodedText, "blade-json-") {
		t.Fatalf("private surrogate marker leaked: %q", encoded)
	}
}

func TestExtractToolMetaSurrogateMarkerLikeLiteralRemainsData(t *testing.T) {
	// The exact digest prefix is not known until parsing. This checks that a
	// prefix-shaped but malformed suffix is never interpreted as a surrogate.
	input := `{"text":"\u0000blade-json-deadbeefdeadbeef-surrogate-nothex","_meta":{"ui":{"resourceHTML":"x"}}}`
	got, _ := ExtractToolUIPayload(input)
	if !strings.Contains(got, `blade-json-deadbeefdeadbeef-surrogate-nothex`) {
		t.Fatalf("literal marker-like data changed: %q", got)
	}
}

func TestExtractToolMetaPreservesSurrogatesInNestedBashOutput(t *testing.T) {
	inner := `{"text":"\ud800","\udc00":1,"_meta":{"ui":{"resourceHTML":"x"}}}`
	sanitized, ui := ExtractToolUIPayload(`{"output":` + strconvQuote(inner) + `,"exit_code":0}`)
	if ui == nil {
		t.Fatalf("ui metadata was not extracted")
	}
	var outer map[string]any
	if err := json.Unmarshal([]byte(sanitized), &outer); err != nil {
		t.Fatal(err)
	}
	output, ok := outer["output"].(string)
	if !ok {
		t.Fatalf("output=%#v", outer["output"])
	}
	if !strings.Contains(output, `"text": "\ud800"`) || !strings.Contains(output, `"\udc00": 1`) {
		t.Fatalf("nested surrogate lost: %q", output)
	}
}

func TestExtractToolUIPayloadNormalizesResourceAndDefaults(t *testing.T) {
	sanitized, ui := ExtractToolUIPayload(`{"result":{"_meta":{"ui":{"resourceURI":" http://example.test/ui ","target":"inline","height":320.9,"title":" Demo "}}}}`)
	if ui["resourceUri"] != "http://example.test/ui" || ui["target"] != "inline" || ui["height"] != 320 || ui["title"] != "Demo" {
		t.Fatalf("ui=%#v", ui)
	}
	if strings.Contains(sanitized, `"ui"`) {
		t.Fatalf("ui leaked: %s", sanitized)
	}

	_, ui = ExtractToolUIPayload(`{"_meta":{"ui":{"resourceHTML":"<main>","resourceUri":"http://ignored","height":0}}}`)
	if ui["resourceHTML"] != "<main>" || ui["height"] != 240 {
		t.Fatalf("html precedence/default: %#v", ui)
	}
	_, ui = ExtractToolUIPayload(`{"_meta":{"ui":{"target":"inline"}}}`)
	if ui != nil {
		t.Fatalf("invalid descriptor accepted: %#v", ui)
	}
}

func TestExtractToolUIPayloadKeepsMCPAppArchive(t *testing.T) {
	sanitized, ui := ExtractToolUIPayload(`{"_meta":{"ui":{"resourceHTML":"<main>card</main>","mcpApp":{"sourceId":"original","resourceMeta":{"ui":{"csp":{"connectDomains":[]}}},"toolInput":{"nested":[1,true]}}}}}`)
	app, ok := ui["mcpApp"].(map[string]any)
	if !ok || app["sourceId"] != "original" || app["resourceMeta"] == nil || app["toolInput"] == nil {
		t.Fatalf("MCP App archive lost during projection: %#v", ui)
	}
	if strings.Contains(sanitized, "<main>") || strings.Contains(sanitized, "sourceId") {
		t.Fatalf("UI archive leaked into model content: %s", sanitized)
	}
}

func TestSanitizeHelpersDoNotChangePlainText(t *testing.T) {
	if got := SanitizeToolBridgeContent("plain"); got != "plain" {
		t.Fatalf("bridge=%q", got)
	}
	if got := SanitizeToolUIContent("plain"); got != "plain" {
		t.Fatalf("ui=%q", got)
	}
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestExtractToolUIAliasAndIndependentMeta(t *testing.T) {
	for _, input := range []string{
		`{"meta":{"ui":{"resourceUri":"ui://demo"}}}`,
		`{"meta":{"request_id":"abc"},"_meta":{"ui":{"resourceUri":"ui://demo"}}}`,
		`{"_meta":{"request_id":"abc"},"meta":{"ui":{"resourceUri":"ui://demo"}}}`,
	} {
		sanitized, ui := ExtractToolUIPayload(input)
		if ui["resourceUri"] != "ui://demo" || strings.Contains(sanitized, `"ui"`) {
			t.Fatalf("metadata extraction: %s %#v", sanitized, ui)
		}
		if strings.Contains(input, "request_id") && !strings.Contains(sanitized, "request_id") {
			t.Fatalf("business metadata lost: %s", sanitized)
		}
	}
}

func TestExtractToolUIStripsCLIReceiptWithoutUI(t *testing.T) {
	input := `{"content":[],"mcp2cliCall":{"toolName":"lookup","arguments":{"key":"private-input"}},"business":"keep"}`
	sanitized, ui := ExtractToolUIPayload(`{"output":` + strconvQuote(input) + `}`)
	if ui != nil || strings.Contains(sanitized, "private-input") || strings.Contains(sanitized, "mcp2cliCall") || !strings.Contains(sanitized, "keep") {
		t.Fatalf("receipt leaked: %s %#v", sanitized, ui)
	}
	for _, input := range []string{
		`{"mcp2cliCall":{"toolName":"lookup"}}`,
		`{"mcp2cliCall":{"toolName":"lookup","arguments":{},"business":true}}`,
		`{"structuredContent":{"mcp2cliCall":{"toolName":"lookup","arguments":{}}}}`,
	} {
		sanitized, _ := ExtractToolUIPayload(input)
		if !strings.Contains(sanitized, "mcp2cliCall") {
			t.Fatalf("business content removed: %s", sanitized)
		}
	}
}

func TestExtractToolUIPreservesStructuredContent(t *testing.T) {
	input := `{"_meta":{"ui":{"resourceUri":"ui://demo"}},"structuredContent":{"business":{"status":"ok"}}}`
	sanitized, ui := ExtractToolUIPayload(input)
	if ui["resourceUri"] != "ui://demo" {
		t.Fatalf("ui=%#v", ui)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(sanitized), &parsed); err != nil {
		t.Fatal(err)
	}
	structured, ok := parsed["structuredContent"].(map[string]any)
	if !ok {
		t.Fatalf("structuredContent=%#v", parsed["structuredContent"])
	}
	business, ok := structured["business"].(map[string]any)
	if !ok || business["status"] != "ok" {
		t.Fatalf("structuredContent lost: %#v", structured)
	}
}
