"""Thinking-format and reasoning-level probes."""

from __future__ import annotations

import asyncio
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


class ThinkingProbeMixin:
    """Probe methods mixed into ``ModelProbeRunner``."""

    async def _probe_thinking_format(self, client: httpx.AsyncClient) -> ProbeResult:
        """Find the request format that actually controls this model's thinking."""
        attempts: list[dict[str, Any]] = []
        producers: list[tuple[str, str, ProbeCall]] = []

        for name, dialect_id, compat in thinking_candidates(self._dialect_hint):
            if dialect_id == self._dialect_hint:
                call, on_level = await self._probe_thinking_on_for_format(
                    client, compat
                )
            else:
                extra_body, kwargs = compat.build_thinking_params(True)
                call = await self._post(
                    client, self._thinking_body(extra_body, kwargs)
                )
                on_level = None
            produced = bool(call.ok and stream_has_reasoning(call.body))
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
                    if "reasoning is mandatory" in error_message(off_call).lower():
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

        for name, dialect_id, call in producers:
            compat = compat_for_format(name)
            extra_body, kwargs = compat.build_thinking_params(False)
            off_call = await self._post(client, self._thinking_body(extra_body, kwargs))
            controls = bool(
                off_call.ok
                and off_call.stream_valid is True
                and not stream_has_reasoning(off_call.body)
            )
            for attempt in attempts:
                if attempt["format"] == name:
                    attempt["off_removes_reasoning"] = controls
            if not controls:
                if "reasoning is mandatory" in error_message(off_call).lower():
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
                },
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
            suggests={"thinking_request_format": "none"},
        )

    def _thinking_body(
        self,
        extra_body: dict[str, Any],
        kwargs: dict[str, Any],
    ) -> dict[str, Any]:
        return {
            **self._base_body("Think briefly, then reply with the word ok."),
            **self._limit(256),
            "stream": True,
            **extra_body,
            **kwargs,
        }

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
            last_call = await self._post(
                client, self._thinking_body(extra_body, kwargs)
            )
            last_level = level
            if last_call.ok and stream_has_reasoning(last_call.body):
                return last_call, level
        assert last_call is not None
        return last_call, last_level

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
        semaphore = asyncio.Semaphore(3)

        async def probe_level(
            level: ReasoningLevel,
        ) -> tuple[ReasoningLevel, str | None, dict[str, Any]]:
            if level == "off":
                if not off_supported:
                    return level, None, {
                        "level": level,
                        "status": "unsupported",
                        "reason": "模型拒绝关闭思考",
                    }
                provider_value = "none"
                extra_body, kwargs = compat.build_thinking_params(False)
            else:
                provider_value = provider_values.get(level)
                if provider_value is None:
                    return level, None, {
                        "level": level,
                        "status": "unsupported",
                        "reason": "当前请求格式没有该档位",
                    }
                extra_body, kwargs = compat.build_thinking_params(
                    True, level, provider_value
                )
            body = {
                **self._thinking_body(extra_body, kwargs),
                "stream": True,
            }
            async with semaphore:
                call = await self._post(client, body)
                attempt_count = 1
                if reasoning_level_call_is_retryable(call):
                    call = await self._post(client, body)
                    attempt_count += 1
            reasoning_returned = stream_has_reasoning(call.body)
            request_completed = bool(call.ok and call.stream_valid)
            supported = bool(
                request_completed
                and (not reasoning_returned if level == "off" else True)
            )
            inconclusive = bool(
                not request_completed and call.status_code not in {400, 422}
            )
            reason = ""
            if supported and level != "off" and not reasoning_returned:
                reason = (
                    "请求已正常完成；模型本次未输出可观察推理，"
                    "可能使用了自适应思考"
                )
            elif inconclusive:
                reason = "服务临时失败，本次无法确认；保留该候选档位"
            elif not supported:
                reason = error_message(call)
            status = (
                "supported"
                if supported
                else "inconclusive"
                if inconclusive
                else "unsupported"
            )
            return level, provider_value if supported else None, {
                "level": level,
                "provider_value": provider_value,
                "status": status,
                "attempt_count": attempt_count,
                "request_completed": request_completed,
                "reasoning_returned": reasoning_returned,
                "reason": reason,
                "response": call.summary(),
            }

        results = await asyncio.gather(
            *(probe_level(level) for level in REASONING_LEVELS)
        )
        level_map = {level: value for level, value, _attempt in results}
        attempts = [attempt for _level, _value, attempt in results]
        return level_map, attempts

    @staticmethod
    def _verified_reasoning_suggestions(
        level_map: dict[str, str | None],
    ) -> dict[str, Any]:
        # 思考档位探测只判断思考选项。模型是否能用于聊天由基础流式
        # 回复探针单独决定，不能因为没有验证出档位就禁用整个模型。
        return {"reasoning_effort_map": level_map}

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
        if not call.ok:
            message = error_message(call)
            if "reasoning is mandatory" in message.lower():
                return ProbeResult(
                    id="thinking_off",
                    title="关闭思考",
                    status="warn",
                    conclusion="该模型必须开启思考，已建议移除关闭选项",
                    detail=message,
                    response=call.summary(),
                    suggests={"reasoning_effort_map": {"off": None}},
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
            )
        return ProbeResult(
            id="thinking_off",
            title="关闭思考",
            status="pass",
            conclusion="关闭思考确实生效",
            response=call.summary(),
        )


__all__ = ["ThinkingProbeMixin"]
