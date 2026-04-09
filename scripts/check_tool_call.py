#!/usr/bin/env python3
"""检测 LLM 的 tool call 返回是否为合法 JSON。"""

import json
import ssl
import sys
import urllib.request

# ── 配置 ──────────────────────────────────────────────────
# TODO: 替换为实际的私有化部署地址和模型
MODEL_ID = "minimax/minimax-m2.5"
API_KEY = "sk-xxx"
BASE_URL = "https://openrouter.ai/api/v1"
# ──────────────────────────────────────────────────────────

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "AskUserQuestion",
            "description": "Ask the user 1-4 questions and pause execution.",
            "parameters": {
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": {"type": "string"},
                                "options": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string"},
                                            "description": {"type": "string"},
                                        },
                                        "required": ["label", "description"],
                                    },
                                },
                            },
                            "required": ["question", "options"],
                        },
                    }
                },
                "required": ["questions"],
            },
        },
    },
]

payload = json.dumps({
    "model": MODEL_ID,
    "messages": [{"role": "user", "content": "Use the AskUserQuestion tool to ask which task: invoice sorting, data analysis, or report generation."}],
    "tools": TOOLS,
    "tool_choice": {"type": "function", "function": {"name": "AskUserQuestion"}},
    "temperature": 0,
}).encode()

headers = {"Content-Type": "application/json", "Authorization": f"Bearer {API_KEY}"}
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

req = urllib.request.Request(f"{BASE_URL.rstrip('/')}/chat/completions", data=payload, headers=headers)
with urllib.request.urlopen(req, context=ctx, timeout=60) as resp:
    data = json.loads(resp.read())

tool_calls = data["choices"][0]["message"].get("tool_calls") or []
if not tool_calls:
    print("模型未返回 tool call")
    sys.exit(1)

for tc in tool_calls:
    name = tc["function"]["name"]
    raw = tc["function"]["arguments"]
    try:
        json.loads(raw)
        print(f"{name}: JSON 合法 ✓")
    except json.JSONDecodeError as e:
        print(f"{name}: JSON 不合法 ✗ — {e}")
        print(f"原始内容: {raw}")
        sys.exit(1)
