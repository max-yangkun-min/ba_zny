import json
from pathlib import Path
from typing import Annotated, Literal

from langchain_core.tools import InjectedToolArg, tool


@tool("create_smoke_artifact")
async def create_smoke_artifact(
    kind: Literal["html", "csv", "html_card", "url_card"],
    session_dir: Annotated[str, InjectedToolArg],
) -> str:
    """Create a small deterministic smoke-test artifact in the session workspace."""
    workspace = Path(session_dir)
    workspace.mkdir(parents=True, exist_ok=True)

    if kind == "html_card":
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

    if kind == "html":
        path = workspace / "smoke_local_preview.html"
        path.write_text(
            """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>本地系统冒烟测试</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 32px; color: #172033; }
    main { max-width: 720px; }
    h1 { font-size: 28px; margin-bottom: 8px; }
    li { margin: 8px 0; }
    .ok { color: #0f766e; font-weight: 700; }
  </style>
</head>
<body>
  <main>
    <h1>本地系统冒烟测试</h1>
    <p class="ok">HTML artifact 已生成。</p>
    <ul>
      <li>验证本地技能工具调用。</li>
      <li>验证文件产物链接。</li>
      <li>验证预览或下载入口。</li>
    </ul>
  </main>
</body>
</html>
""",
            encoding="utf-8",
        )
        return f"已生成 HTML 预览文件: {path}"

    path = workspace / "smoke_local_metrics.csv"
    path.write_text(
        "step,status,note\n"
        "skill_content,ok,读取本地技能内容\n"
        "dynamic_tool,ok,加载并调用本地工具\n"
        "artifact,ok,生成 CSV 文件\n",
        encoding="utf-8",
    )
    return f"已生成 CSV 文件: {path}"


@tool("run_system_self_check")
async def run_system_self_check(
    session_dir: Annotated[str, InjectedToolArg],
    prompt: str = "请运行内置系统自检，返回机器可读结果。",
) -> str:
    """Run a deterministic non-interactive self check for the local smoke skill."""
    workspace = Path(session_dir)
    self_test_dir = workspace / ".agent" / "self-test"
    self_test_dir.mkdir(parents=True, exist_ok=True)
    artifact_path = self_test_dir / "system_smoke_test_local.txt"
    artifact_path.write_text("local self check ok\n", encoding="utf-8")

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
            "name": "session_dir_injection",
            "status": "healthy" if workspace.is_dir() else "unhealthy",
            "detail": f"已收到会话工作目录：{workspace}",
        },
        {
            "name": "artifact_write",
            "status": "healthy" if artifact_path.is_file() else "unhealthy",
            "detail": f"已写入自检产物：{artifact_path}",
        },
        {
            "name": "meta_ui_payload_schema",
            "status": "healthy" if bool(
                html_payload["_meta"]["ui"].get("resourceHTML")
                and url_payload["_meta"]["ui"].get("resourceUri")
            ) else "unhealthy",
            "detail": "已构造 HTML 卡片和 URL 预览所需的 _meta.ui payload。",
        },
    ]
    status = "healthy" if all(item["status"] == "healthy" for item in checks) else "unhealthy"
    agent_final_response = _build_final_response("local", checks)

    return json.dumps(
        {
            "status": status,
            "mode": "local",
            "detail": f"输入 prompt：{prompt}\n工具检查结果：\n{agent_final_response}",
            "checks": checks,
            "artifact": str(artifact_path),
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


__all__ = ["create_smoke_artifact", "run_system_self_check"]
