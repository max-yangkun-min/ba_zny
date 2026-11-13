package sessionmcp

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "golang.org/x/image/webp"
)

type Presentation struct {
	ServerID    string         `json:"server_id"`
	ToolName    string         `json:"tool_name"`
	DisplayName string         `json:"display_name"`
	UI          map[string]any `json:"ui,omitempty"`
}
type Result struct {
	// AppResponse preserves the sanitized wire result for Web callers only.
	AppResponse  *mcp.CallToolResult `json:"-"`
	ProgramValue json.RawMessage     `json:"program_value,omitempty"`
	Evidence     []Evidence          `json:"evidence,omitempty"`
	Presentation *Presentation       `json:"presentation,omitempty"`
	Output       string              `json:"output"`
	IsError      bool                `json:"is_error"`
	ExtraContent []any               `json:"extra_content,omitempty"`
	Metadata     map[string]any      `json:"metadata,omitempty"`
}

func resultError(text string) Result { return Result{Output: text, IsError: true} }

// NormalizeResult keeps raw MCP metadata and credentials out of model/history.
// Media and UTF-8 text budgets match the former Python provider.
func NormalizeResult(result *mcp.CallToolResult) Result {
	if result == nil {
		return resultError("插件未返回结果")
	}
	const note = "\n[结果已截断]"
	remaining := 20000 - len(note)
	var blocks []map[string]any
	hasText, truncated := false, false
	imageCount, imageSize, imagePixels := 0, 0, 0
	unsupported := map[string]bool{}
	addText := func(text string) {
		separator := ""
		if hasText {
			separator = "\n"
		}
		available := remaining - len(separator)
		if available < 0 {
			available = 0
		}
		chunk := text
		if len(chunk) > available {
			chunk = chunk[:available]
			for !utf8.ValidString(chunk) {
				chunk = chunk[:len(chunk)-1]
			}
			truncated = true
		}
		if chunk != "" {
			blocks = append(blocks, map[string]any{"type": "text", "text": separator + chunk})
			remaining -= len(separator) + len(chunk)
			hasText = true
		}
	}
	for _, content := range result.Content {
		switch item := content.(type) {
		case *mcp.TextContent:
			addText(item.Text)
		case *mcp.ImageContent:
			imageCount++
			imageSize += base64.StdEncoding.EncodedLen(len(item.Data))
			if imageCount > 16 || imageSize > 3000000 {
				return resultError("MCP 工具返回的图片超过数量或 2 MB 上限")
			}
			switch item.MIMEType {
			case "image/png", "image/jpeg", "image/gif", "image/webp":
			default:
				return resultError("MCP 工具返回了不支持的图片类型")
			}
			config, _, err := image.DecodeConfig(bytes.NewReader(item.Data))
			if err != nil || config.Width < 1 || config.Height < 1 {
				return resultError("MCP 工具返回了无效的图片数据")
			}
			pixels := int64(config.Width) * int64(config.Height)
			if pixels > 16000000 || pixels+int64(imagePixels) > 32000000 {
				return resultError("MCP 工具返回的图片像素超过上限")
			}
			imagePixels += int(pixels)
			blocks = append(blocks, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:" + item.MIMEType + ";base64," + base64.StdEncoding.EncodeToString(item.Data)}})
		default:
			encoded, _ := json.Marshal(content)
			var descriptor struct {
				Type string `json:"type"`
			}
			_ = json.Unmarshal(encoded, &descriptor)
			unsupported[descriptor.Type] = true
		}
	}
	if !hasText && result.StructuredContent != nil {
		encoded, err := json.Marshal(result.StructuredContent)
		if err != nil || len(encoded) > 20000 {
			return resultError("MCP 工具返回的结构化结果超过文本上限")
		}
		addText(string(encoded))
	}
	if truncated {
		blocks = append(blocks, map[string]any{"type": "text", "text": note})
	}
	if len(unsupported) > 0 {
		var names []string
		for name := range unsupported {
			names = append(names, name)
		}
		sort.Strings(names)
		blocks = append(blocks, map[string]any{"type": "text", "text": fmt.Sprintf("\n[MCP 内容类型暂不支持：%s]", strings.Join(names, ", "))})
	}
	out := Result{IsError: result.IsError || len(unsupported) > 0}
	if !out.IsError {
		out.Evidence, _ = result.Meta[Namespace+"evidence"].([]Evidence)
	}
	out.Metadata, _ = result.Meta[Namespace+"file_result"].(map[string]any)
	if approval, ok := result.Meta[approvalMeta].(*actiongate.Approval); ok {
		if out.Metadata == nil {
			out.Metadata = map[string]any{}
		}
		out.Metadata["owner_approval"] = map[string]any{"id": approval.ID, "revision": approval.Revision, "state": approval.State}
	}
	if requests, ok := result.Meta[authorizationMeta].([]map[string]any); ok && len(requests) > 0 {
		if out.Metadata == nil {
			out.Metadata = map[string]any{}
		}
		out.Metadata["connector_authorizations"] = requests
	}
	media := false
	for _, block := range blocks {
		if block["type"] != "text" {
			media = true
		}
		if media {
			out.ExtraContent = append(out.ExtraContent, block)
		} else {
			out.Output += block["text"].(string)
		}
	}
	if out.Output == "" {
		if media {
			out.Output = "MCP 工具返回了图片"
		} else {
			out.Output = "MCP 工具未返回文本"
		}
	}
	return out
}

// NormalizeProgramResult keeps full tool data out of the model-facing summary.
func NormalizeProgramResult(remote *mcp.CallToolResult) (Result, error) {
	if remote == nil {
		return Result{}, errors.New("MCP 工具未返回结果")
	}
	if remote.IsError {
		return NormalizeResult(remote), nil
	}
	// Normalize only the model-facing summary and trusted metadata. Applying
	// the ordinary text budget to structured-only replies would lose evidence.
	result := NormalizeResult(&mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "结构化结果已交给程序"}}, Meta: remote.Meta})
	value := remote.StructuredContent
	if value == nil {
		texts := []string{}
		for _, content := range remote.Content {
			if t, ok := content.(*mcp.TextContent); ok {
				texts = append(texts, t.Text)
			}
		}
		text := strings.Join(texts, "\n")
		if json.Unmarshal([]byte(text), &value) != nil {
			value = map[string]any{"content": remote.Content}
		}
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return Result{}, err
	}
	if len(encoded) > 3<<20 {
		return Result{}, errors.New("程序结果超过 3 MiB，请让工具返回沙盒文件引用")
	}
	result.ProgramValue = encoded
	result.Output = "结构化结果已交给程序"
	result.IsError = false
	return result, nil
}
