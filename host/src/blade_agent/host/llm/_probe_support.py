"""Shared result types and response parsing for model probes."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Literal

from .compat import DIALECTS, OpenAICompat, ReasoningLevel, suggest_dialect
from .errors import http_error_category, safe_http_error_message

ProbeStatus = Literal["pass", "fail", "warn", "skip"]

_REASONING_FIELDS = ("reasoning", "reasoning_content", "reasoning_text", "thinking")


@dataclass(slots=True)
class ProbeResult:
    id: str
    title: str
    status: ProbeStatus
    conclusion: str
    detail: str = ""
    request: dict[str, Any] | None = None
    response: dict[str, Any] | None = None
    suggests: dict[str, Any] = field(default_factory=dict)
    thinking_off_supported: bool | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "status": self.status,
            "conclusion": self.conclusion,
            "detail": self.detail,
            "request": self.request,
            "response": self.response,
            "suggests": self.suggests,
        }


@dataclass(slots=True)
class ProbeReport:
    model: str
    base_url: str
    strict_backend: bool | None = None
    results: list[ProbeResult] = field(default_factory=list)
    suggested_config: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    suggested_dialect: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "model": self.model,
            "base_url": self.base_url,
            "strict_backend": self.strict_backend,
            "results": [item.as_dict() for item in self.results],
            "suggested_config": self.suggested_config,
            "warnings": self.warnings,
            "suggested_dialect": self.suggested_dialect,
        }


@dataclass(slots=True)
class ProbeCall:
    """One raw HTTP exchange, kept so the report can show the evidence."""

    status_code: int | None
    body: dict[str, Any] | None
    error: str = ""
    stream_valid: bool | None = None
    embedded_error: bool = False

    @property
    def ok(self) -> bool:
        return not self.embedded_error and self.status_code is not None and 200 <= self.status_code < 300

    @property
    def category(self) -> str:
        if self.status_code is None or self.ok:
            return ""
        return http_error_category(self.status_code, self.error_body)

    @property
    def access_blocked(self) -> bool:
        return self.status_code in {401, 402, 403} or self.category == "billing"

    @property
    def parameter_rejected(self) -> bool:
        return self.status_code in {400, 422} and self.category == "unknown"

    @property
    def error_body(self) -> Any:
        if self.body and set(self.body) == {"raw"}:
            return self.body["raw"]
        return self.body

    def summary(self) -> dict[str, Any]:
        if not self.ok or self.body is None:
            return {"status_code": self.status_code, "error": error_message(self)}
        summary = {"status_code": self.status_code, "body": trim_body(self.body)}
        if self.stream_valid is not None:
            summary["stream_valid"] = self.stream_valid
        return summary


def thinking_candidates(
    dialect_hint: str = "",
) -> list[tuple[str, str, OpenAICompat]]:
    """Return distinct thinking formats, prioritizing the hinted dialect."""
    seen: set[str] = set()
    candidates: list[tuple[str, str, OpenAICompat]] = []
    ordered = sorted(DIALECTS.items(), key=lambda item: item[0] != dialect_hint)
    for dialect_id, compat in ordered:
        name = compat.thinking_request_format
        if name == "none" or name in seen:
            continue
        seen.add(name)
        candidates.append((name, dialect_id, compat))
    candidates.sort(key=lambda item: item[1] != dialect_hint)
    return candidates


def compat_for_format(name: str) -> OpenAICompat:
    for candidate_name, _dialect_id, compat in thinking_candidates():
        if candidate_name == name:
            return compat
    return DIALECTS["default"]


def first_message(body: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(body, dict):
        return {}
    choices = body.get("choices")
    if not isinstance(choices, list) or not choices:
        return {}
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    return message if isinstance(message, dict) else {}


def reasoning_field(body: dict[str, Any] | None) -> str:
    message = first_message(body)
    for name in _REASONING_FIELDS:
        value = message.get(name)
        if isinstance(value, str) and value.strip():
            return name
    if isinstance(message.get("reasoning_details"), list) and message["reasoning_details"]:
        return "reasoning_details"
    content = message.get("content")
    if isinstance(content, str) and "<think>" in content:
        return "content:<think>"
    return ""


def has_reasoning(body: dict[str, Any] | None) -> bool:
    return bool(reasoning_field(body))


def parse_sse_events(text: str) -> tuple[list[dict[str, Any]], bool]:
    events: list[dict[str, Any]] = []
    done = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload == "[DONE]":
            done = True
            continue
        try:
            parsed = json.loads(payload)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict) and (parsed.get("error") is not None or isinstance(parsed.get("choices"), list)):
            events.append(parsed)
    return events, done


def stream_has_usable_output(events: list[dict[str, Any]]) -> bool:
    """Match the runtime contract: reasoning-only or finish-only is empty."""
    for event in events:
        choices = event.get("choices")
        if not isinstance(choices, list):
            continue
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            message = choice.get("delta") or choice.get("message")
            if not isinstance(message, dict):
                continue
            if message.get("content"):
                return True
            tool_calls = message.get("tool_calls")
            if isinstance(tool_calls, list) and tool_calls:
                return True
    return False


def stream_has_reasoning(body: dict[str, Any] | None) -> bool:
    return bool(stream_reasoning_field(body))


def stream_reasoning_field(body: dict[str, Any] | None) -> str:
    if not isinstance(body, dict):
        return ""
    events = body.get("stream_events")
    if not isinstance(events, list):
        return ""
    for event in events:
        if not isinstance(event, dict):
            continue
        choices = event.get("choices")
        if not isinstance(choices, list):
            continue
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            message = choice.get("delta") or choice.get("message")
            if isinstance(message, dict):
                field = reasoning_field({"choices": [{"message": message}]})
                if field:
                    return field
    return ""


def reasoning_level_call_is_retryable(call: ProbeCall) -> bool:
    """Temporary transport/provider failures must not disable a model level."""
    if call.status_code is None:
        return True
    if call.access_blocked:
        return False
    if call.status_code in {408, 409, 425, 429} or call.status_code >= 500:
        return True
    return bool(call.ok and call.stream_valid is False)


def error_message(call: ProbeCall) -> str:
    if call.error:
        return call.error
    if call.status_code is None:
        return "无法连接模型服务"
    if call.ok:
        return "模型服务未返回完整的回复"
    return safe_http_error_message(call.status_code, call.error_body)


async def completed_thinking_off_probe(supported: bool) -> ProbeResult:
    """Reuse the control request already performed by the format probe."""
    if supported:
        return ProbeResult(
            id="thinking_off",
            title="关闭思考",
            status="pass",
            conclusion="关闭思考确实生效",
        )
    return ProbeResult(
        id="thinking_off",
        title="关闭思考",
        status="warn",
        conclusion="该模型必须开启思考，已建议移除关闭选项",
    )


def empty_stream_probe_result(call: ProbeCall) -> ProbeResult:
    has_partial_output = bool(
        isinstance(call.body, dict) and call.body.get("has_usable_output") is True
    )
    if has_partial_output:
        return ProbeResult(
            id="basic_completion",
            title="基础补全",
            status="fail",
            conclusion="流式响应未正常结束，暂时无法用于聊天",
            detail=(
                "已收到部分回复，但服务没有返回结束原因。用户可能看到回复中断，"
                "请检查模型服务或上游路由的流式兼容性。"
            ),
            response=call.summary(),
            suggests={"chat_availability": "unhealthy"},
        )
    return ProbeResult(
        id="basic_completion",
        title="基础补全",
        status="fail",
        conclusion="流式响应没有可用内容，暂时无法用于聊天",
        detail=(
            "没有收到文本内容或工具调用。即使服务返回结束事件，用户仍会看到空回复。"
            "该问题可能来自模型服务或上游路由，"
            "请稍后重试；单次失败不应自动禁用模型。"
        ),
        response=call.summary(),
        suggests={"chat_availability": "unhealthy"},
    )


def trim_body(body: dict[str, Any], limit: int = 2000) -> dict[str, Any]:
    text = json.dumps(body, ensure_ascii=False)
    if len(text) <= limit:
        return body
    return {"truncated": text[:limit]}


def finalize_report(report: ProbeReport) -> ProbeReport:
    suggested: dict[str, Any] = {}
    for result in report.results:
        suggested.update(result.suggests)
        if result.status in {"fail", "warn"}:
            report.warnings.append(f"{result.title}：{result.conclusion}")
    report.suggested_config = suggested
    dialect = suggested.get("dialect")
    report.suggested_dialect = dialect if isinstance(dialect, str) else ""
    return report


def suggest_dialect_for_probe(
    model: str,
    base_url: str,
    backend: str = "",
) -> str:
    """Pre-fill the dialect when an administrator first registers a model."""
    return suggest_dialect(model, base_url, backend).dialect


__all__ = [
    "ProbeCall",
    "ProbeReport",
    "ProbeResult",
    "ReasoningLevel",
    "compat_for_format",
    "completed_thinking_off_probe",
    "empty_stream_probe_result",
    "error_message",
    "finalize_report",
    "first_message",
    "has_reasoning",
    "parse_sse_events",
    "reasoning_field",
    "reasoning_level_call_is_retryable",
    "stream_has_reasoning",
    "stream_has_usable_output",
    "suggest_dialect_for_probe",
    "thinking_candidates",
]
