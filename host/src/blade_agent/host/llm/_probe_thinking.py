"""Thinking-format and reasoning-level probes."""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import Any

import httpx

from ._probe_support import (
    ProbeCall,
    ProbeResult,
    compat_for_format,
    error_message,
    reasoning_level_call_is_retryable,
    stream_has_reasoning,
    stream_reasoning_field,
    thinking_candidates,
)
from .compat import OpenAICompat, REASONING_LEVELS, ReasoningLevel
from .errors import extract_http_error

_THINKING_PROBE_CONCURRENCY = 3
_REASONING_LEVEL_RETRY_TOKENS: dict[ReasoningLevel, int] = {
    "off": 512,
    "minimal": 512,
    "low": 512,
    "medium": 1024,
    "high": 2048,
    "xhigh": 4096,
    "max": 8192,
}


def _transient_retry_needs_backoff(call: ProbeCall) -> bool:
    return bool(
        call.status_code is None
        or not call.access_blocked and (call.status_code in {408, 409, 425, 429} or call.status_code >= 500)
    )


class ThinkingProbeMixin:
    """Probe methods mixed into ``ModelProbeRunner``."""

    async def _probe_thinking_format(self, client: httpx.AsyncClient) -> ProbeResult:
        """Find the request format that actually controls this model's thinking."""
        attempts: list[dict[str, Any]] = []
        producers: list[tuple[str, str, ProbeCall]] = []
        off_calls: dict[str, ProbeCall] = {}
        on_calls: list[ProbeCall] = []

        candidates = thinking_candidates(self._dialect_hint)
        hinted = next(
            (
                candidate
                for candidate in candidates
                if candidate[1] == self._dialect_hint
            ),
            None,
        )

        if hinted is not None:
            name, dialect_id, compat = hinted
            call, on_level = await self._probe_thinking_on_for_format(client, compat)
            on_calls.append(call)
            produced = bool(call.ok and call.stream_valid is True and stream_has_reasoning(call.body))
            attempts.append(
                {
                    "format": name,
                    "dialect": dialect_id,
                    "on_level": on_level,
                    "status_code": call.status_code,
                    "reasoning_returned": produced,
                }
            )
            if produced:
                producers.append((name, dialect_id, call))
                if dialect_id == self._dialect_hint:
                    off_extra, off_kwargs = compat.build_thinking_params(False)
                    off_call = await self._post(
                        client, self._thinking_body(off_extra, off_kwargs)
                    )
                    if reasoning_level_call_is_retryable(off_call):
                        await self._backoff_before_retry((off_call,))
                        off_call = await self._post(
                            client, self._thinking_body(off_extra, off_kwargs)
                        )
                    off_calls[name] = off_call
                    controls = bool(
                        off_call.ok
                        and off_call.stream_valid is True
                        and not stream_has_reasoning(off_call.body)
                    )
                    attempts[-1]["off_removes_reasoning"] = controls
                    if controls:
                        level_map, level_attempts = await self._probe_reasoning_levels(
                            client, compat, off_supported=True
                        )
                        return ProbeResult(
                            id="thinking_format",
                            title="思考请求格式",
                            status="pass",
                            conclusion=f"命中 {name}：开启后出现推理，关闭后推理消失",
                            detail=(
                                f"推理字段：{stream_reasoning_field(call.body)}；"
                                f"建议方言：{dialect_id}。"
                            ),
                            request={
                                "attempts": attempts,
                                "level_attempts": level_attempts,
                            },
                            response=call.summary(),
                            suggests={
                                "thinking_request_format": name,
                                "reasoning_field": stream_reasoning_field(call.body),
                                "dialect": dialect_id,
                                **self._verified_reasoning_suggestions(level_map),
                            },
                            thinking_off_supported=True,
                        )
                    if off_call.parameter_rejected and "reasoning is mandatory" in error_message(off_call).lower():
                        level_map, level_attempts = await self._probe_reasoning_levels(
                            client, compat, off_supported=False
                        )
                        return ProbeResult(
                            id="thinking_format",
                            title="思考请求格式",
                            status="warn",
                            conclusion=f"命中 {name}：该模型必须开启思考",
                            detail=error_message(off_call),
                            request={
                                "attempts": attempts,
                                "level_attempts": level_attempts,
                            },
                            response=off_call.summary(),
                            suggests={
                                "thinking_request_format": name,
                                "reasoning_field": stream_reasoning_field(call.body),
                                "dialect": dialect_id,
                                **self._verified_reasoning_suggestions(level_map),
                            },
                            thinking_off_supported=False,
                        )

        remaining = [candidate for candidate in candidates if candidate is not hinted]
        semaphore = asyncio.Semaphore(_THINKING_PROBE_CONCURRENCY)

        async def probe_candidate(
            candidate: tuple[str, str, OpenAICompat],
        ) -> tuple[str, str, ProbeCall]:
            name, dialect_id, compat = candidate
            extra_body, kwargs = compat.build_thinking_params(True)
            async with semaphore:
                call = await self._post(client, self._thinking_body(extra_body, kwargs))
            return name, dialect_id, call

        candidate_results = list(
            await asyncio.gather(
                *(probe_candidate(candidate) for candidate in remaining)
            )
        )
        await self._backoff_before_retry(result[2] for result in candidate_results)
        for index, result in enumerate(candidate_results):
            if reasoning_level_call_is_retryable(result[2]):
                candidate_results[index] = await probe_candidate(remaining[index])

        for name, dialect_id, call in candidate_results:
            on_calls.append(call)
            produced = bool(call.ok and call.stream_valid is True and stream_has_reasoning(call.body))
            attempts.append(
                {
                    "format": name,
                    "dialect": dialect_id,
                    "on_level": None,
                    "status_code": call.status_code,
                    "reasoning_returned": produced,
                }
            )
            if produced:
                producers.append((name, dialect_id, call))

        async def probe_off(
            producer: tuple[str, str, ProbeCall],
        ) -> tuple[str, ProbeCall]:
            name, _dialect_id, _call = producer
            compat = compat_for_format(name)
            extra_body, kwargs = compat.build_thinking_params(False)
            async with semaphore:
                off_call = await self._post(
                    client, self._thinking_body(extra_body, kwargs)
                )
            return name, off_call

        pending_off_producers = [
            producer for producer in producers if producer[0] not in off_calls
        ]
        pending_off_results = list(
            await asyncio.gather(
                *(probe_off(producer) for producer in pending_off_producers)
            )
        )
        await self._backoff_before_retry(result[1] for result in pending_off_results)
        for index, result in enumerate(pending_off_results):
            if reasoning_level_call_is_retryable(result[1]):
                pending_off_results[index] = await probe_off(
                    pending_off_producers[index]
                )
        off_calls.update(pending_off_results)

        for name, dialect_id, call in producers:
            compat = compat_for_format(name)
            off_call = off_calls[name]
            controls = bool(
                off_call.ok
                and off_call.stream_valid is True
                and not stream_has_reasoning(off_call.body)
            )
            for attempt in attempts:
                if attempt["format"] == name:
                    attempt["off_removes_reasoning"] = controls
            if not controls:
                if off_call.parameter_rejected and "reasoning is mandatory" in error_message(off_call).lower():
                    level_map, level_attempts = await self._probe_reasoning_levels(
                        client, compat, off_supported=False
                    )
                    return ProbeResult(
                        id="thinking_format",
                        title="思考请求格式",
                        status="warn",
                        conclusion=f"命中 {name}：该模型必须开启思考",
                        detail=error_message(off_call),
                        request={
                            "attempts": attempts,
                            "level_attempts": level_attempts,
                        },
                        response=off_call.summary(),
                        suggests={
                            "thinking_request_format": name,
                            "reasoning_field": stream_reasoning_field(call.body),
                            "dialect": dialect_id,
                            "thinking_off_mode": "unsupported",
                            **self._verified_reasoning_suggestions(level_map),
                        },
                        thinking_off_supported=False,
                    )
                continue
            level_map, level_attempts = await self._probe_reasoning_levels(
                client, compat, off_supported=True
            )
            return ProbeResult(
                id="thinking_format",
                title="思考请求格式",
                status="pass",
                conclusion=f"命中 {name}：开启后出现推理，关闭后推理消失",
                detail=(
                    f"推理字段：{stream_reasoning_field(call.body)}；建议方言：{dialect_id}。"
                    + (
                        f"注意：{len(producers)} 种格式都返回了推理内容"
                        "（该模型默认就在思考），因此命中是靠关掉后推理是否消失验证的，"
                        "而不是靠有没有返回推理。"
                        if len(producers) > 1
                        else ""
                    )
                ),
                request={
                    "attempts": attempts,
                    "level_attempts": level_attempts,
                },
                response=call.summary(),
                suggests={
                    "thinking_request_format": name,
                    "reasoning_field": stream_reasoning_field(call.body),
                    "dialect": dialect_id,
                    **self._verified_reasoning_suggestions(level_map),
                },
                thinking_off_supported=True,
            )

        failed_off = next(
            (call for call in off_calls.values() if not call.ok or call.stream_valid is not True),
            None,
        )
        if failed_off is not None:
            return ProbeResult(
                id="thinking_format", title="思考请求格式", status="warn",
                conclusion="开启思考后收到推理，关闭思考未能验证",
                detail=error_message(failed_off), request={"attempts": attempts},
                response=failed_off.summary(),
            )
        if producers:
            name, dialect_id, call = producers[0]
            return ProbeResult(
                id="thinking_format",
                title="思考请求格式",
                status="warn",
                conclusion=f"模型会输出推理，但没有一种格式能关掉它（最接近的是 {name}）",
                detail=(
                    "代理层可能忽略了思考开关。此时关闭思考的设置不会真正生效，"
                    "但推理内容的解析和回放仍按该格式处理。"
                ),
                request={"attempts": attempts},
                response=call.summary(),
                suggests={
                    "thinking_request_format": name,
                    "reasoning_field": stream_reasoning_field(call.body),
                    "dialect": dialect_id,
                    "supports_reasoning": True,
                },
            )

        if on_calls and not any(call.ok and call.stream_valid is True for call in on_calls):
            failure = next(
                (call for call in on_calls if not call.ok and not call.parameter_rejected),
                next((call for call in on_calls if not call.ok), on_calls[0]),
            )
            return ProbeResult(
                id="thinking_format", title="思考请求格式", status="fail",
                conclusion=error_message(failure), request={"attempts": attempts},
                response=failure.summary(),
            )

        judged_by = "响应内容" if self._strict is False else "报错与否 + 响应内容"
        return ProbeResult(
            id="thinking_format",
            title="思考请求格式",
            status="warn",
            conclusion="没有一种格式让模型返回推理内容",
            detail=(
                f"判定依据：{judged_by}。该模型可能本身不输出推理，"
                "或代理层已经把推理内容裁掉。保守起见不发送任何思考参数。"
            ),
            request={"attempts": attempts},
            suggests={
                "thinking_request_format": "none",
            },
        )

    def _thinking_body(
        self,
        extra_body: dict[str, Any],
        kwargs: dict[str, Any],
        reasoning_level: ReasoningLevel | None = None,
    ) -> dict[str, Any]:
        requested_level = reasoning_level or "the configured level"
        prompt = (
            "Your reasoning capability and effort level are being tested. "
            "If you have reasoning capability, you MUST reason before answering. "
            f"The requested reasoning effort is {requested_level}. "
            "Use reasoning whose depth and length match that effort, and identify "
            "the requested effort level in the reasoning process. "
            "Always leave enough response budget for the final answer. "
            "After reasoning, reply with the single word ok."
        )
        return {
            **self._base_body(prompt),
            **self._limit(256),
            "stream": True,
            **extra_body,
            **kwargs,
        }

    async def _backoff_before_retry(self, calls: Iterable[ProbeCall]) -> None:
        if self._retry_backoff <= 0:
            return
        if any(_transient_retry_needs_backoff(call) for call in calls):
            await asyncio.sleep(self._retry_backoff)

    def _reasoning_retry_token_limit(self, level: ReasoningLevel) -> int:
        retry_limit = _REASONING_LEVEL_RETRY_TOKENS[level]
        if self._max_output_tokens is not None:
            retry_limit = min(retry_limit, self._max_output_tokens)
        return retry_limit

    async def _probe_thinking_on_for_format(
        self,
        client: httpx.AsyncClient,
        compat: OpenAICompat,
    ) -> tuple[ProbeCall, ReasoningLevel | None]:
        """Find one usable on-level before testing the complete level matrix."""
        provider_values = dict(compat.thinking_levels)
        if not provider_values:
            extra_body, kwargs = compat.build_thinking_params(True)
            return (
                await self._post(client, self._thinking_body(extra_body, kwargs)),
                None,
            )
        last_call: ProbeCall | None = None
        last_level: ReasoningLevel | None = None
        completed: tuple[ProbeCall, ReasoningLevel] | None = None
        preferred_levels: tuple[ReasoningLevel, ...] = (
            "low",
            "medium",
            "high",
            "minimal",
            "xhigh",
            "max",
        )
        for level in preferred_levels:
            provider_value = provider_values.get(level)
            if provider_value is None:
                continue
            extra_body, kwargs = compat.build_thinking_params(
                True, level, provider_value
            )
            body = self._thinking_body(extra_body, kwargs, level)
            last_call = await self._post(client, body)
            if reasoning_level_call_is_retryable(last_call):
                await self._backoff_before_retry((last_call,))
                if last_call.ok and self._stream_ended_by_length(last_call) and stream_has_reasoning(last_call.body):
                    body = {**body, **self._limit(self._reasoning_retry_token_limit(level))}
                last_call = await self._post(client, body)
            last_level = level
            if last_call.ok and last_call.stream_valid is True:
                if stream_has_reasoning(last_call.body):
                    return last_call, level
                completed = (last_call, level)
            elif last_call.access_blocked:
                break
        assert last_call is not None
        return completed or (last_call, last_level)

    async def _probe_reasoning_levels(
        self,
        client: httpx.AsyncClient,
        compat: OpenAICompat,
        *,
        off_supported: bool,
    ) -> tuple[dict[str, str | None], list[dict[str, Any]]]:
        """Verify that each user-visible level can complete a real chat request."""
        await self._emit_progress(6, "逐档验证思考强度", None)
        provider_values = dict(compat.thinking_levels)
        if not provider_values:
            provider_values["medium"] = "medium"
        semaphore = asyncio.Semaphore(_THINKING_PROBE_CONCURRENCY)

        async def probe_level(
            level: ReasoningLevel,
            token_limit: int = 256,
        ) -> tuple[ReasoningLevel, str | None, dict[str, Any], ProbeCall | None]:
            if level == "off":
                if not off_supported:
                    return (
                        level,
                        None,
                        {
                            "level": level,
                            "status": "unsupported",
                            "reason": "模型拒绝关闭思考",
                        },
                        None,
                    )
                provider_value = "none"
                extra_body, kwargs = compat.build_thinking_params(False)
            else:
                provider_value = provider_values.get(level)
                if provider_value is None:
                    return (
                        level,
                        None,
                        {
                            "level": level,
                            "status": "unsupported",
                            "reason": "当前请求格式没有该档位",
                        },
                        None,
                    )
                extra_body, kwargs = compat.build_thinking_params(
                    True, level, provider_value
                )
            body = {
                **self._thinking_body(extra_body, kwargs, level),
                **self._limit(token_limit),
                "stream": True,
            }
            async with semaphore:
                call = await self._post(client, body)
            reasoning_returned = stream_has_reasoning(call.body)
            request_completed = bool(call.ok and call.stream_valid)
            supported = bool(
                request_completed
                and (not reasoning_returned if level == "off" else True)
            )
            fields, message = extract_http_error(call.error_body)
            rejection = " ".join(str(fields.get(key) or "") for key in ("code", "type", "param"))
            level_rejected = call.parameter_rejected and any(
                hint in f"{rejection} {message}".lower()
                for hint in ("reasoning", "effort", "thinking", "valid level", "思考", "推理")
            )
            inconclusive = not request_completed and not level_rejected
            reason = ""
            if supported and level != "off" and not reasoning_returned:
                reason = (
                    "请求已正常完成；模型本次未输出可观察推理，可能使用了自适应思考"
                )
            elif not supported:
                reason = "关闭请求成功，但仍返回推理内容" if request_completed else error_message(call)
            status = (
                "supported"
                if supported
                else "inconclusive"
                if inconclusive
                else "unsupported"
            )
            return (
                level,
                provider_value if supported else None,
                {
                    "level": level,
                    "provider_value": provider_value,
                    "status": status,
                    "attempt_count": 1,
                    "request_completed": request_completed,
                    "reasoning_returned": reasoning_returned,
                    "reason": reason,
                    "response": call.summary(),
                },
                call,
            )

        results = list(
            await asyncio.gather(*(probe_level(level) for level in REASONING_LEVELS))
        )
        await self._backoff_before_retry(
            call for _level, _value, _attempt, call in results if call is not None
        )
        for index, (level, _value, _attempt, call) in enumerate(results):
            if call is not None and reasoning_level_call_is_retryable(call):
                retry_limit = 256
                if (
                    call.ok
                    and call.stream_valid is False
                    and stream_has_reasoning(call.body)
                    and self._stream_ended_by_length(call)
                ):
                    retry_limit = self._reasoning_retry_token_limit(level)
                retried = await probe_level(level, retry_limit)
                retried[2]["attempt_count"] = 2
                results[index] = retried
        level_map = {
            level: value
            for level, value, attempt, _call in results
            if attempt["status"] != "inconclusive"
        }
        attempts = [attempt for _level, _value, attempt, _call in results]
        return level_map, attempts

    @staticmethod
    def _verified_reasoning_suggestions(
        level_map: dict[str, str | None],
    ) -> dict[str, Any]:
        return {"supports_reasoning": True, "reasoning_effort_map": level_map}

    async def _probe_thinking_off(
        self,
        client: httpx.AsyncClient,
        thinking_format: str | None,
    ) -> ProbeResult:
        if not thinking_format or thinking_format == "none":
            return ProbeResult(
                id="thinking_off",
                title="关闭思考",
                status="skip",
                conclusion="未探测到思考格式，无需验证关闭",
            )
        compat = compat_for_format(thinking_format)
        extra_body, kwargs = compat.build_thinking_params(False)
        body = self._thinking_body(extra_body, kwargs)
        call = await self._post(client, body)
        if not call.ok or call.stream_valid is not True:
            message = error_message(call)
            if call.parameter_rejected and "reasoning is mandatory" in message.lower():
                return ProbeResult(
                    id="thinking_off",
                    title="关闭思考",
                    status="warn",
                    conclusion="该模型必须开启思考，已建议移除关闭选项",
                    detail=message,
                    response=call.summary(),
                    suggests={
                        "thinking_off_mode": "unsupported",
                        "reasoning_effort_map": {"off": None},
                    },
                )
            return ProbeResult(
                id="thinking_off",
                title="关闭思考",
                status="warn",
                conclusion="关闭思考的请求被拒绝",
                detail=message,
                response=call.summary(),
            )
        if stream_has_reasoning(call.body):
            return ProbeResult(
                id="thinking_off",
                title="关闭思考",
                status="warn",
                conclusion="发送了关闭参数，模型仍在输出推理",
                detail="代理层可能忽略了该参数，关闭思考的设置不会真正生效。",
                response=call.summary(),
                suggests={"thinking_off_mode": "unsupported"},
            )
        return ProbeResult(
            id="thinking_off",
            title="关闭思考",
            status="pass",
            conclusion="关闭思考确实生效",
            response=call.summary(),
        )


__all__ = ["ThinkingProbeMixin"]
