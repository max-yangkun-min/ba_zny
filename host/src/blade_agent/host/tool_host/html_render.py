"""Optional HTML rendering tool."""

from __future__ import annotations

import json
from typing import Any

from blade_agent.core.runtime.types import ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

HTML_RENDER_TOOL_NAME = "RenderHtml"

_HTML_RENDER_MAX_BYTES = 200 * 1024
_HTML_RENDER_DEFAULT_HEIGHT = 360
_HTML_RENDER_MIN_HEIGHT = 120
_HTML_RENDER_MAX_HEIGHT = 800
_TAILWIND_CDN_SCRIPT = '<script src="/tailwindcss.js"></script>'


def make_html_render_tool_spec() -> ToolSpec:
    return ToolSpec(
        name=HTML_RENDER_TOOL_NAME,
        display_name="渲染 HTML",
        description=(
            "渲染一段业务界面或报告卡片 HTML。页面已内置 Tailwind CSS，"
            "请使用 Tailwind 类名进行样式设计，无需写自定义 CSS。"
            "界面应面向财务、法务、市场、产品经理等业务用户，使用清晰业务语言，"
            "避免 emoji、技术术语和开发者视角文案；卡片圆角不要超过 rounded-lg。"
            "可使用 window.parent.postMessage({__resourceBridge:true, action, payload}, '*') "
            "与 Blade Agent 交互，action 支持 appendInput(payload: {text}), "
            "addContext(payload: {label, content}) 和 sendMessage(payload: {})。"
            "sendMessage 必须由按钮点击等用户激活事件触发。示例 html: "
            "<main class='p-6'><section class='rounded-lg border border-slate-200 p-4'>"
            "<h1 class='text-lg font-semibold text-slate-950'>销售摘要</h1>"
            "<p class='mt-2 text-sm text-slate-600'>本周线索转化率提升 12%。</p>"
            "<button class='mt-4 rounded-md bg-slate-950 px-3 py-2 text-sm font-medium text-white' "
            "onclick=\"window.parent.postMessage({__resourceBridge:true,action:'appendInput',"
            "payload:{text:'请基于销售摘要继续分析。'}}, '*')\">继续分析</button>"
            "</section></main>"
        ),
        parameters={
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": TOOL_INTENT_DESCRIPTION,
                },
                "html": {
                    "type": "string",
                    "description": "要渲染的 HTML 片段或完整文档，最大 200KB。",
                },
                "title": {
                    "type": "string",
                    "description": "可选卡片标题。",
                },
                "target": {
                    "type": "string",
                    "enum": ["inline", "preview"],
                    "default": "inline",
                    "description": "渲染位置，inline 显示在对话内，preview 打开预览面板。",
                },
                "height": {
                    "type": "integer",
                    "minimum": _HTML_RENDER_MIN_HEIGHT,
                    "maximum": _HTML_RENDER_MAX_HEIGHT,
                    "default": _HTML_RENDER_DEFAULT_HEIGHT,
                    "description": "inline iframe 高度，范围 120-800。",
                },
            },
            "required": ["description", "html"],
        },
    )


def render_html(arguments: dict[str, Any]) -> ToolResult:
    html = arguments.get("html")
    if not isinstance(html, str) or not html.strip():
        return _json_error("html 参数必填")
    if len(html.encode("utf-8")) > _HTML_RENDER_MAX_BYTES:
        return _json_error("html 不能超过 200KB")

    target = str(arguments.get("target") or "inline").strip() or "inline"
    if target not in {"inline", "preview"}:
        return _json_error("target 必须是 inline 或 preview")

    try:
        height = _coerce_html_height(arguments.get("height"))
    except ValueError as exc:
        return _json_error(str(exc))

    title = arguments.get("title")
    ui: dict[str, Any] = {
        "resourceHTML": _inject_tailwind(html.strip()),
        "target": target,
        "height": height,
    }
    if isinstance(title, str) and title.strip():
        ui["title"] = title.strip()

    payload = {
        "message": "已渲染 HTML。",
        "_meta": {"ui": ui},
    }
    return ToolResult(output=json.dumps(payload, ensure_ascii=False))


def disabled_html_render_tool_result() -> ToolResult:
    return _json_error("RenderHtml 工具未启用")


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _coerce_html_height(value: Any) -> int:
    height = _coerce_int(
        value,
        name="height",
        default=_HTML_RENDER_DEFAULT_HEIGHT,
        minimum=_HTML_RENDER_MIN_HEIGHT,
    )
    if height > _HTML_RENDER_MAX_HEIGHT:
        raise ValueError(f"height 必须小于等于 {_HTML_RENDER_MAX_HEIGHT}")
    return height


def _coerce_int(
    value: Any,
    *,
    name: str,
    default: int,
    minimum: int = 0,
) -> int:
    if value in (None, ""):
        result = default
    else:
        try:
            result = int(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{name} 必须是整数") from exc
    if result < minimum:
        raise ValueError(f"{name} 必须大于等于 {minimum}")
    return result


def _inject_tailwind(html: str) -> str:
    if _TAILWIND_CDN_SCRIPT in html:
        return html

    lower_html = html.lower()
    head_index = lower_html.find("<head")
    if head_index >= 0:
        head_end = lower_html.find(">", head_index)
        if head_end >= 0:
            return f"{html[:head_end + 1]}\n{_TAILWIND_CDN_SCRIPT}\n{html[head_end + 1:]}"

    return (
        "<!doctype html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        f"{_TAILWIND_CDN_SCRIPT}\n"
        "</head>\n"
        '<body class="bg-white text-slate-900">\n'
        f"{html}\n"
        "</body>\n"
        "</html>"
    )
