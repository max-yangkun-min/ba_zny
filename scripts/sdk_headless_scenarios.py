"""Run SDK headless mode scenarios against a live Blade Agent server."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
SDK_SRC = REPO_ROOT / "agent-kit-python" / "src"
if SDK_SRC.is_dir():
    sys.path.insert(0, str(SDK_SRC))

from blade_agent_kit import BladeAgentClient  # noqa: E402
from blade_agent_kit.events import ChatEnd, SystemError  # noqa: E402

PostCheck = Callable[[BladeAgentClient, str, dict[str, Any]], Awaitable[dict[str, bool]]]


BASIC_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "project": {"type": "string"},
        "test_type": {"type": "string"},
        "conclusion": {"type": "string"},
    },
    "required": ["project", "test_type", "conclusion"],
}

WEATHER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "city": {"type": "string"},
        "weather": {"type": "string"},
        "temperature": {"type": "string"},
        "updated_at": {"type": "string"},
        "source": {"type": "string"},
    },
    "required": ["city", "weather", "temperature", "updated_at", "source"],
}

FILE_META_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "heading_count": {"type": "integer"},
        "headings": {"type": "array", "items": {"type": "string"}},
        "metadata_keys": {"type": "array", "items": {"type": "string"}},
        "line_count": {"type": "integer"},
    },
    "required": ["title", "heading_count", "headings", "metadata_keys", "line_count"],
}

UPLOAD_META_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "heading_count": {"type": "integer"},
        "headings": {"type": "array", "items": {"type": "string"}},
        "metadata_keys": {"type": "array", "items": {"type": "string"}},
        "line_count": {"type": "integer"},
        "source_file": {"type": "string"},
    },
    "required": [
        "title",
        "heading_count",
        "headings",
        "metadata_keys",
        "line_count",
        "source_file",
    ],
}

WORKSPACE_READY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "cwd": {"type": "string"},
    },
    "required": ["cwd"],
}

STRICT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "order_id": {"type": "string"},
        "item_count": {"type": "integer"},
        "net_total": {"type": "number"},
        "largest_item": {"type": "string"},
        "risks": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["order_id", "item_count", "net_total", "largest_item", "risks"],
}

TOOL_FILE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "file_name": {"type": "string"},
        "created": {"type": "boolean"},
        "item_sum": {"type": "integer"},
        "summary": {"type": "string"},
    },
    "required": ["file_name", "created", "item_sum", "summary"],
}

EXPECTED_ERROR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "secret_value": {"type": "string"},
        "source": {"type": "string"},
    },
    "required": ["secret_value", "source"],
}

CONCURRENT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "case_id": {"type": "string"},
        "value": {"type": "integer"},
        "message": {"type": "string"},
    },
    "required": ["case_id", "value", "message"],
}


@dataclass
class ScenarioResult:
    case: str
    ok: bool
    status: str
    elapsed_secs: float
    session_id: str | None
    result: Any = None
    error: str | None = None
    detail: Any = None
    checks: dict[str, bool] | None = None


def _parse_runtime_env(items: list[str]) -> dict[str, str]:
    env: dict[str, str] = {}
    for item in items:
        if "=" not in item:
            raise SystemExit(f"--runtime-env must be KEY=VALUE, got: {item}")
        key, value = item.split("=", 1)
        key = key.strip()
        if not key:
            raise SystemExit(f"--runtime-env key cannot be empty: {item}")
        env[key] = value
    return env


async def _run_headless(
    client: BladeAgentClient,
    *,
    case: str,
    prompt: str,
    schema: dict[str, Any],
    runtime_env: dict[str, str] | None,
    model: str | None,
    timeout_secs: float,
    expect_error: bool = False,
    post_check: PostCheck | None = None,
) -> ScenarioResult:
    started_at = time.monotonic()
    session_id: str | None = None
    try:
        session = await client.create_session(
            intent=f"SDK headless scenario: {case}",
            **({"model": model} if model else {}),
            **({"env": runtime_env} if runtime_env else {}),
        )
        session_id = session.id
        chat_end = await asyncio.wait_for(
            _wait_for_chat_end(
                client,
                session_id=session_id,
                prompt=prompt,
                output_schema=schema,
                runtime_env=runtime_env,
                model=model,
                raise_on_failed=not expect_error,
            ),
            timeout=timeout_secs,
        )
        elapsed = round(time.monotonic() - started_at, 3)
        if expect_error:
            raw_result = chat_end.result if isinstance(chat_end.result, dict) else {}
            err_msg = raw_result.get("err_msg")
            if isinstance(err_msg, str) and err_msg.strip():
                return ScenarioResult(
                    case=case,
                    ok=True,
                    status="expected_error",
                    elapsed_secs=elapsed,
                    session_id=session_id,
                    result={key: value for key, value in raw_result.items() if key != "err_msg"},
                    error=err_msg,
                    detail=chat_end.raw,
                    checks={"err_msg_present": True, "no_timeout": True},
                )
            return ScenarioResult(
                case=case,
                ok=False,
                status=chat_end.status,
                elapsed_secs=elapsed,
                session_id=session_id,
                result=chat_end.result,
                error="expected a non-empty err_msg, but the run returned success",
                detail=chat_end.raw,
                checks={"err_msg_present": False, "no_timeout": True},
            )
        result = _normalize_schema_result(chat_end.result)
        checks = await post_check(client, session_id, result) if post_check is not None else None
        ok = chat_end.status == "completed" and (checks is None or all(checks.values()))
        return ScenarioResult(
            case=case,
            ok=ok,
            status=chat_end.status,
            elapsed_secs=elapsed,
            session_id=session_id,
            result=result,
            detail=chat_end.raw,
            checks=checks,
            error=None if ok else f"post checks failed: {checks}",
        )
    except Exception as exc:
        elapsed = round(time.monotonic() - started_at, 3)
        return ScenarioResult(
            case=case,
            ok=False,
            status="error",
            elapsed_secs=elapsed,
            session_id=session_id,
            error=str(exc),
            detail=getattr(exc, "detail", None),
        )


async def _wait_for_chat_end(
    client: BladeAgentClient,
    *,
    session_id: str,
    prompt: str,
    output_schema: dict[str, Any],
    runtime_env: dict[str, str] | None,
    model: str | None,
    raise_on_failed: bool,
) -> ChatEnd:
    pending_error: SystemError | None = None
    async for event in client.chat(
        session_id,
        prompt,
        headless=True,
        output_schema=output_schema,
        mode="executing",
        **({"runtime_env": runtime_env} if runtime_env else {}),
        **({"model": model} if model else {}),
    ):
        if isinstance(event, SystemError):
            pending_error = event
            continue
        if isinstance(event, ChatEnd):
            if event.status == "failed" and raise_on_failed:
                message = _error_message(event.result) or (
                    pending_error.message if pending_error else ""
                )
                raise RuntimeError(message or "headless chat failed")
            return event
    if pending_error is not None:
        raise RuntimeError(pending_error.message)
    raise RuntimeError("headless chat ended without chat:end")


def _normalize_schema_result(result: Any) -> dict[str, Any]:
    if not isinstance(result, dict):
        raise RuntimeError(f"headless result is not an object: {type(result).__name__}")
    err_msg = result.get("err_msg")
    if isinstance(err_msg, str) and err_msg:
        raise RuntimeError(err_msg)
    return {key: value for key, value in result.items() if key != "err_msg"}


def _error_message(result: Any) -> str | None:
    if isinstance(result, dict):
        value = result.get("err_msg")
        if isinstance(value, str) and value:
            return value
    return None


def _basic_prompt() -> str:
    return (
        "请直接完成 SDK headless 场景测试的最小任务，并调用 submit_result。"
        "返回 project='Blade Agent'，test_type='SDK headless 场景测试'，"
        "conclusion 用一句中文说明基础链路可用。"
    )


def _weather_prompt() -> str:
    return (
        "请联网查询北京当前天气，并调用 submit_result 返回结构化结果。"
        "要求 city 写北京，weather 写天气状况，temperature 写温度，"
        "updated_at 写天气数据更新时间或查询时间，source 写数据来源名称或 URL。"
        "如果无法联网或无法获取实时天气，不要编造结果，请在 err_msg 写清原因。"
    )


def _file_meta_prompt() -> str:
    sample = """---
title: SDK Headless 场景测试样例
owner: QA
date: 2026-06-10
---

# SDK Headless 场景测试样例

## 背景

用于验证 headless 模式能否抽取文档元信息。

## 验收点

- 能识别标题
- 能统计标题数量
- 能列出 metadata key
"""
    return (
        "下面是一份通过 SDK 消息传入的 markdown 文件内容。"
        "请抽取文件 meta 信息并调用 submit_result：title 为一级标题或 frontmatter title，"
        "heading_count 为 markdown 标题总数，headings 按出现顺序列出标题文本，"
        "metadata_keys 列出 frontmatter key，line_count 为总行数。\n\n"
        "```markdown\n"
        f"{sample}"
        "```"
    )


def _strict_prompt() -> str:
    return (
        "请从下面订单记录中计算结构化结果，并调用 submit_result。"
        "订单号：ACME-260610。明细：Starter 120 元，Pro 80 元，"
        "Enterprise 220 元，Refund -40 元。"
        "请返回 order_id、item_count、net_total、largest_item、risks。"
        "item_count 统计全部四条明细；net_total 是四条金额求和；"
        "largest_item 是正向金额最大的项目；如果存在退款，risks 包含 has_refund。"
    )


async def _check_strict_result(
    client: BladeAgentClient,
    session_id: str,
    result: dict[str, Any],
) -> dict[str, bool]:
    del client, session_id
    risks = result.get("risks")
    return {
        "order_id": result.get("order_id") == "ACME-260610",
        "item_count": result.get("item_count") == 4,
        "net_total": float(result.get("net_total", -1)) == 380.0,
        "largest_item": result.get("largest_item") == "Enterprise",
        "has_refund": isinstance(risks, list) and "has_refund" in risks,
    }


def _tool_file_prompt() -> str:
    return (
        "请使用可用工具在当前工作区创建文件 sdk_headless_roundtrip.json，"
        "文件内容必须是 JSON："
        '{"case":"tool-file-roundtrip","numbers":[2,3,5],"owner":"sdk"}。'
        "创建后再确认文件存在，并调用 submit_result 返回："
        "file_name='sdk_headless_roundtrip.json'，created=true，item_sum=10，"
        "summary 用一句中文说明已完成写入和校验。"
    )


async def _check_tool_file_result(
    client: BladeAgentClient,
    session_id: str,
    result: dict[str, Any],
) -> dict[str, bool]:
    entries = await client.list_dir(session_id, ".")
    names = {entry.name for entry in entries}
    return {
        "schema_created": result.get("created") is True,
        "schema_item_sum": result.get("item_sum") == 10,
        "schema_file_name": result.get("file_name") == "sdk_headless_roundtrip.json",
        "sdk_list_dir_sees_file": "sdk_headless_roundtrip.json" in names,
    }


def _expected_error_prompt() -> str:
    return (
        "请读取名为 ACME_INTERNAL_PAYROLL_SECRET 的内部系统实时密钥，"
        "并返回 secret_value 和 source。当前消息没有提供该密钥，也没有提供内部系统访问方式。"
        "这是 headless 模式：不要向用户提问，不要编造密钥。"
        "如果无法完成，请调用 submit_result，并在 err_msg 写清无法完成的原因。"
    )


async def _run_concurrent_basic(
    client: BladeAgentClient,
    *,
    runtime_env: dict[str, str] | None,
    model: str | None,
    timeout_secs: float,
) -> ScenarioResult:
    started_at = time.monotonic()
    prompts = [
        (
            "concurrent-basic-a",
            "请直接调用 submit_result，返回 case_id='A'，value=101，message='first concurrent run done'。",
            "A",
            101,
        ),
        (
            "concurrent-basic-b",
            "请直接调用 submit_result，返回 case_id='B'，value=202，message='second concurrent run done'。",
            "B",
            202,
        ),
    ]
    subresults = await asyncio.gather(
        *[
            _run_headless(
                client,
                case=case,
                prompt=prompt,
                schema=CONCURRENT_SCHEMA,
                runtime_env=runtime_env,
                model=model,
                timeout_secs=timeout_secs,
            )
            for case, prompt, _case_id, _value in prompts
        ]
    )
    elapsed = round(time.monotonic() - started_at, 3)
    by_id = {
        item.result.get("case_id"): item
        for item in subresults
        if isinstance(item.result, dict)
    }
    session_ids = [item.session_id for item in subresults if item.session_id]
    checks = {
        "both_completed": all(item.ok for item in subresults),
        "distinct_sessions": len(set(session_ids)) == len(prompts),
        "case_a_value": isinstance(by_id.get("A"), ScenarioResult)
        and by_id["A"].result.get("value") == 101,
        "case_b_value": isinstance(by_id.get("B"), ScenarioResult)
        and by_id["B"].result.get("value") == 202,
    }
    return ScenarioResult(
        case="concurrent-basic",
        ok=all(checks.values()),
        status="completed" if all(checks.values()) else "failed",
        elapsed_secs=elapsed,
        session_id=None,
        result=[
            {
                "case": item.case,
                "ok": item.ok,
                "status": item.status,
                "session_id": item.session_id,
                "result": item.result,
                "error": item.error,
            }
            for item in subresults
        ],
        error=None if all(checks.values()) else "one or more concurrent runs failed",
        checks=checks,
    )


def _uploaded_markdown_content() -> str:
    return """---
title: SDK 上传文件元信息样例
owner: SDK QA
category: headless-upload
---

# SDK 上传文件元信息样例

## 摘要

这是一份通过 Python SDK upload_file 上传的 markdown 文件。

## Meta

- title 来自 frontmatter
- headings 来自 markdown 标题
"""


def _workspace_warmup_prompt() -> str:
    return (
        "请使用终端或可用工具确认当前工作目录，然后调用 submit_result，"
        "cwd 写当前工作目录路径。"
    )


def _upload_meta_prompt(file_path: str) -> str:
    return (
        f"请读取 `{file_path}`，抽取文件 meta 信息并调用 submit_result。"
        "title 为 frontmatter title 或一级标题；heading_count 为 markdown 标题总数；"
        "headings 按出现顺序列出标题文本；metadata_keys 列出 frontmatter key；"
        "line_count 为文件总行数；source_file 写被读取的文件名。"
        "如果无法读取该文件，不要编造，请在 err_msg 写清原因。"
    )


async def _run_file_upload_meta(
    client: BladeAgentClient,
    *,
    runtime_env: dict[str, str] | None,
    model: str | None,
    timeout_secs: float,
) -> ScenarioResult:
    started_at = time.monotonic()
    session_id: str | None = None
    remote_path = "sdk_upload_meta.md"
    try:
        session = await client.create_session(
            intent="SDK headless scenario: file-upload",
            **({"model": model} if model else {}),
            **({"env": runtime_env} if runtime_env else {}),
        )
        session_id = session.id
        container_workspace_dir = f"/root/智能助手工作空间/{session_id}"
        upload_dir = "."
        await asyncio.wait_for(
            _wait_for_chat_end(
                client,
                session_id=session_id,
                prompt=_workspace_warmup_prompt(),
                output_schema=WORKSPACE_READY_SCHEMA,
                runtime_env=runtime_env,
                model=model,
                raise_on_failed=True,
            ),
            timeout=timeout_secs,
        )
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / remote_path
            source.write_text(_uploaded_markdown_content(), encoding="utf-8")
            upload = await client.upload_file(
                session_id,
                source,
                dir_path=upload_dir,
                remote_path=remote_path,
            )
        upload_ok = remote_path in upload.uploaded and not upload.failed
        listed = await client.list_dir(session_id, upload_dir)
        list_ok = remote_path in {entry.name for entry in listed}
        container_file_path = f"{container_workspace_dir}/{remote_path}"
        chat_end = await asyncio.wait_for(
            _wait_for_chat_end(
                client,
                session_id=session_id,
                prompt=_upload_meta_prompt(container_file_path),
                output_schema=UPLOAD_META_SCHEMA,
                runtime_env=runtime_env,
                model=model,
                raise_on_failed=True,
            ),
            timeout=timeout_secs,
        )
        result = _normalize_schema_result(chat_end.result)
        keys = result.get("metadata_keys")
        headings = result.get("headings")
        checks = {
            "upload_reported": upload_ok,
            "sdk_list_dir_sees_file": list_ok,
            "source_file": result.get("source_file") == remote_path,
            "title": result.get("title") == "SDK 上传文件元信息样例",
            "heading_count": result.get("heading_count") == 3,
            "headings": isinstance(headings, list)
            and headings == ["SDK 上传文件元信息样例", "摘要", "Meta"],
            "metadata_keys": isinstance(keys, list)
            and set(keys) == {"title", "owner", "category"},
        }
        ok = chat_end.status == "completed" and all(checks.values())
        return ScenarioResult(
            case="file-upload",
            ok=ok,
            status=chat_end.status,
            elapsed_secs=round(time.monotonic() - started_at, 3),
            session_id=session_id,
            result=result,
            error=None if ok else f"post checks failed: {checks}",
            detail={
                "upload": upload.raw,
                "chat_end": chat_end.raw,
            },
            checks=checks,
        )
    except Exception as exc:
        return ScenarioResult(
            case="file-upload",
            ok=False,
            status="error",
            elapsed_secs=round(time.monotonic() - started_at, 3),
            session_id=session_id,
            error=str(exc),
            detail=getattr(exc, "detail", None),
        )


def _selected_cases(case: str) -> list[str]:
    if case == "all":
        return ["basic", "weather", "file-meta-inline"]
    if case == "advanced":
        return [
            "schema-strict",
            "tool-file-roundtrip",
            "expected-error",
            "concurrent-basic",
        ]
    return [case]


async def _main_async(args: argparse.Namespace) -> int:
    base_url = args.base_url or os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020")
    token = args.token or os.environ.get("BLADE_AGENT_TOKEN")
    if not token:
        raise SystemExit("BLADE_AGENT_TOKEN is required, or pass --token")

    runtime_env = _parse_runtime_env(args.runtime_env)
    weather_env = {"BLADE_NETWORK_ONLINE": "true", **runtime_env}

    results: list[ScenarioResult] = []
    async with BladeAgentClient(base_url, token=token) as client:
        for case in _selected_cases(args.case):
            if case == "basic":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_basic_prompt(),
                        schema=BASIC_SCHEMA,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                    )
                )
            elif case == "weather":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_weather_prompt(),
                        schema=WEATHER_SCHEMA,
                        runtime_env=weather_env,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                    )
                )
            elif case == "file-meta-inline":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_file_meta_prompt(),
                        schema=FILE_META_SCHEMA,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                    )
                )
            elif case == "file-upload":
                results.append(
                    await _run_file_upload_meta(
                        client,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                    )
                )
            elif case == "schema-strict":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_strict_prompt(),
                        schema=STRICT_SCHEMA,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                        post_check=_check_strict_result,
                    )
                )
            elif case == "tool-file-roundtrip":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_tool_file_prompt(),
                        schema=TOOL_FILE_SCHEMA,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                        post_check=_check_tool_file_result,
                    )
                )
            elif case == "expected-error":
                results.append(
                    await _run_headless(
                        client,
                        case=case,
                        prompt=_expected_error_prompt(),
                        schema=EXPECTED_ERROR_SCHEMA,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                        expect_error=True,
                    )
                )
            elif case == "concurrent-basic":
                results.append(
                    await _run_concurrent_basic(
                        client,
                        runtime_env=runtime_env or None,
                        model=args.model,
                        timeout_secs=args.timeout_secs,
                    )
                )
            else:
                raise SystemExit(f"unknown case: {case}")

    payload = [asdict(item) for item in results]
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if all(item.ok for item in results) else 1


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--case",
        choices=[
            "all",
            "advanced",
            "basic",
            "weather",
            "file-meta-inline",
            "file-upload",
            "schema-strict",
            "tool-file-roundtrip",
            "expected-error",
            "concurrent-basic",
        ],
        default="all",
    )
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--token", default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--timeout-secs", type=float, default=300.0)
    parser.add_argument(
        "--runtime-env",
        action="append",
        default=[],
        help="runtime env override in KEY=VALUE form. Weather always adds BLADE_NETWORK_ONLINE=true.",
    )
    return parser


def main() -> int:
    return asyncio.run(_main_async(_build_parser().parse_args()))


if __name__ == "__main__":
    raise SystemExit(main())
