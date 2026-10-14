package projections

import "strings"

// defaultToolDisplayNames is the stable part of the Python ToolRegistry that
// the transitional Go process can resolve without reaching across the
// process boundary.  Newer history rows persist their display_name, so this
// table is only the compatibility fallback for old rows and synthetic calls.
// Keep the values in sync with host/tool_host/* ToolSpec declarations.
var defaultToolDisplayNames = map[string]string{
	"AskUserQuestion":         "向用户提问",
	"Agent":                   "派生子智能体",
	"Bash":                    "执行命令",
	"BgBash":                  "后台执行命令",
	"CD":                      "永久切换工作目录",
	"Edit":                    "编辑文件",
	"ExitPlanMode":            "退出规划模式",
	"Grep":                    "搜索文本",
	"Ls":                      "列出目录",
	"Read":                    "读取文件",
	"ReadSkill":               "读取技能",
	"RenderHtml":              "渲染 HTML",
	"WebFetch":                "网页读取",
	"WebSearch":               "网络搜索",
	"Write":                   "写入文件",
	"submit_result":           "提交结果",
	"headless:submit_result":  "提交结果",
	"headless__submit_result": "提交结果",
	"update_plan":             "更新任务进度",
	"platform_inspect":        "查看平台能力",
	"platform_run":            "使用平台能力",
	"lazy_tool_search":        "查找可用工具",
	"lazy_tool_list":          "查看可用工具",
	"lazy_tool_inspect":       "查看工具参数",
	"lazy_tool_run":           "使用工具",
	"platform:inspect":        "查看平台能力",
	"lazy:search":             "查找可用工具",
	"lazy:list":               "查看可用工具",
	"lazy:inspect":            "查看工具参数",
	"lazy:run":                "使用工具",
	"platform:run":            "使用平台能力",
	"workflow:run":            "运行固定流程",
	"workflow__run":           "运行固定流程",
	// Runtime spellings for registered providers.  Keep these explicit: an
	// unknown tool under a known provider must still use Python's plain-name
	// fallback rather than borrowing an unrelated tool's label.
	"bash:Bash":               "执行命令",
	"bash:BgBash":             "后台执行命令",
	"builtin:AskUserQuestion": "向用户提问",
	"builtin:ExitPlanMode":    "退出规划模式",
	"builtin:RenderHtml":      "渲染 HTML",
	"builtin:update_plan":     "更新任务进度",
	"file_ops:Read":           "读取文件",
	"file_ops:Write":          "写入文件",
	"file_ops:Edit":           "编辑文件",
	"file_ops:Ls":             "列出目录",
	"file_ops:Grep":           "搜索文本",
	"fork:Agent":              "派生子智能体",
	"search:WebSearch":        "网络搜索",
	"skill:ReadSkill":         "读取技能",
	"webfetch:WebFetch":       "网页读取",
	"workspace:CD":            "永久切换工作目录",
}

// These providers expose a short local name to current LLM requests, but old
// adapters sometimes persisted the sanitized `provider__local` spelling.
// Only recognize providers that are part of the stable registry; an arbitrary
// `custom__tool` must remain
// untouched because Go cannot know its dynamic display label.
var knownToolDisplayProviders = map[string]struct{}{
	"bash":      {},
	"builtin":   {},
	"file_ops":  {},
	"fork":      {},
	"headless":  {},
	"search":    {},
	"skill":     {},
	"webfetch":  {},
	"workflow":  {},
	"workspace": {},
}

// DefaultToolDisplayName mirrors Engine.display_name_for_tool for the stable
// built-in registry and its final unknown-name fallback.  It is deliberately
// deterministic and side-effect free so it is safe to use from every history
// request.  Persisted per-call labels still take precedence in the builder.
func DefaultToolDisplayName(runtimeName string) string {
	if display, ok := defaultToolDisplayNames[runtimeName]; ok {
		return display
	}
	if provider, local, namespaced := strings.Cut(runtimeName, "__"); namespaced {
		if _, known := knownToolDisplayProviders[provider]; known {
			// Resolve only an explicitly listed local tool. Unknown tools under a
			// known provider still follow the raw-name fallback below.
			if display, ok := defaultToolDisplayNames[provider+":"+local]; ok {
				return display
			}
		}
	}
	_, local, namespaced := strings.Cut(runtimeName, ":")
	if !namespaced {
		return runtimeName
	}
	// This is the same final fallback as Python's
	// runtime_name.split(":", 1)[-1].
	return local
}
