package tools

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

const htmlTailwindScript = `<script src="/tailwindcss.js"></script>`

// RenderHtml is a pure formatter. ToolNames controls availability, as for the
// other local builtins; rendering must not depend on the Python callback.
func renderHTML(args map[string]any) loop.ToolResult {
	html, ok := args["html"].(string)
	if !ok || trimHTMLSpace(html) == "" {
		return htmlRenderError("html 参数必填")
	}
	// The Python limit counts UTF-8 bytes before trimming or injecting Tailwind.
	if len(html) > 200*1024 {
		return htmlRenderError("html 不能超过 200KB")
	}
	target := "inline"
	if value, ok := args["target"].(string); ok {
		if value = trimHTMLSpace(value); value != "" {
			target = value
		}
	} else if !htmlFalsy(args["target"]) {
		return htmlRenderError("target 必须是 inline 或 preview")
	}
	if target != "inline" && target != "preview" {
		return htmlRenderError("target 必须是 inline 或 preview")
	}
	height, message := htmlHeight(args["height"])
	if message != "" {
		return htmlRenderError(message)
	}
	ui := map[string]any{"resourceHTML": injectHTMLTailwind(trimHTMLSpace(html)), "target": target, "height": height}
	if title, ok := args["title"].(string); ok && trimHTMLSpace(title) != "" {
		ui["title"] = trimHTMLSpace(title)
	}
	output, _ := json.Marshal(map[string]any{"message": "已渲染 HTML。", "_meta": map[string]any{"ui": ui}})
	return loop.ToolResult{Output: string(output)}
}

func htmlRenderError(message string) loop.ToolResult {
	output, _ := json.Marshal(map[string]string{"error": message})
	return loop.ToolResult{Output: string(output), IsError: true}
}

func trimHTMLSpace(value string) string {
	return strings.TrimFunc(value, func(r rune) bool { return unicode.IsSpace(r) || r >= '\x1c' && r <= '\x1f' })
}

func htmlFalsy(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case bool:
		return !v
	case float64:
		return v == 0
	case int:
		return v == 0
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

var htmlInteger = regexp.MustCompile(`^[+-]?[0-9]+(?:_[0-9]+)*$`)

func htmlHeight(value any) (int, string) {
	var number float64
	switch v := value.(type) {
	case nil:
		return 360, ""
	case string:
		if v == "" {
			return 360, ""
		}
		// Python int accepts Unicode decimal digits and digit separators.
		v = strings.Map(func(r rune) rune {
			for _, span := range unicode.Digit.R16 {
				if uint32(r) >= uint32(span.Lo) && uint32(r) <= uint32(span.Hi) && (uint32(r)-uint32(span.Lo))%uint32(span.Stride) == 0 {
					return '0' + (r-rune(span.Lo))/rune(span.Stride)%10
				}
			}
			for _, span := range unicode.Digit.R32 {
				if uint32(r) >= span.Lo && uint32(r) <= span.Hi && (uint32(r)-span.Lo)%span.Stride == 0 {
					return '0' + (r-rune(span.Lo))/rune(span.Stride)%10
				}
			}
			return r
		}, strings.TrimSpace(v))
		if !htmlInteger.MatchString(v) {
			return 0, "height 必须是整数"
		}
		// Overflow remains above/below the allowed range, as with Python ints.
		number, _ = strconv.ParseFloat(strings.ReplaceAll(v, "_", ""), 64)
	case float64:
		number = math.Trunc(v)
	case int:
		number = float64(v)
	case bool:
		if v {
			number = 1
		}
	default:
		return 0, "height 必须是整数"
	}
	if number < 120 {
		return 0, "height 必须大于等于 120"
	}
	if number > 800 {
		return 0, "height 必须小于等于 800"
	}
	return int(number), ""
}

func injectHTMLTailwind(html string) string {
	if strings.Contains(html, htmlTailwindScript) {
		return html
	}
	// Keep the old substring injection (including <header>), not an HTML
	// parser/sanitizer. Python lower expands U+0130, and slices by characters.
	lower := strings.ToLower(strings.ReplaceAll(html, "İ", "i\u0307"))
	if start := strings.Index(lower, "<head"); start >= 0 {
		if end := strings.IndexByte(lower[start:], '>'); end >= 0 {
			index := utf8.RuneCountInString(lower[:start+end+1])
			runes := []rune(html)
			index = min(index, len(runes))
			return string(runes[:index]) + "\n" + htmlTailwindScript + "\n" + string(runes[index:])
		}
	}
	return "<!doctype html>\n" +
		"<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n" +
		"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
		htmlTailwindScript + "\n</head>\n<body class=\"bg-white text-slate-900\">\n" +
		html + "\n</body>\n</html>"
}
