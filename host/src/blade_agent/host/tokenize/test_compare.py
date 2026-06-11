"""对比本地 tokenize 和远端模型代理的 token 计数差异。

用法: python host/src/blade_agent/host/tokenize/test_compare.py
"""

from __future__ import annotations

import itertools
import json
from pathlib import Path
from typing import Any

import requests

LOCAL_URL = "http://localhost:8020/api/sessions/tokenize/messages"
REMOTE_URL = "http://localhost:8081/v1/chat/completions"

# ---------- 数据准备 ----------

_test_data_path = Path(__file__).resolve().parent / "test_data.json"
_data: dict[str, Any] = json.loads(_test_data_path.read_text(encoding="utf-8"))
ALL_MESSAGES: list[dict] = _data["messages"]
ALL_TOOLS: list[dict] = _data["tools"]
MODEL: str = _data["model"]


def _call_local(messages: list[dict], tools: list[dict] | None) -> dict:
    """调用本地 tokenize/messages 接口。"""
    body: dict[str, Any] = {"messages": messages, "model": MODEL}
    if tools:
        body["tools"] = tools
    resp = requests.post(LOCAL_URL, json=body, timeout=30)
    resp.raise_for_status()
    return resp.json()


def _call_remote(messages: list[dict], tools: list[dict] | None) -> dict:
    """调用远端模型代理，获取 usage.prompt_tokens。"""
    body: dict[str, Any] = {
        "messages": messages,
        "model": MODEL,
        "stream": False,
        "stream_options": {"include_usage": True},
        "max_tokens": 1,  # 尽量少生成，只要 usage
    }
    if tools:
        body["tools"] = tools
    resp = requests.post(REMOTE_URL, json=body, timeout=60)
    resp.raise_for_status()
    data = resp.json()
    return data.get("usage", {})


def _tool_name(tool: dict) -> str:
    return tool.get("function", {}).get("name", "?")


# ---------- 单轮对比 ----------


def compare_once(
    label: str,
    messages: list[dict],
    tools: list[dict] | None,
) -> dict:
    local = _call_local(messages, tools)
    remote = _call_remote(messages, tools)

    local_total = (
        local.get("prompt_tokens", {}).get("total", 0)
        if isinstance(local.get("prompt_tokens"), dict)
        else local.get("prompt_tokens", 0)
    )
    remote_total = remote.get("prompt_tokens", 0)
    diff = local_total - remote_total

    result = {
        "label": label,
        "tools": [_tool_name(t) for t in tools] if tools else [],
        "tools_count": len(tools) if tools else 0,
        "local_tokens": local_total,
        "remote_tokens": remote_total,
        "diff": diff,
    }

    sign = "+" if diff > 0 else ""
    print(f"  [{label}] local={local_total}, remote={remote_total}, diff={sign}{diff}  tools={result['tools_count']}")
    return result


# ---------- Prompt 渲染对比（辅助分析） ----------


def dump_local_prompt(messages: list[dict], tools: list[dict] | None, filename: str):
    """把本地渲染的 prompt 写到文件，方便 diff。"""
    local = _call_local(messages, tools)
    prompt = local.get("prompt", "")
    with open(filename, "w", encoding="utf-8") as f:
        f.write(prompt)
    print(f"  本地 prompt 已写入 {filename} ({len(prompt)} chars)")


# ---------- 主测试 ----------


def main():
    results: list[dict] = []

    print("=" * 70)
    print("1. 全量 tools 对比")
    print("=" * 70)
    r = compare_once("all_tools", ALL_MESSAGES, ALL_TOOLS)
    results.append(r)

    print()
    print("=" * 70)
    print("2. 无 tools 对比")
    print("=" * 70)
    r = compare_once("no_tools", ALL_MESSAGES, None)
    results.append(r)

    print()
    print("=" * 70)
    print("3. 逐个 tool 对比（每次只带 1 个 tool）")
    print("=" * 70)
    for tool in ALL_TOOLS:
        name = _tool_name(tool)
        r = compare_once(f"single_{name}", ALL_MESSAGES, [tool])
        results.append(r)

    print()
    print("=" * 70)
    print("4. 累加 tools 对比（逐步增加 tool 数量）")
    print("=" * 70)
    for i in range(1, len(ALL_TOOLS) + 1):
        subset = ALL_TOOLS[:i]
        r = compare_once(f"first_{i}_tools", ALL_MESSAGES, subset)
        results.append(r)

    print()
    print("=" * 70)
    print("5. 随机组合对比（2-tool 组合，最多取 10 组）")
    print("=" * 70)
    combos = list(itertools.combinations(range(len(ALL_TOOLS)), 2))[:10]
    for combo in combos:
        subset = [ALL_TOOLS[i] for i in combo]
        label = f"combo_{'_'.join(str(i) for i in combo)}"
        r = compare_once(label, ALL_MESSAGES, subset)
        results.append(r)

    # ---------- 汇总分析 ----------
    print()
    print("=" * 70)
    print("汇总分析")
    print("=" * 70)

    diffs = [r["diff"] for r in results]
    print(f"  diff 范围: [{min(diffs)}, {max(diffs)}]")
    print(f"  diff=0 的场景: {sum(1 for d in diffs if d == 0)}/{len(diffs)}")

    # 无 tools 时的 diff 作为 baseline
    no_tools_diff = next((r["diff"] for r in results if r["label"] == "no_tools"), None)
    print(f"  无 tools 时 diff (baseline): {no_tools_diff}")

    # 单 tool 差异
    print()
    print("  单 tool 差异明细:")
    for r in results:
        if r["label"].startswith("single_"):
            tool_name = r["label"].replace("single_", "")
            extra = r["diff"] - (no_tools_diff or 0)
            print(f"    {tool_name}: diff={r['diff']}, 相对 baseline 多出 {extra}")

    # 导出 prompt 用于手动 diff
    print()
    print("=" * 70)
    print("导出本地渲染 prompt (用于手动对比)")
    print("=" * 70)
    dump_local_prompt(ALL_MESSAGES, ALL_TOOLS, "/tmp/prompt_with_tools.txt")
    dump_local_prompt(ALL_MESSAGES, None, "/tmp/prompt_no_tools.txt")

    # 导出 tojson 渲染结果
    print()
    print("=" * 70)
    print("tojson 渲染对比（排查 JSON 序列化差异）")
    print("=" * 70)
    from jinja2.sandbox import ImmutableSandboxedEnvironment

    env = ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
    json_policy = dict(env.policies.get("json.dumps_kwargs", {}))
    json_policy["ensure_ascii"] = False
    env.policies["json.dumps_kwargs"] = json_policy

    for tool in ALL_TOOLS[:3]:
        name = _tool_name(tool)
        tpl = env.from_string("{{ tool | tojson }}")
        rendered = tpl.render(tool=tool)
        canonical = json.dumps(tool, ensure_ascii=False, separators=(",", ": "))
        if rendered != canonical:
            print(f"  [{name}] tojson vs json.dumps 不一致!")
            # 找出差异位置
            for i, (a, b) in enumerate(zip(rendered, canonical)):
                if a != b:
                    print(
                        f"    首个差异在位置 {i}: tojson='{rendered[max(0,i-20):i+20]}' vs json.dumps='{canonical[max(0,i-20):i+20]}'"
                    )
                    break
            if len(rendered) != len(canonical):
                print(f"    长度不同: tojson={len(rendered)}, json.dumps={len(canonical)}")
        else:
            print(f"  [{name}] tojson 与 json.dumps 一致")

        # 也输出原始渲染看看
        print(f"    tojson 前100字符: {rendered[:100]}")
        print()


if __name__ == "__main__":
    main()
