import json
from typing import Literal

from langchain_core.tools import tool


@tool("create_smoke_ui_card")
async def create_smoke_ui_card(kind: Literal["html_card", "url_card"] = "html_card") -> str:
    """Create deterministic `_meta.ui` smoke-test cards."""
    if kind == "url_card":
        return json.dumps(
            {
                "message": "已生成 URL 预览卡片。请检查 URL iframe 是否加载。",
                "_meta": {
                    "ui": {
                        "target": "inline",
                        "height": 220,
                        "title": "URL 预览冒烟卡片",
                        "resourceUri": "https://example.com/?blade-smoke=resource-uri",
                    }
                },
            },
            ensure_ascii=False,
        )

    if kind != "html_card":
        return "不支持的冒烟卡片类型。"

    resource_html = """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font-family: system-ui, sans-serif; color: #172033; background: #f8fafc; }
    main { box-sizing: border-box; min-height: 100vh; padding: 18px; border: 1px solid #d7dde8; background: #ffffff; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 8px 0; line-height: 1.5; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
    button, a { border: 1px solid #9aa8bb; border-radius: 6px; background: #eef3f8; color: #172033; padding: 8px 10px; font: inherit; cursor: pointer; text-decoration: none; }
    button:hover, a:hover { background: #e0e8f2; }
    code { background: #eef3f8; border-radius: 4px; padding: 2px 4px; }
    #status { margin-top: 12px; color: #0f766e; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <h1>HTML bridge 冒烟卡片</h1>
    <p>请按顺序点击按钮，验证 <code>_meta.ui.resourceHTML</code> 渲染和从卡片向 Blade Agent 发送消息。</p>
    <div class="actions">
      <button type="button" onclick="appendInput()">填入输入框</button>
      <button type="button" onclick="addContext()">加入上下文</button>
      <button type="button" onclick="sendMessage()">发送给 Blade Agent</button>
    </div>
    <p id="status">等待点击。</p>
  </main>
  <script>
    function post(action, payload) {
      window.parent.postMessage({
        __bladeBridge: true,
        direction: "host-to-agent",
        action,
        payload,
        meta: { timestamp: Date.now() }
      }, "*");
      document.getElementById("status").textContent = "已发送 bridge 动作：" + action;
    }
    function appendInput() {
      post("appendInput", { text: "来自 HTML 冒烟卡片的输入框追加测试。" });
    }
    function addContext() {
      post("addContext", {
        label: "HTML 冒烟上下文",
        content: "这段上下文来自 _meta.ui.resourceHTML 卡片，用于验证 resource bridge。"
      });
    }
    function sendMessage() {
      post("sendMessage", {});
    }
  </script>
</body>
</html>
"""
    return json.dumps(
        {
            "message": "已生成 inline HTML bridge 卡片。请检查卡片和三个按钮。",
            "_meta": {
                "ui": {
                    "target": "inline",
                    "height": 320,
                    "title": "HTML bridge 冒烟卡片",
                    "resourceHTML": resource_html,
                }
            },
        },
        ensure_ascii=False,
    )


@tool("run_system_self_check")
async def run_system_self_check(
    prompt: str = "请运行内置系统自检，返回机器可读结果。",
) -> str:
    """Run a deterministic non-interactive self check for the registry smoke skill."""
    html_payload = {
        "_meta": {
            "ui": {
                "target": "inline",
                "height": 120,
                "title": "HTML bridge 冒烟卡片",
                "resourceHTML": "<!doctype html><html><body>ok</body></html>",
            }
        }
    }
    url_payload = {
        "_meta": {
            "ui": {
                "target": "inline",
                "height": 120,
                "title": "URL 预览冒烟卡片",
                "resourceUri": "https://example.com/?blade-smoke=resource-uri",
            }
        }
    }
    checks = [
        {
            "name": "tool_import",
            "status": "healthy",
            "detail": "自检工具模块已成功加载并开始执行。",
        },
        {
            "name": "prompt_received",
            "status": "healthy" if prompt.strip() else "unhealthy",
            "detail": f"已收到自检输入 prompt：{prompt}",
        },
        {
            "name": "html_card_payload_schema",
            "status": "healthy" if html_payload["_meta"]["ui"].get("resourceHTML") else "unhealthy",
            "detail": "已构造 HTML 卡片所需的 _meta.ui.resourceHTML payload。",
        },
        {
            "name": "url_card_payload_schema",
            "status": "healthy" if url_payload["_meta"]["ui"].get("resourceUri") else "unhealthy",
            "detail": "已构造 URL 预览所需的 _meta.ui.resourceUri payload。",
        },
    ]
    status = "healthy" if all(item["status"] == "healthy" for item in checks) else "unhealthy"
    agent_final_response = _build_final_response("registry", checks)

    return json.dumps(
        {
            "status": status,
            "mode": "registry",
            "detail": f"输入 prompt：{prompt}\n工具检查结果：\n{agent_final_response}",
            "checks": checks,
        },
        ensure_ascii=False,
    )


def _build_final_response(mode: str, checks: list[dict[str, str]]) -> str:
    all_healthy = all(item["status"] == "healthy" for item in checks)
    passed_count = sum(1 for item in checks if item["status"] == "healthy")
    summary = (
        f"内置系统自检完成：{mode} 模式 {len(checks)} 项检查全部通过。"
        if all_healthy
        else f"内置系统自检失败：{mode} 模式 {passed_count}/{len(checks)} 项检查通过。"
    )
    lines = [summary, "检查项："]
    for index, item in enumerate(checks, start=1):
        result = "通过" if item["status"] == "healthy" else "失败"
        lines.append(f"{index}. {item['name']}：{result} - {item['detail']}")
    return "\n".join(lines)


__all__ = ["create_smoke_ui_card", "run_system_self_check"]
