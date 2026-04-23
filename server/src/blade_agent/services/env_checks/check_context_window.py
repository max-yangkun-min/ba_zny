"""手动探测模型可接受的最大上下文长度（基于真实 usage 观测）。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from inspect import isawaitable
from time import perf_counter

import httpx

from blade_agent.host.llm.config import EngineConfig

from ._common import CheckResult, build_auth_headers, build_chat_url, model_config, new_client

_MAX_PROBE_TOKENS = 262_144
_MIN_PROBE_TOKENS = 2_048
_BINARY_SEARCH_STOP_GAP = 2_048
_REQUEST_TIMEOUT_SECONDS = 1800
_PROBE_TIMEOUT_RETRIES = 1
_PROBE_WORD = "probe"
_TARGET_MARGIN_TOKENS = 1
_TARGET_PROBE_ROUNDS = 2
_AUTO_TARGET_MIN_TOTAL_TOKENS = 32_768

_OVERFLOW_HINTS = (
    "context length",
    "maximum context length",
    "context_length_exceeded",
    "too many tokens",
    "prompt is too long",
    "token limit",
    "max input tokens",
)

ProgressReporter = Callable[[dict[str, object]], Awaitable[None] | None]


def _build_probe_text(target_units: int) -> str:
    # 使用固定短词重复，避免 w123 这类模式在不同 tokenizer 下被异常拆分。
    return " ".join([_PROBE_WORD] * target_units)


def _safe_int(value: object) -> int | None:
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return int(text)
    return None


def _extract_error_text_from_payload(data: dict[str, object]) -> str:
    error = data.get("error")
    if isinstance(error, dict):
        message = error.get("message")
        code = error.get("code")
        parts = [str(message or "").strip(), str(code or "").strip()]
        return " | ".join(p for p in parts if p)
    if isinstance(error, str):
        return error
    return str(data)


def _extract_error_text(exc: httpx.HTTPStatusError) -> str:
    try:
        data = exc.response.json()
    except Exception:
        return exc.response.text
    if isinstance(data, dict):
        return _extract_error_text_from_payload(data)
    return str(data)


def _is_context_overflow(exc: httpx.HTTPStatusError) -> tuple[bool, str]:
    status = exc.response.status_code
    text = _extract_error_text(exc)
    normalized = text.lower()
    if status == 413:
        return True, text
    if any(hint in normalized for hint in _OVERFLOW_HINTS):
        return True, text
    return False, text


def _extract_usage(data: dict[str, object]) -> dict[str, int]:
    usage = data.get("usage")
    if not isinstance(usage, dict):
        return {}
    prompt = _safe_int(usage.get("prompt_tokens"))
    completion = _safe_int(usage.get("completion_tokens"))
    if completion is None:
        completion = _safe_int(usage.get("output_tokens"))
    if prompt is None:
        prompt = _safe_int(usage.get("input_tokens"))
    total = _safe_int(usage.get("total_tokens"))
    if total is None and prompt is not None and completion is not None:
        total = prompt + completion
    result: dict[str, int] = {}
    if prompt is not None:
        result["prompt_tokens"] = prompt
    if completion is not None:
        result["completion_tokens"] = completion
    if total is not None:
        result["total_tokens"] = total
    return result


def _is_context_overflow_text(text: str) -> bool:
    normalized = text.lower()
    return any(hint in normalized for hint in _OVERFLOW_HINTS)


def _pick_target_total_tokens(context_window: int, best_total_tokens: int) -> int:
    if context_window > 0:
        return context_window
    if best_total_tokens < _AUTO_TARGET_MIN_TOTAL_TOKENS:
        return 0
    target = 1
    while target < best_total_tokens:
        target *= 2
    return target


def _estimate_usage_overhead(attempts: list[dict[str, object]]) -> int:
    deltas: list[int] = []
    for attempt in attempts:
        if not bool(attempt.get("ok")):
            continue
        probe_units = _safe_int(attempt.get("probe_units"))
        actual_total = _safe_int(attempt.get("actual_total_tokens"))
        if probe_units is None or actual_total is None:
            continue
        delta = actual_total - probe_units
        if delta > 0:
            deltas.append(delta)
    if not deltas:
        return 0
    return max(deltas)


def _format_latency(milliseconds: int) -> str:
    if milliseconds < 1_000:
        return f"{milliseconds} ms"
    if milliseconds < 60_000:
        seconds = milliseconds / 1_000
        return f"{seconds:.2f} s"
    minutes = milliseconds / 60_000
    return f"{minutes:.2f} min"


async def _probe_once(cfg: EngineConfig, prompt_tokens: int) -> tuple[bool, str, dict[str, int], bool]:
    payload = {
        "model": cfg.model,
        "messages": [
            {
                "role": "user",
                "content": (
                    "Reply with exactly OK.\n"
                    "The following line is only for context length probing:\n"
                    f"{_build_probe_text(prompt_tokens)}"
                ),
            }
        ],
        "max_tokens": 1,
        "temperature": 0,
    }
    try:
        async with new_client(timeout=_REQUEST_TIMEOUT_SECONDS) as client:
            resp = await client.post(
                build_chat_url(cfg),
                json=payload,
                headers=build_auth_headers(cfg),
            )
            resp.raise_for_status()
            data = resp.json()
        if not isinstance(data, dict):
            raise RuntimeError("模型响应格式异常：不是 JSON 对象")
        if data.get("error"):
            # 有些上游会返回 HTTP 200 但 body 中携带 error，此时不能判定为成功。
            error_text = _extract_error_text_from_payload(data)
            if _is_context_overflow_text(error_text):
                return False, error_text, {}, True
            raise RuntimeError(f"模型返回错误: {error_text}")
        return True, "", _extract_usage(data), False
    except httpx.HTTPStatusError as exc:
        is_overflow, reason = _is_context_overflow(exc)
        if is_overflow:
            return False, reason, {}, True
        raise


async def _emit_progress(progress: ProgressReporter | None, payload: dict[str, object]) -> None:
    if progress is None:
        return
    result = progress(payload)
    if isawaitable(result):
        await result


async def run(cfg: EngineConfig, progress: ProgressReporter | None = None) -> CheckResult:
    config = model_config(cfg)
    config["manual_only"] = True
    config["probe_max_tokens"] = _MAX_PROBE_TOKENS
    probe_attempts: list[dict[str, object]] = []

    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")

    attempts = 0
    low = 0
    high = 0
    overflow_detail = ""
    best_prompt_tokens = 0
    best_total_tokens = 0

    async def _record_attempt(
        *,
        probe_units: int,
        ok: bool,
        reason: str,
        usage: dict[str, int],
        phase: str,
        overflow: bool,
        latency_ms: int,
    ) -> None:
        nonlocal attempts, best_prompt_tokens, best_total_tokens
        attempts += 1
        probe_attempt: dict[str, object] = {
            "attempt": attempts,
            "probe_tokens": probe_units,
            "probe_units": probe_units,
            "phase": phase,
            "ok": ok,
            "overflow": overflow,
            "reason": reason if not ok else "",
            "latency_ms": latency_ms,
            "latency": _format_latency(latency_ms),
        }
        if usage:
            probe_attempt["usage"] = usage
            prompt_tokens = usage.get("prompt_tokens")
            total_tokens = usage.get("total_tokens")
            if prompt_tokens is not None:
                probe_attempt["actual_prompt_tokens"] = prompt_tokens
                if prompt_tokens > best_prompt_tokens:
                    best_prompt_tokens = prompt_tokens
            if total_tokens is not None:
                probe_attempt["actual_total_tokens"] = total_tokens
                if total_tokens > best_total_tokens:
                    best_total_tokens = total_tokens
        probe_attempts.append(probe_attempt)
        await _emit_progress(progress, {"probe_attempt": probe_attempt, "probe_attempts": list(probe_attempts)})

    async def _run_probe(probe_units: int, phase: str) -> tuple[bool, str, dict[str, int], bool]:
        for retry in range(_PROBE_TIMEOUT_RETRIES + 1):
            started = perf_counter()
            try:
                ok, reason, usage, overflow = await _probe_once(cfg, probe_units)
                latency_ms = max(0, int((perf_counter() - started) * 1000))
                await _record_attempt(
                    probe_units=probe_units,
                    ok=ok,
                    reason=reason,
                    usage=usage,
                    phase=phase,
                    overflow=overflow,
                    latency_ms=latency_ms,
                )
                return ok, reason, usage, overflow
            except httpx.TimeoutException as exc:
                latency_ms = max(0, int((perf_counter() - started) * 1000))
                if retry < _PROBE_TIMEOUT_RETRIES:
                    continue
                timeout_reason = f"请求超时（>{_REQUEST_TIMEOUT_SECONDS}s）: {exc.__class__.__name__}"
                await _record_attempt(
                    probe_units=probe_units,
                    ok=False,
                    reason=timeout_reason,
                    usage={},
                    phase=phase,
                    overflow=False,
                    latency_ms=latency_ms,
                )
                return False, timeout_reason, {}, False
            except Exception as exc:
                latency_ms = max(0, int((perf_counter() - started) * 1000))
                await _record_attempt(
                    probe_units=probe_units,
                    ok=False,
                    reason=str(exc),
                    usage={},
                    phase=phase,
                    overflow=False,
                    latency_ms=latency_ms,
                )
                raise

        # 理论上不可达，给类型检查兜底。
        return False, "probe failed", {}, False

    target_total_tokens = _pick_target_total_tokens(cfg.context_window, cfg.context_window)
    non_overflow_failure_reason = ""
    phase = "exponential"
    fast_path_used = False

    # 先指数探测，找到 [low(pass), high(fail)] 区间
    current = _MIN_PROBE_TOKENS
    while current <= _MAX_PROBE_TOKENS:
        ok, reason, usage, overflow = await _run_probe(current, phase=phase)
        if ok:
            low = current
            if (
                not fast_path_used
                and target_total_tokens > 0
                and usage.get("total_tokens") is not None
                and phase == "exponential"
            ):
                measured_total = int(usage["total_tokens"])
                usage_overhead = max(0, measured_total - current)
                fast_candidate = max(1, target_total_tokens - usage_overhead - _TARGET_MARGIN_TOKENS)
                fast_candidate = min(fast_candidate, _MAX_PROBE_TOKENS)
                if fast_candidate > current:
                    current = fast_candidate
                    phase = "target_fast_path"
                    fast_path_used = True
                    continue
            current *= 2
            phase = "exponential"
            continue
        if overflow:
            high = current
            overflow_detail = reason
            break
        non_overflow_failure_reason = reason
        break

    if non_overflow_failure_reason:
        config["attempts"] = attempts
        config["probe_attempts"] = probe_attempts
        return ("fail", f"探测中断: {non_overflow_failure_reason}", config, "稍后重试，或检查模型服务日志")

    # 如果直到上限都未触发溢出，则给出下界
    if high == 0:
        config["attempts"] = attempts
        config["estimated_max_probe_units"] = low
        config["estimated_max_prompt_tokens"] = best_prompt_tokens or low
        if best_total_tokens > 0:
            config["estimated_max_total_tokens"] = best_total_tokens
        config["detected_as_lower_bound"] = True
        config["probe_attempts"] = probe_attempts
        if best_total_tokens > 0:
            message = f"未触发长度上限，当前至少通过 total_tokens={best_total_tokens:,}（下界）"
        elif best_prompt_tokens > 0:
            message = f"未触发长度上限，当前至少通过 prompt_tokens={best_prompt_tokens:,}（下界）"
        else:
            message = f"未触发长度上限，模型至少支持约 {low:,} 探测单元输入（下界）"
        return (
            "pass",
            message,
            config,
            "",
        )

    # 二分收敛上界
    while high - low > _BINARY_SEARCH_STOP_GAP:
        mid = (low + high) // 2
        ok, reason, _usage, overflow = await _run_probe(mid, phase="binary")
        if ok:
            low = mid
            continue
        if overflow:
            high = mid
            overflow_detail = reason or overflow_detail
            continue
        non_overflow_failure_reason = reason
        break

    if non_overflow_failure_reason:
        config["attempts"] = attempts
        config["estimated_max_probe_units"] = low
        config["probe_attempts"] = probe_attempts
        return ("fail", f"探测中断: {non_overflow_failure_reason}", config, "稍后重试，或检查模型服务日志")

    usage_overhead = _estimate_usage_overhead(probe_attempts)
    target_total_tokens = _pick_target_total_tokens(cfg.context_window, best_total_tokens)
    if target_total_tokens > 0 and best_total_tokens > 0:
        config["target_total_tokens"] = target_total_tokens
        config["estimated_usage_over_probe_units"] = usage_overhead
        config["target_margin_tokens"] = _TARGET_MARGIN_TOKENS
        tried_units = {
            _safe_int(attempt.get("probe_units"))
            for attempt in probe_attempts
            if _safe_int(attempt.get("probe_units")) is not None
        }
        candidate = max(1, target_total_tokens - usage_overhead - _TARGET_MARGIN_TOKENS)
        candidate = min(candidate, _MAX_PROBE_TOKENS)
        rounds = 0
        while rounds < _TARGET_PROBE_ROUNDS and candidate not in tried_units:
            rounds += 1
            ok, reason, usage, overflow = await _run_probe(candidate, phase="target_calibration")
            tried_units.add(candidate)
            if ok:
                low = max(low, candidate)
                actual_total = usage.get("total_tokens")
                if actual_total is None:
                    break
                gap = target_total_tokens - actual_total
                if gap <= _TARGET_MARGIN_TOKENS:
                    break
                # 成功后再追一轮，把实际 total_tokens 往目标值再贴近一些。
                step = max(1, gap - _TARGET_MARGIN_TOKENS)
                candidate = min(_MAX_PROBE_TOKENS, candidate + step)
                continue
            if overflow:
                high = candidate if high == 0 else min(high, candidate)
                overflow_detail = reason or overflow_detail
                # 溢出后后退一格，再补测一轮。
                candidate = max(low + 1, candidate - max(64, _BINARY_SEARCH_STOP_GAP // 2))
                if candidate <= low:
                    break
                continue
            non_overflow_failure_reason = reason
            break

    if non_overflow_failure_reason:
        config["attempts"] = attempts
        config["estimated_max_probe_units"] = low
        config["probe_attempts"] = probe_attempts
        return ("fail", f"探测中断: {non_overflow_failure_reason}", config, "稍后重试，或检查模型服务日志")

    config["attempts"] = attempts
    config["estimated_max_probe_units"] = low
    config["estimated_max_prompt_tokens"] = best_prompt_tokens or low
    if best_total_tokens > 0:
        config["estimated_max_total_tokens"] = best_total_tokens
    config["first_overflow_probe_units"] = high
    config["first_overflow_probe_tokens"] = high
    config["probe_attempts"] = probe_attempts
    if overflow_detail:
        config["overflow_detail"] = overflow_detail

    if best_total_tokens > 0:
        message = f"已验证可通过 total_tokens 约 {best_total_tokens:,}（首次失败探测单元约 {high:,}）"
    elif best_prompt_tokens > 0:
        message = f"已验证可通过 prompt_tokens 约 {best_prompt_tokens:,}（首次失败探测单元约 {high:,}）"
    else:
        message = f"估算模型最大输入长度约为 {low:,} 探测单元（超过约 {high:,} 开始溢出）"
    return (
        "pass",
        message,
        config,
        "",
    )
