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


__all__ = ["create_smoke_ui_card"]
