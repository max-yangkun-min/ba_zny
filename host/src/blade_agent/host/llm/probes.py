"""Discover what a model service actually accepts, by asking it.

Base URLs cannot identify a service behind an offline gateway or a chain of
proxies, so the only reliable way to learn a dialect is to send small real
requests and look at what comes back.

Probe 0 comes first and decides how every later probe is judged: a strict
backend rejects unknown fields with 400, but many relay services silently
swallow them.  On a lenient backend "no error" says nothing, so the later
probes must judge by what the response actually contains.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Awaitable, Callable
from inspect import isawaitable
from typing import Any

import httpx

from ._probe_support import (
    ProbeCall as _Call,
    ProbeReport,
    ProbeResult,
    ReasoningLevel,
    compat_for_format as _compat_for_format,
    completed_thinking_off_probe as _completed_thinking_off_probe,
    empty_stream_probe_result as _empty_stream_probe_result,
    error_message as _error_message,
    finalize_report as _finalize,
    parse_sse_events as _parse_sse_events,
    stream_has_reasoning as _stream_has_reasoning,
    stream_has_usable_output as _stream_has_usable_output,
    suggest_dialect_for_probe,
)
from ._probe_thinking import ThinkingProbeMixin
from .app_identity import merge_app_identity_headers
from .compat import suggest_dialect
from .config import get_ssl_verify
from .errors import (
    _message_indicates_image_input_unsupported,
    extract_http_error,
)

logger = logging.getLogger(__name__)

_UNKNOWN_FIELD = "blade_probe_nonexistent_field"
_BASIC_COMPLETION_RETRY_TOKENS = 512
_PROBE_TOOL = {
    "type": "function",
    "function": {
        "name": "read_file",
        "description": "Read a UTF-8 text file",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
    },
}
_VISION_PROBE_PNG = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PQQkAAAgAsetfWiP4"
    "FgYrsKZeS0BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgsqnc"
    "8OJg6Ln3AAAAAElFTkSuQmCC"
)
_VISION_COLOR_PATTERNS: tuple[tuple[str, ...], ...] = (
    (r"\bblue\b", r"\bazure\b", r"\bcobalt\b", "蓝色", "藍色", "蓝", "藍"),
    (r"\bred\b", r"\bcrimson\b", r"\bscarlet\b", "红色", "紅色", "红", "紅", "赤"),
    (r"\bgreen\b", r"\bemerald\b", r"\blime\b", "绿色", "綠色", "绿", "綠", "翠"),
)
ProbeProgressCallback = Callable[
    [int, int, str, ProbeResult | None],
    Awaitable[None] | None,
]

_SECRET_HEADER_PARTS = ("authorization", "api-key", "apikey", "token", "cookie")


def _display_headers(
    headers: dict[str, str], *, mask_custom_values: bool = False
) -> dict[str, str]:
    """Keep a reproducible request while never exposing saved credentials."""
    displayed: dict[str, str] = {}
    for name, value in headers.items():
        lowered = name.lower()
        if lowered in {"location", "content-location"}:
            displayed[name] = _display_url(value)
        elif lowered == "authorization":
            displayed[name] = "Bearer {{API_KEY}}"
        elif any(part in lowered for part in _SECRET_HEADER_PARTS) or (
            mask_custom_values
            and lowered not in {"accept", "content-type", "user-agent"}
        ):
            variable = name.upper().replace("-", "_")
            displayed[name] = f"{{{{{variable}}}}}"
        else:
            displayed[name] = value
    return displayed


def _response_body(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return response.text


def _stream_tool_calls(body: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Merge OpenAI SSE tool-call deltas into complete calls."""
    if not isinstance(body, dict):
        return []
    events = body.get("stream_events")
    if not isinstance(events, list):
        return []
    merged: dict[int, dict[str, Any]] = {}
    for event in events:
        if not isinstance(event, dict):
            continue
        choices = event.get("choices")
        if not isinstance(choices, list):
            continue
        for choice in choices:
            delta = choice.get("delta") if isinstance(choice, dict) else None
            calls = delta.get("tool_calls") if isinstance(delta, dict) else None
            if not isinstance(calls, list):
                continue
            for fallback_index, call in enumerate(calls):
                if not isinstance(call, dict):
                    continue
                index = call.get("index")
                if not isinstance(index, int):
                    index = fallback_index
                current = merged.setdefault(
                    index,
                    {
                        "id": "",
                        "type": "function",
                        "function": {"name": "", "arguments": ""},
                    },
                )
                if call.get("id"):
                    current["id"] = str(call["id"])
                function = call.get("function")
                if isinstance(function, dict):
                    if function.get("name"):
                        current["function"]["name"] = str(function["name"])
                    if function.get("arguments"):
                        current["function"]["arguments"] += str(
                            function["arguments"]
                        )
    return [merged[index] for index in sorted(merged)]


def _stream_text(body: dict[str, Any] | None) -> str:
    if not isinstance(body, dict):
        return ""
    events = body.get("stream_events")
    if not isinstance(events, list):
        return ""
    parts: list[str] = []
    for event in events:
        choices = event.get("choices") if isinstance(event, dict) else None
        if not isinstance(choices, list):
            continue
        for choice in choices:
            message = choice.get("delta") if isinstance(choice, dict) else None
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, str):
                parts.append(content)
    return "".join(parts)


def _vision_color_matches(text: str) -> bool:
    """Accept common red names while rejecting answers that also choose another option."""
    normalized = text.casefold()
    red_patterns = _VISION_COLOR_PATTERNS[1]
    other_patterns = (*_VISION_COLOR_PATTERNS[0], *_VISION_COLOR_PATTERNS[2])
    return any(re.search(pattern, normalized) for pattern in red_patterns) and not any(
        re.search(pattern, normalized) for pattern in other_patterns
    )


def _display_url(url: str | httpx.URL) -> str:
    try:
        return str(httpx.URL(url).copy_with(username=None, password=None, query=None, fragment=None))
    except httpx.InvalidURL:
        return ""


def _connection_error(exc: Exception) -> str:
    return "模型服务请求超时" if isinstance(exc, httpx.TimeoutException) else "无法连接模型服务"


class ModelProbeRunner(ThinkingProbeMixin):
    """Run the probe suite against one model with small, cheap requests."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        extra_headers: dict[str, str] | None = None,
        timeout: float = 15.0,
        max_tokens: int = 64,
        max_output_tokens: int | None = None,
        retry_backoff: float = 1.0,
        dialect_hint: str = "",
        on_progress: ProbeProgressCallback | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._model = model
        self._headers = merge_app_identity_headers(extra_headers)
        self._timeout = timeout
        self._max_tokens = max_tokens
        self._max_output_tokens = max_output_tokens
        self._retry_backoff = retry_backoff
        self._max_tokens_field = "max_tokens"
        self._dialect_hint = dialect_hint or suggest_dialect(model, base_url).dialect
        self._strict: bool | None = None
        self._on_progress = on_progress
        self._active_exchanges: list[dict[str, Any]] = []

    async def run(self) -> ProbeReport:
        report = ProbeReport(model=self._model, base_url=_display_url(self._base_url))
        if self._model.strip().lower().endswith(":batch"):
            result = ProbeResult(
                id="connectivity",
                title="连接与访问权限",
                status="skip",
                conclusion="该模型仅支持批处理，不能用于即时聊天",
                detail="系统已自动禁用该模型的即时聊天入口。",
                suggests={
                    "supports_chat": False,
                    "batch_only": True,
                    "chat_availability": "unsupported",
                },
            )
            await self._emit_progress(1, "连接与访问权限", None)
            report.results.append(result)
            await self._emit_progress(1, "连接与访问权限", result)
            return _finalize(report)
        async with httpx.AsyncClient(
            verify=get_ssl_verify(),
            timeout=httpx.Timeout(self._timeout, connect=10),
        ) as client:
            connectivity = await self._run_probe(
                report, 1, "连接与访问权限", self._probe_connectivity(client)
            )
            if connectivity.status == "fail":
                return _finalize(report)

            await self._run_probe(
                report, 2, "未知参数处理方式", self._probe_strictness(client)
            )
            report.strict_backend = self._strict

            basic = await self._run_probe(
                report, 3, "基础回复能力", self._probe_basic_completion(client)
            )
            if basic.status == "fail":
                return _finalize(report)

            await self._run_probe(
                report, 4, "回复长度设置", self._probe_max_tokens_field(client)
            )
            await self._run_probe(
                report, 5, "工具调用", self._probe_tool_call(client)
            )
            thinking = await self._run_probe(
                report, 6, "思考开启格式", self._probe_thinking_format(client)
            )
            thinking_format = thinking.suggests.get("thinking_request_format")
            thinking_off_supported = thinking.thinking_off_supported
            if thinking_off_supported is True:
                thinking_off_probe = _completed_thinking_off_probe(True)
            elif thinking_off_supported is False:
                thinking_off_probe = _completed_thinking_off_probe(False)
            else:
                thinking_off_probe = self._probe_thinking_off(client, thinking_format)
            await self._run_probe(report, 7, "思考关闭验证", thinking_off_probe)
            await self._run_probe(
                report,
                8,
                "工具结果续轮",
                self._probe_tool_continuation(client, thinking_format),
            )
            await self._run_probe(
                report,
                9,
                "图片输入",
                self._probe_vision(
                    client,
                    thinking_format,
                    thinking_off_supported is True,
                ),
            )
        return _finalize(report)

    async def _run_probe(
        self,
        report: ProbeReport,
        step: int,
        title: str,
        probe: Awaitable[ProbeResult],
    ) -> ProbeResult:
        await self._emit_progress(step, title, None)
        self._active_exchanges = []
        result = await probe
        if self._active_exchanges:
            requests = [exchange["request"] for exchange in self._active_exchanges]
            responses = [exchange["response"] for exchange in self._active_exchanges]
            actual_request: Any = requests[0] if len(requests) == 1 else requests
            actual_response: Any = responses[0] if len(responses) == 1 else responses
            result.request = {
                **(result.request or {}),
                "http": actual_request,
            }
            result.response = {
                **(result.response or {}),
                "http": actual_response,
            }
        report.results.append(result)
        await self._emit_progress(step, title, result)
        return result

    async def _emit_progress(
        self,
        step: int,
        title: str,
        result: ProbeResult | None,
    ) -> None:
        if self._on_progress is None:
            return
        emitted = self._on_progress(step, 9, title, result)
        if isawaitable(emitted):
            await emitted


    def _endpoint(self, name: str) -> httpx.URL:
        base = httpx.URL(self._base_url)
        return base.copy_with(path=f"{base.path.rstrip('/')}/{name}")

    def _record_exchange(
        self,
        *,
        method: str,
        url: str | httpx.URL,
        headers: dict[str, str],
        request_body: dict[str, Any] | None,
        status_code: int | None,
        response_headers: dict[str, str] | None = None,
        response_body: Any = None,
        error: str = "",
    ) -> None:
        request: dict[str, Any] = {
            "method": method,
            "url": _display_url(url),
            "headers": _display_headers(headers, mask_custom_values=True),
        }
        if request_body is not None:
            request["body"] = request_body
        response: dict[str, Any] = {
            "status_code": status_code,
            "headers": _display_headers(response_headers or {}),
            "body": response_body,
        }
        if error:
            response["error"] = error
        self._active_exchanges.append({"request": request, "response": response})

    async def _post(
        self,
        client: httpx.AsyncClient,
        body: dict[str, Any],
    ) -> _Call:
        headers = {"Content-Type": "application/json", **self._headers}
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        url: str | httpx.URL = self._base_url
        try:
            url = self._endpoint("chat/completions")
            response = await client.post(
                url,
                content=json.dumps(body, ensure_ascii=False),
                headers=headers,
            )
        except (httpx.RequestError, httpx.InvalidURL) as exc:
            error = _connection_error(exc)
            logger.debug("probe request failed", exc_info=True)
            self._record_exchange(
                method="POST",
                url=url,
                headers=headers,
                request_body=body,
                status_code=None,
                error=error,
            )
            return _Call(status_code=None, body=None, error=error)
        if body.get("stream") is True and 200 <= response.status_code < 300:
            events, done = _parse_sse_events(response.text)
            embedded = next((event for event in events if event.get("error") is not None), None)
            if not events:
                raw = _response_body(response)
                if isinstance(raw, dict) and raw.get("error") is not None:
                    embedded = raw
            if embedded is not None:
                call = _Call(response.status_code, embedded, stream_valid=False, embedded_error=True)
                call.error = _error_message(call)
                self._record_exchange(
                    method="POST", url=url, headers=headers, request_body=body,
                    status_code=response.status_code, response_headers=dict(response.headers),
                    error=call.error,
                )
                return call
            stream_finished = bool(events) and any(
                choice.get("finish_reason")
                for event in events
                for choice in (event.get("choices") or [])
                if isinstance(choice, dict)
            )
            stream_has_output = _stream_has_usable_output(events)
            stream_valid = stream_finished and stream_has_output
            error = ""
            if not events:
                error = "流式响应没有有效内容"
            elif not stream_finished:
                error = "流式响应未正常结束"
            elif not stream_has_output:
                error = "流式响应没有文本内容或工具调用"
            parsed_body = {
                "stream_events": events,
                "done": done,
                "has_usable_output": stream_has_output,
                "raw": response.text,
            }
            self._record_exchange(
                method="POST",
                url=url,
                headers=headers,
                request_body=body,
                status_code=response.status_code,
                response_headers=dict(response.headers),
                response_body=parsed_body,
                error=error,
            )
            return _Call(
                status_code=response.status_code,
                body=parsed_body,
                error=error,
                stream_valid=stream_valid,
            )
        raw_body = _response_body(response)
        parsed = raw_body if isinstance(raw_body, dict) else {"raw": raw_body}
        call = _Call(
            status_code=response.status_code, body=parsed,
            embedded_error=response.is_success and bool(parsed.get("error")),
        )
        self._record_exchange(
            method="POST",
            url=url,
            headers=headers,
            request_body=body,
            status_code=response.status_code,
            response_headers=dict(response.headers),
            response_body=raw_body if call.ok else None,
            error="" if call.ok else _error_message(call),
        )
        return call

    def _base_body(self, prompt: str = "Reply with the single word: ok.") -> dict[str, Any]:
        return {
            "model": self._model,
            "messages": [{"role": "user", "content": prompt}],
            **self._limit(self._max_tokens),
            "stream": False,
        }

    def _limit(self, value: int) -> dict[str, Any]:
        """按当前确认的字段名表达回复上限。"""
        return {self._max_tokens_field: value}

    @staticmethod
    def _stream_ended_by_length(call: _Call) -> bool:
        if not isinstance(call.body, dict):
            return False
        events = call.body.get("stream_events")
        if not isinstance(events, list):
            return False
        return any(
            choice.get("finish_reason") == "length"
            for event in events
            if isinstance(event, dict)
            for choice in event.get("choices", [])
            if isinstance(choice, dict)
        )

    async def _retry_short_reasoning_stream(
        self,
        client: httpx.AsyncClient,
        body: dict[str, Any],
        call: _Call,
    ) -> tuple[_Call, bool]:
        """思考耗尽短探针额度时，仅提高一次额度，避免误判聊天不可用。"""
        should_retry = (
            call.ok
            and call.stream_valid is False
            and self._max_tokens < _BASIC_COMPLETION_RETRY_TOKENS
            and _stream_has_reasoning(call.body)
            and self._stream_ended_by_length(call)
        )
        if not should_retry:
            return call, False
        retry_body = {**body, **self._limit(_BASIC_COMPLETION_RETRY_TOKENS)}
        return await self._post(client, retry_body), True


    async def _probe_connectivity(self, client: httpx.AsyncClient) -> ProbeResult:
        headers = dict(self._headers)
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        url: str | httpx.URL = self._base_url
        try:
            url = self._endpoint("models")
            response = await client.get(url, headers=headers)
        except (httpx.RequestError, httpx.InvalidURL) as exc:
            error = _connection_error(exc)
            self._record_exchange(
                method="GET", url=url, headers=headers, request_body=None,
                status_code=None, error=error,
            )
            return ProbeResult(
                id="connectivity", title="连通与鉴权", status="fail", conclusion=error,
            )
        raw_body = _response_body(response)
        models = raw_body.get("data") if isinstance(raw_body, dict) else None
        call = _Call(
            response.status_code, raw_body if isinstance(raw_body, dict) else {"raw": raw_body},
            embedded_error=response.is_success and isinstance(raw_body, dict) and raw_body.get("error") is not None,
        )
        self._record_exchange(
            method="GET", url=url, headers=headers, request_body=None,
            status_code=response.status_code, response_headers=dict(response.headers),
            response_body=raw_body if call.ok and isinstance(models, list) else None,
            error="" if call.ok else _error_message(call),
        )
        if not call.ok:
            return ProbeResult(
                id="connectivity", title="连通与鉴权",
                status="fail" if call.access_blocked else "warn",
                conclusion=_error_message(call),
            )
        if not isinstance(models, list):
            return ProbeResult(
                id="connectivity", title="连通与鉴权", status="warn",
                conclusion="模型服务返回了无法识别的模型列表",
            )
        matched = next(
            (item for item in models if isinstance(item, dict) and item.get("id") == self._model),
            {},
        )
        backend = matched.get("owned_by")
        if isinstance(backend, str) and backend.strip():
            backend_match = suggest_dialect(self._model, self._base_url, backend)
            if backend_match.matched_by == "backend":
                self._dialect_hint = backend_match.dialect
        return ProbeResult(
            id="connectivity",
            title="连通与鉴权",
            status="pass",
            conclusion="服务可达，密钥有效",
        )

    async def _probe_strictness(self, client: httpx.AsyncClient) -> ProbeResult:
        body = {**self._base_body(), _UNKNOWN_FIELD: 1}
        call = await self._post(client, body)
        if not call.ok and not call.parameter_rejected:
            return ProbeResult(
                id="strictness",
                title="判定基准",
                status="warn",
                conclusion="无法判定后端严格程度，后续按宽松处理",
                detail=_error_message(call),
                request={"unknown_field": _UNKNOWN_FIELD},
            )
        if call.parameter_rejected:
            self._strict = True
            return ProbeResult(
                id="strictness",
                title="判定基准",
                status="pass",
                conclusion="严格后端：拒绝未知字段，可用报错与否判定后续探测",
                request={"unknown_field": _UNKNOWN_FIELD},
                response=call.summary(),
            )
        self._strict = False
        return ProbeResult(
            id="strictness",
            title="判定基准",
            status="warn",
            conclusion="宽松后端：静默吞掉未知字段，后续只按响应内容判定",
            detail=(
                "中转站常见。此时“请求没报错”不等于“该参数生效”，"
                "思考格式探测会改用响应里是否真的出现推理内容来判断。"
            ),
            request={"unknown_field": _UNKNOWN_FIELD},
            response=call.summary(),
        )

    async def _probe_basic_completion(self, client: httpx.AsyncClient) -> ProbeResult:
        """运行时聊天永远走流式，因此这里必须以“流式可用”为通过标准。"""
        with_usage = {
            **self._base_body(),
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        call = await self._post(client, with_usage)
        call, retried_for_length = await self._retry_short_reasoning_stream(
            client, with_usage, call
        )
        if call.access_blocked or call.embedded_error:
            return ProbeResult(
                id="basic_completion", title="基础补全", status="fail",
                conclusion=_error_message(call), response=call.summary(),
            )
        if call.ok and call.stream_valid:
            return ProbeResult(
                id="basic_completion",
                title="基础补全",
                status="pass",
                conclusion=(
                    "流式补全可用（提高回复长度后）"
                    if retried_for_length
                    else "流式补全可用"
                ),
                detail=(
                    "短回复额度被思考内容耗尽，增加额度后已收到正文。"
                    if retried_for_length
                    else ""
                ),
                suggests={
                    "supports_text": True,
                    "supports_stream_usage": True,
                    "chat_availability": "available",
                },
            )
        if call.ok and call.stream_valid is False:
            return _empty_stream_probe_result(call)
        plain_body = {**self._base_body(), "stream": True}
        plain_stream = await self._post(client, plain_body)
        plain_stream, plain_retried_for_length = await self._retry_short_reasoning_stream(
            client, plain_body, plain_stream
        )
        if plain_stream.access_blocked or plain_stream.embedded_error:
            return ProbeResult(
                id="basic_completion", title="基础补全", status="fail",
                conclusion=_error_message(plain_stream), response=plain_stream.summary(),
            )
        if plain_stream.ok and plain_stream.stream_valid:
            return ProbeResult(
                id="basic_completion",
                title="基础补全",
                status="warn",
                conclusion="流式可用，但流式用量统计不被接受",
                detail=(
                    "已建议关闭 stream_options.include_usage；短回复额度被思考内容耗尽，"
                    "增加额度后已收到正文。"
                    if plain_retried_for_length
                    else "已建议关闭 stream_options.include_usage"
                ),
                response=call.summary(),
                suggests={
                    "supports_text": True,
                    "supports_stream_usage": False,
                    "chat_availability": "available",
                },
            )
        if plain_stream.ok and plain_stream.stream_valid is False:
            return _empty_stream_probe_result(plain_stream)
        self._max_tokens_field = "max_completion_tokens"
        alternate_body = {**self._base_body(), "stream": True}
        retried = await self._post(client, alternate_body)
        retried, alternate_retried_for_length = await self._retry_short_reasoning_stream(
            client, alternate_body, retried
        )
        if retried.access_blocked or retried.embedded_error:
            return ProbeResult(
                id="basic_completion", title="基础补全", status="fail",
                conclusion=_error_message(retried), response=retried.summary(),
            )
        if retried.ok and retried.stream_valid:
            return ProbeResult(
                id="basic_completion",
                title="基础补全",
                status="warn",
                conclusion="需要使用 max_completion_tokens 字段，流式可用",
                detail=(
                    "已建议改用 max_completion_tokens 并关闭 stream_options.include_usage；"
                    "短回复额度被思考内容耗尽，增加额度后已收到正文。"
                    if alternate_retried_for_length
                    else "已建议改用 max_completion_tokens 并关闭 stream_options.include_usage"
                ),
                response=call.summary(),
                suggests={
                    "supports_text": True,
                    "supports_stream_usage": False,
                    "max_tokens_field": "max_completion_tokens",
                    "chat_availability": "available",
                },
            )
        if retried.ok and retried.stream_valid is False:
            return _empty_stream_probe_result(retried)
        self._max_tokens_field = "max_tokens"
        fallback = await self._post(client, self._base_body())
        if fallback.access_blocked or fallback.embedded_error:
            return ProbeResult(
                id="basic_completion", title="基础补全", status="fail",
                conclusion=_error_message(fallback), response=fallback.summary(),
            )
        choices = fallback.body.get("choices") if fallback.body else None
        if fallback.ok and isinstance(choices, list) and choices:
            return ProbeResult(
                id="basic_completion",
                title="基础补全",
                status="fail",
                conclusion="服务只支持非流式补全，无法用于聊天（聊天始终使用流式输出）",
                detail=_error_message(plain_stream),
                response=plain_stream.summary(),
            )
        return ProbeResult(
            id="basic_completion",
            title="基础补全",
            status="fail",
            conclusion="补全接口不可用",
            detail=_error_message(fallback),
            response=fallback.summary(),
        )

    async def _probe_max_tokens_field(self, client: httpx.AsyncClient) -> ProbeResult:
        body = {**self._base_body("Count from 1 to 1000, without skipping any numbers."), "stream": True}
        body.pop(self._max_tokens_field, None)
        body["max_completion_tokens"] = 16
        call = await self._post(client, body)
        if call.ok and (call.stream_valid is True or _stream_has_reasoning(call.body)) and self._stream_ended_by_length(call):
            self._max_tokens_field = "max_completion_tokens"
            return ProbeResult(
                id="max_tokens_field",
                title="max_tokens 字段名",
                status="pass",
                conclusion="max_completion_tokens 已实际限制输出长度",
                suggests={"max_tokens_field": "max_completion_tokens"},
                response=call.summary(),
            )
        legacy_body = {**body}
        legacy_body.pop("max_completion_tokens", None)
        legacy_body["max_tokens"] = 16
        legacy = await self._post(client, legacy_body)
        if legacy.ok and (legacy.stream_valid is True or _stream_has_reasoning(legacy.body)) and self._stream_ended_by_length(legacy):
            self._max_tokens_field = "max_tokens"
            return ProbeResult(
                id="max_tokens_field",
                title="max_tokens 字段名",
                status="pass",
                conclusion="max_tokens 已实际限制输出长度",
                suggests={"max_tokens_field": "max_tokens"},
                response=legacy.summary(),
            )
        return ProbeResult(
            id="max_tokens_field",
            title="max_tokens 字段名",
            status="warn",
            conclusion="未能确认回复长度限制生效，请保留当前设置",
            detail=_error_message(legacy),
            response=legacy.summary(),
        )

    async def _probe_tool_call(self, client: httpx.AsyncClient) -> ProbeResult:
        body = {
            **self._base_body("Read package.json using the read_file tool."),
            "tools": [_PROBE_TOOL],
            **self._limit(256),
            "stream": True,
        }
        call = await self._post(client, body)
        if not call.ok or call.stream_valid is not True:
            return ProbeResult(
                id="tool_call",
                title="工具调用",
                status="fail",
                conclusion="服务拒绝带 tools 的请求",
                detail=_error_message(call),
                response=call.summary(),
            )
        tool_calls = _stream_tool_calls(call.body)
        if not tool_calls:
            return ProbeResult(
                id="tool_call",
                title="工具调用",
                status="warn",
                conclusion="接受 tools，但本次没有返回工具调用",
                detail="模型可能不擅长工具调用，或提示词未触发。建议换一个模型验证。",
                response=call.summary(),
            )
        for tool_call in tool_calls:
            raw = ((tool_call or {}).get("function") or {}).get("arguments", "")
            try:
                json.loads(raw or "{}")
            except (TypeError, json.JSONDecodeError) as exc:
                return ProbeResult(
                    id="tool_call",
                    title="工具调用",
                    status="fail",
                    conclusion="工具参数不是合法 JSON，智能体会持续失败",
                    detail=str(exc),
                    response=call.summary(),
                )
        call_id = str((tool_calls[0] or {}).get("id") or "")
        choice_probe = await self._post(client, {**body, "tool_choice": "auto"})
        supports_tool_choice = choice_probe.ok and choice_probe.stream_valid is True
        if not supports_tool_choice and not choice_probe.parameter_rejected:
            return ProbeResult(
                id="tool_call", title="工具调用", status="warn",
                conclusion="工具调用可用，暂时无法确认 tool_choice",
                detail=_error_message(choice_probe), response=choice_probe.summary(),
                suggests={"tool_call_id_length": len(call_id)},
            )
        return ProbeResult(
            id="tool_call",
            title="工具调用",
            status="pass",
            conclusion=(
                f"工具调用可用，参数是合法 JSON；"
                f"{'接受' if supports_tool_choice else '拒绝'} tool_choice"
            ),
            detail=f"调用 id 长度 {len(call_id)}",
            response=call.summary(),
            suggests={
                "supports_tool_choice": supports_tool_choice,
                "tool_call_id_length": len(call_id),
            },
        )

    @staticmethod
    def _verified_reasoning_suggestions(
        level_map: dict[str, str | None],
    ) -> dict[str, Any]:
        return {"supports_reasoning": True, "reasoning_effort_map": level_map}

    async def _probe_tool_continuation(
        self,
        client: httpx.AsyncClient,
        thinking_format: str | None,
    ) -> ProbeResult:
        """The turn after a tool result is where dialects differ the most."""
        compat = _compat_for_format(thinking_format or "none")
        extra_body, kwargs = compat.build_thinking_params(bool(thinking_format))
        assistant: dict[str, Any] = {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_probe",
                    "type": "function",
                    "function": {
                        "name": "read_file",
                        "arguments": json.dumps({"path": "package.json"}),
                    },
                }
            ],
        }
        messages = [
            {"role": "user", "content": "Read package.json."},
            assistant,
            {
                "role": "tool",
                "tool_call_id": "call_probe",
                "content": '{"packageManager":"npm@11.4.2"}',
            },
        ]
        body = {
            "model": self._model,
            "messages": messages,
            "tools": [_PROBE_TOOL],
            **self._limit(128),
            "stream": True,
            **extra_body,
            **kwargs,
        }
        plain = await self._post(client, body)
        if not (plain.ok and plain.stream_valid is True) and not plain.parameter_rejected:
            return ProbeResult(
                id="tool_continuation", title="工具续轮回放", status="warn",
                conclusion="本次未能验证工具续轮", detail=_error_message(plain),
                response=plain.summary(),
            )

        with_reasoning = {**assistant, "reasoning_content": "I should read the file."}
        body_with_reasoning = {
            **body,
            "messages": [messages[0], with_reasoning, messages[2]],
        }
        replayed = await self._post(client, body_with_reasoning)

        null_content = {**assistant}
        null_content["content"] = None
        body_null = {**body, "messages": [messages[0], null_content, messages[2]]}
        null_call = await self._post(client, body_null)

        plain_ok = bool(plain.ok and plain.stream_valid is True)
        replayed_ok = bool(replayed.ok and replayed.stream_valid is True)
        null_ok = bool(null_call.ok and null_call.stream_valid is True)
        null_suggestion = (
            {"requires_assistant_content_for_tool_calls": not null_ok}
            if null_ok or null_call.parameter_rejected else {}
        )
        if not plain_ok and replayed_ok:
            return ProbeResult(
                id="tool_continuation",
                title="工具续轮回放",
                status="pass",
                conclusion="必须回传 reasoning_content，否则续轮会被拒绝",
                detail=_error_message(plain),
                response=plain.summary(),
                suggests={
                    "requires_reasoning_replay": True,
                    "replay_assistant_reasoning_content": True,
                    **null_suggestion,
                },
            )
        if not plain_ok and not replayed_ok:
            return ProbeResult(
                id="tool_continuation",
                title="工具续轮回放",
                status="fail",
                conclusion="工具结果续轮被拒绝，智能体无法完成多轮工具调用",
                detail=_error_message(plain),
                response=plain.summary(),
            )
        return ProbeResult(
            id="tool_continuation",
            title="工具续轮回放",
            status="pass",
            conclusion=(
                "工具续轮可用"
                + ("；assistant content 不能为 null" if null_call.parameter_rejected else "")
            ),
            response=plain.summary(),
            suggests={
                "requires_reasoning_replay": False,
                **null_suggestion,
            },
        )

    async def _probe_vision(
        self,
        client: httpx.AsyncClient,
        thinking_format: str | None,
        thinking_off_supported: bool,
    ) -> ProbeResult:
        extra_body: dict[str, Any] = {}
        kwargs: dict[str, Any] = {}
        if thinking_off_supported and thinking_format and thinking_format != "none":
            compat = _compat_for_format(thinking_format)
            extra_body, kwargs = compat.build_thinking_params(False)
        body = {
            "model": self._model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": (
                                "What color is this image: RED, GREEN, or BLUE? "
                                "Reply with one color only."
                            ),
                        },
                        {
                            "type": "image_url",
                            "image_url": {"url": _VISION_PROBE_PNG},
                        },
                    ],
                }
            ],
            **self._limit(32),
            "stream": True,
            **extra_body,
            **kwargs,
        }
        call = await self._post(client, body)
        call, retried_for_length = await self._retry_short_reasoning_stream(
            client, body, call
        )
        if call.ok and call.stream_valid is True:
            answer = _stream_text(call.body)
            if not _vision_color_matches(answer):
                return ProbeResult(
                    id="vision",
                    title="图片输入",
                    status="warn",
                    conclusion="图片请求可用，但未正确识别测试图片",
                    detail=(
                        "模型返回了回复，但没有从红、绿、蓝三个选项中识别出图片是红色。"
                        "本次结果不会修改图片能力配置。"
                    ),
                    response=call.summary(),
                )
            return ProbeResult(
                id="vision",
                title="图片输入",
                status="pass",
                conclusion=(
                    "接受图片输入（提高回复长度后）"
                    if retried_for_length
                    else "接受图片输入"
                ),
                detail=(
                    "短回复额度被思考内容耗尽，增加额度后已正确识别红色色块。"
                    if retried_for_length
                    else "已正确识别红色色块。"
                ),
                suggests={"supports_vision": True},
            )
        fields, raw_message = extract_http_error(call.error_body)
        image_error = f"{fields.get('code')} {fields.get('type')} {raw_message}"
        if (
            call.access_blocked
            or call.status_code not in {400, 404}
            or not _message_indicates_image_input_unsupported(image_error)
        ):
            return ProbeResult(
                id="vision",
                title="图片输入",
                status="warn",
                conclusion="本次图片回复未完成，暂时无法确认图片能力",
                detail=(
                    f"{_error_message(call)}。请稍后重新检测；本次结果不会修改图片能力配置。"
                ),
                response=call.summary(),
            )
        return ProbeResult(
            id="vision",
            title="图片输入",
            status="warn",
            conclusion="服务明确拒绝图片输入，将按纯文本模型处理",
            detail=_error_message(call),
            response=call.summary(),
            suggests={"supports_vision": False},
        )


__all__ = [
    "ModelProbeRunner",
    "ProbeReport",
    "ProbeResult",
    "ReasoningLevel",
    "suggest_dialect_for_probe",
]
