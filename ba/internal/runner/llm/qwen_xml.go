package llm

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

// Match the existing Python registry rule: only qwen3.5 model names use this
// provider-specific repair. Native tool_calls always win over inline text.
var qwenToolBlock = regexp.MustCompile(`(?is)<tool_call>\s*(.*?)\s*</tool_call>`)
var qwenFunctionBlock = regexp.MustCompile(`(?is)<function=([A-Za-z_][\w:.-]*)>\s*(.*?)\s*</function>`)
var qwenParameterBlock = regexp.MustCompile(`(?is)<parameter=([A-Za-z_][\w:.-]*)>\s*(.*?)\s*</parameter>`)

func patchQwen35InlineTools(message Message, model string, messages []any) Message {
	if !strings.Contains(strings.ToLower(model), "qwen3.5") || len(message.ToolCalls) != 0 {
		return message
	}
	source, inContent := message.Reasoning, false
	if strings.Contains(strings.ToLower(message.Content), "<tool_call>") {
		source, inContent = message.Content, true
	}
	if !strings.Contains(strings.ToLower(source), "<tool_call>") {
		return message
	}
	seenIDs := priorToolCallIDs(messages)
	var calls []ToolCall
	var ordered []ResponseBlock
	cursor := 0
	for _, span := range qwenToolBlock.FindAllStringSubmatchIndex(source, -1) {
		if leading := source[cursor:span[0]]; leading != "" {
			ordered = append(ordered, ResponseBlock{"type": "text", "text": leading})
		}
		for _, function := range qwenFunctionBlock.FindAllStringSubmatch(source[span[2]:span[3]], -1) {
			arguments := map[string]any{}
			for _, parameter := range qwenParameterBlock.FindAllStringSubmatch(function[2], -1) {
				name, value := parameter[1], strings.TrimSpace(parameter[2])
				arguments[name] = qwenParameterValue(name, value)
			}
			// Missing or malformed parameter blocks are not an executable call.
			if len(arguments) == 0 {
				continue
			}
			encoded, err := json.Marshal(arguments)
			if err != nil {
				continue
			}
			identity, _ := json.Marshal(map[string]any{"name": function[1], "arguments": arguments, "index": len(calls)})
			digest := sha1.Sum(identity)
			call := ToolCall{ID: uniqueToolCallID("inline_xml_"+hex.EncodeToString(digest[:8]), seenIDs), Type: "function"}
			call.Function.Name, call.Function.Arguments = function[1], string(encoded)
			calls = append(calls, call)
			ordered = append(ordered, ResponseBlock{"type": "tool_call", "id": call.ID, "name": call.Function.Name, "arguments": call.Function.Arguments})
		}
		cursor = span[1]
	}
	if len(calls) == 0 {
		return message
	}
	if tail := source[cursor:]; tail != "" {
		ordered = append(ordered, ResponseBlock{"type": "text", "text": tail})
	}
	message.ToolCalls = calls
	if !inContent {
		// The original adapter keeps reasoning intact for provider replay and
		// appends the recovered call after its streamed thinking/text blocks.
		for _, call := range calls {
			message.Blocks = append(message.Blocks, ResponseBlock{"type": "tool_call", "id": call.ID, "name": call.Function.Name, "arguments": call.Function.Arguments})
		}
		return message
	}
	message.Content = strings.TrimSpace(qwenToolBlock.ReplaceAllString(source, ""))
	first, last := -1, -1
	for i, block := range ordered {
		if block["type"] == "text" {
			if first < 0 {
				first = i
			}
			last = i
		}
	}
	if first >= 0 {
		ordered[first]["text"] = strings.TrimLeftFunc(fmt.Sprint(ordered[first]["text"]), unicode.IsSpace)
		ordered[last]["text"] = strings.TrimRightFunc(fmt.Sprint(ordered[last]["text"]), unicode.IsSpace)
	}
	clean := ordered[:0]
	for _, block := range ordered {
		if block["type"] != "text" || block["text"] != "" {
			clean = append(clean, block)
		}
	}
	// Keep thinking blocks while replacing only the original text/tool region,
	// as the existing response-patch + loop presentation reducer does.
	var blocks []ResponseBlock
	inserted := false
	for _, block := range message.Blocks {
		if block["type"] == "text" || block["type"] == "tool_call" {
			if !inserted {
				blocks = append(blocks, clean...)
				inserted = true
			}
			continue
		}
		blocks = append(blocks, block)
	}
	if !inserted {
		blocks = append(blocks, clean...)
	}
	message.Blocks = blocks
	return message
}

func qwenParameterValue(name, value string) any {
	switch name {
	case "edits", "env", "questions", "tags":
		var decoded any
		decoder := json.NewDecoder(strings.NewReader(value))
		decoder.UseNumber()
		if json.Valid([]byte(value)) && decoder.Decode(&decoded) == nil {
			switch decoded.(type) {
			case []any, map[string]any:
				return decoded
			}
		}
	}
	return value
}
