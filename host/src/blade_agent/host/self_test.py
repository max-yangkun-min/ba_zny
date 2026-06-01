"""Deep self-test helpers for Blade Agent."""

from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from blade_agent.core.runtime.types import LLMRequestConfig

from ._engine_helpers import resolve_builtin_skills_dir
from .llm.config import get_ssl_verify

_SERVICE_NAME = "blade-agent"
_SELF_TEST_SESSION_ID = "__self_test__"
_LOCAL_SMOKE_SKILL_ID = "builtin/系统冒烟测试-未连接技能商店"
_REGISTRY_SMOKE_SKILL_ID = "builtin/系统冒烟测试-已连接技能商店"
_SMOKE_SKILL_ID_BY_REGISTRY_STATUS = {
    "healthy": _REGISTRY_SMOKE_SKILL_ID,
    "unhealthy": _LOCAL_SMOKE_SKILL_ID,
}
_SMOKE_TOOL_NAME = "run_system_self_check"
_SMOKE_INPUT_PROMPT_TEMPLATE = (
    "现在正在进行系统的自检，上一步的自检结果如下。"
    "请根据自检结果决定是使用未连接技能商店的系统冒烟测试，"
    "还是已连接技能商店的系统冒烟测试。然后返回机器可读的测试结果。\n\n"
    "{registry_detail}"
)
_MAX_DETAIL_LENGTH = 4000
_SECRET_PATTERNS = (
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE),
    re.compile(r"sk-[A-Za-z0-9._-]+"),
)


@dataclass(frozen=True, slots=True)
class SelfTestStep:
    name: str
    latency_ms: int
    detail: str
    status: str = "healthy"

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "latency_ms": self.latency_ms,
            "detail": self.detail,
            "status": self.status,
        }


@dataclass(frozen=True, slots=True)
class SelfTestResult:
    service: str
    status: str
    steps: list[SelfTestStep]
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "service": self.service,
            "status": self.status,
            "steps": [step.to_dict() for step in self.steps],
            "error": self.error,
        }


async def run_engine_self_test(engine: Any) -> dict[str, Any]:
    """Run Blade Agent deep self checks and return a stable JSON-ready payload."""
    llm_step = await _run_step("大模型响应", lambda: _check_llm(engine), timeout=30)
    registry_step = await _run_step("Skill Registry 连通", lambda: _check_skill_registry(engine), timeout=20)
    smoke_step = await _run_step(
        "内置自检 Skill",
        lambda: _check_builtin_smoke_skill(engine, registry_step),
        timeout=20,
    )
    steps = [llm_step, registry_step, smoke_step]
    return SelfTestResult(
        service=_SERVICE_NAME,
        status=_overall_status(steps),
        steps=steps,
        error=None,
    ).to_dict()


async def _run_step(
    name: str,
    action: Any,
    *,
    timeout: float,
) -> SelfTestStep:
    start = time.monotonic()
    try:
        detail = await asyncio.wait_for(action(), timeout=timeout)
        step_status = "healthy"
        if isinstance(detail, StepOutcome):
            step_status = detail.status
            detail = detail.detail
        return SelfTestStep(
            name=name,
            latency_ms=_elapsed_ms(start),
            detail=_safe_detail(detail),
            status=step_status,
        )
    except Exception as exc:
        return SelfTestStep(
            name=name,
            latency_ms=_elapsed_ms(start),
            detail=_safe_detail(_exception_detail(exc)),
            status="unhealthy",
        )


@dataclass(frozen=True, slots=True)
class StepOutcome:
    status: str
    detail: str


async def _check_llm(engine: Any) -> str:
    profile = getattr(engine, "_profile", None)
    model = getattr(profile, "model", None) or getattr(engine, "model", "") or "default"
    context_window = int(getattr(profile, "context_window", 0) or 0)
    response = await engine._llm.complete(
        [{"role": "user", "content": "请只回复 OK"}],
        config=LLMRequestConfig(
            model=model,
            enable_thinking=False,
            context_window=context_window,
        ),
    )
    if not isinstance(response, dict):
        raise RuntimeError("大模型返回格式不是对象")
    content = response.get("content")
    tool_calls = response.get("tool_calls")
    if isinstance(content, str) and content.strip():
        return f"{model} → {content.strip()[:80]}"
    if isinstance(tool_calls, list) and tool_calls:
        return f"{model} → 返回 {len(tool_calls)} 个工具调用"
    raise RuntimeError("大模型返回空响应")


async def _check_skill_registry(engine: Any) -> str:
    registry = engine.skill_registry
    remote_configured = bool(getattr(registry, "remote_configured", False))
    if not remote_configured:
        raise RuntimeError("Skill Registry 未配置，技能商店能力不可用")

    registry_url = str(getattr(registry, "_registry_url", "") or "").rstrip("/")
    if not registry_url:
        raise RuntimeError("Skill Registry URL 为空")

    params = {"q": "PPT生成与编辑", "limit": "1"}
    async with httpx.AsyncClient(verify=get_ssl_verify(), timeout=20) as client:
        response = await client.get(f"{registry_url}/api/skills/search", params=params)

    if response.status_code in {401, 403}:
        return f"remote_configured=true, remote_connected=true, status={response.status_code}, 需要授权"
    response.raise_for_status()
    return f"remote_configured=true, remote_connected=true, status={response.status_code}"


async def _check_builtin_smoke_skill(engine: Any, registry_step: SelfTestStep) -> str:
    skill_id = _SMOKE_SKILL_ID_BY_REGISTRY_STATUS.get(registry_step.status, _LOCAL_SMOKE_SKILL_ID)
    prompt = _build_smoke_input_prompt(registry_step)
    skill_dir = _resolve_smoke_skill_dir(engine, skill_id)
    session_dir = engine.session_manager.sandbox_workspace_for_session(_SELF_TEST_SESSION_ID)
    session_dir.mkdir(parents=True, exist_ok=True)

    result = await engine._execution_runtime.run_skill_tool(
        skill_dir,
        _SMOKE_TOOL_NAME,
        {"prompt": prompt},
        injections={"session_dir": str(session_dir)},
        env={},
    )
    if result.is_error:
        raise RuntimeError(result.output)
    try:
        payload = json.loads(result.output)
    except json.JSONDecodeError as exc:
        raise RuntimeError("自检 Skill 返回非 JSON") from exc
    if not isinstance(payload, dict):
        raise RuntimeError("自检 Skill 返回格式不是对象")
    if payload.get("status") != "healthy":
        raise RuntimeError(f"自检 Skill 未通过: {payload}")
    checks = payload.get("checks")
    check_count = len(checks) if isinstance(checks, list) else 0
    agent_final_response = await _generate_smoke_agent_final_response(engine, payload, prompt)
    return StepOutcome(
        "healthy",
        f"{skill_id} → {check_count} 项检查通过\n"
        f"输入 prompt：{prompt}\n"
        f"智能体最终返回：\n{agent_final_response}",
    )


def _build_smoke_input_prompt(registry_step: SelfTestStep) -> str:
    return _SMOKE_INPUT_PROMPT_TEMPLATE.format(registry_detail=registry_step.detail)


async def _generate_smoke_agent_final_response(
    engine: Any,
    payload: dict[str, Any],
    prompt: str,
) -> str:
    checks = payload.get("checks")
    if not isinstance(checks, list) or not checks:
        raise RuntimeError("自检 Skill 返回缺少 checks")

    normalized_checks = [
        {
            "name": str(item.get("name", "")),
            "status": str(item.get("status", "")),
            "detail": str(item.get("detail", "")),
        }
        for item in checks
        if isinstance(item, dict)
    ]
    check_names = [item["name"] for item in normalized_checks if item["name"]]
    if len(check_names) != 4:
        raise RuntimeError(f"自检 Skill 应返回 4 项检查，实际 {len(check_names)} 项")

    profile = getattr(engine, "_profile", None)
    model = getattr(profile, "model", None) or getattr(engine, "model", "") or "default"
    context_window = int(getattr(profile, "context_window", 0) or 0)
    response = await engine._llm.complete(
        [
            {
                "role": "user",
                "content": (
                    f"{prompt}\n\n"
                    "你正在为 Blade Agent 生成内置自检 Skill 的最终回复。"
                    "请根据下面的机器自检结果，用中文输出最终回复。"
                    "必须明确列出 4 项检查，并保留检查项英文名称、通过/失败结果和简短原因；不要输出 JSON。\n\n"
                    f"机器自检结果：{json.dumps(normalized_checks, ensure_ascii=False)}"
                ),
            }
        ],
        config=LLMRequestConfig(
            model=model,
            enable_thinking=False,
            context_window=context_window,
        ),
    )
    if not isinstance(response, dict):
        raise RuntimeError("内置自检最终回复的大模型返回格式不是对象")
    content = response.get("content")
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("内置自检最终回复为空")
    final_response = content.strip()
    missing_in_response = [name for name in check_names if name not in final_response]
    if missing_in_response:
        raise RuntimeError(f"内置自检最终回复缺少检查项: {', '.join(missing_in_response)}")
    return final_response


def _resolve_smoke_skill_dir(engine: Any, skill_id: str) -> Path:
    registry = engine.skill_registry
    if registry.has(skill_id):
        meta = registry.get(skill_id)
        return Path(meta.source_dir or Path(meta.md_path).parent)

    builtin_dir = resolve_builtin_skills_dir()
    if builtin_dir is not None:
        candidate_name = (
            "system_smoke_test_registry"
            if skill_id == _REGISTRY_SMOKE_SKILL_ID
            else "system_smoke_test_local"
        )
        candidate = builtin_dir / "builtin" / candidate_name
        if (candidate / "SKILL.md").is_file() and (candidate / "tools.py").is_file():
            return candidate

    raise RuntimeError(f"未找到内置自检 Skill: {skill_id}")


def _elapsed_ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


def _overall_status(steps: list[SelfTestStep]) -> str:
    if any(step.status == "unhealthy" for step in steps):
        return "unhealthy"
    return "healthy"


def _exception_detail(exc: Exception) -> str:
    if isinstance(exc, TimeoutError):
        return "自检步骤超时"
    if isinstance(exc, asyncio.TimeoutError):
        return "自检步骤超时"
    return f"{type(exc).__name__}: {exc}"


def _safe_detail(value: object) -> str:
    text = str(value)
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub("[redacted]", text)
    if len(text) > _MAX_DETAIL_LENGTH:
        return text[: _MAX_DETAIL_LENGTH - 1] + "…"
    return text
