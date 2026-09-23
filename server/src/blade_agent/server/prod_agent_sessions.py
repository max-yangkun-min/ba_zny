"""为一个 blade-agent（``AgentBizRole``）建会话。

从 ``routes/prod_agents.py`` 抽出来，让群聊也能复用同一条链路：按 solution /
biz_role 建会话、落技能、写 setup 快照、跑 init script、应用初始模式。

**不要在别处重写这套。** 少做其中任何一步的表现都是"这个智能体比在单聊里笨"，
而不是报错，很难定位。
"""

from __future__ import annotations

import asyncio
import contextlib
import shlex
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

from fastapi import HTTPException

from blade_agent.host.skills import canonical_to_disk
from blade_agent.host.solutions import SolutionNotFound
from blade_agent.host.solutions.constants import GENERAL_CHAT_SOLUTION_ID
from blade_agent.server.deps import get_registry_pat_for_user_async


def _tail_text(text: str, limit: int = 2000) -> str:
    if len(text) <= limit:
        return text
    return text[-limit:]


def _write_session_skill(skill_root: Path, skill_id: str, content: str) -> None:
    canonical = canonical_to_disk(skill_id.strip())
    if not canonical:
        return
    target_dir = skill_root / canonical
    target_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "SKILL.md").write_text(content.strip() + "\n", encoding="utf-8")
    (target_dir / "skill-id").write_text(skill_id.strip() + "\n", encoding="utf-8")


def _materialize_prod_agent_skills(
    *,
    engine: Any,
    session_id: str,
    record: Any,
) -> None:
    skill_root = engine._session_manager.skill_root(session_id)
    skill_root.mkdir(parents=True, exist_ok=True)
    embedded = (
        record.skills_data_raw if isinstance(record.skills_data_raw, dict) else {}
    )
    for skill_id, content in embedded.items():
        text = str(content or "").strip()
        if not skill_id or not text:
            continue
        _write_session_skill(skill_root, str(skill_id), text)
    for skill_id in record.skills or []:
        skill_name = str(skill_id).strip()
        if not skill_name or skill_name in embedded:
            continue
        try:
            payload = engine.get_skill(skill_name)
        except Exception:
            payload = None
        if not isinstance(payload, dict):
            continue
        content = str(payload.get("content") or "").strip()
        if not content:
            continue
        _write_session_skill(skill_root, skill_name, content)
    engine.skill_registry.invalidate_session_skills(skill_root)


async def _run_prod_agent_init_script_impl(
    *,
    engine: Any,
    session_id: str,
    init_script: str,
) -> None:
    script = init_script.strip()
    if not script:
        return
    runtime = getattr(engine, "_execution_runtime", None)
    if runtime is None:
        raise HTTPException(500, "执行环境不可用")
    workspace = engine._session_manager.user_workspace(session_id)
    activate = getattr(runtime, "activate_session", None)
    ctx = (
        cast(contextlib.AbstractContextManager[Any], activate(session_id))
        if callable(activate)
        else contextlib.nullcontext()
    )
    with ctx:
        result = await runtime.run_command(
            f"bash -lc {shlex.quote(script)}",
            cwd=str(workspace),
            env={
                "WORKSPACE_DIR": ".",
                "SOLUTION_DIR": ".",
            },
            timeout=120,
        )
    if result.exit_code == 0 and not result.timed_out:
        return
    output = _tail_text(result.output or "")
    if result.timed_out:
        raise HTTPException(422, f"初始化脚本执行超时。输出：{output}")
    raise HTTPException(
        422, f"初始化脚本执行失败（exit_code={result.exit_code}）。输出：{output}"
    )


async def _run_prod_agent_init_script(
    *,
    engine: Any,
    session_id: str,
    init_script: str,
) -> None:
    """直接 await，不再起线程再 join。

    早期版本在「已经在事件循环里」时起一个线程跑 ``asyncio.run`` 然后立刻
    ``join()``——那会把**事件循环线程本身**卡住，直到 init script 跑完或撞上
    120 秒超时。这段时间里同一个 worker 的 Socket.IO 和其它请求全部停摆。
    """
    await _run_prod_agent_init_script_impl(
        engine=engine, session_id=session_id, init_script=init_script
    )


async def _apply_initial_mode_for_prod_agent(
    *,
    engine: Any,
    session_id: str,
    initial_mode: str | None,
) -> None:
    target = str(initial_mode or "").strip()
    if not target or target == "executing":
        return
    await engine.switch_mode(session_id, target)


async def create_agent_record_session(
    *,
    engine: Any,
    record: Any,
    user_id: str,
    bearer_token: str,
    intent: str | None = None,
) -> tuple[str, str]:
    """按一个 AgentBizRole 建会话，返回 ``(session_id, route_solution_id)``。

    会话建在 ``user_id`` 名下——群聊里这就是把智能体拉进来的人，它跑在他的沙盒里、
    LLM 成本也记在他头上。
    """
    session_intent = (intent or record.name or "").strip() or "智能体会话"
    solution_id = record.solution_id.strip()
    biz_role_id = record.biz_role_id.strip() or None

    create_kwargs: dict[str, Any] = {"user_id": user_id}
    route_solution_id = solution_id or "prod_agent"
    if solution_id:
        try:
            solution = engine.solution_registry.get(solution_id)
            create_kwargs["solution_id"] = solution_id
            if biz_role_id:
                create_kwargs["biz_role_id"] = biz_role_id
            if solution.imported_skills or any(
                role.id == (biz_role_id or "default") and role.imported_skills
                for role in solution.roles
            ):
                create_kwargs["registry_token"] = (
                    await get_registry_pat_for_user_async(
                        user_id, bearer_token=bearer_token
                    )
                    or bearer_token
                )
        except SolutionNotFound:
            # 旁路：solution 不在本地目录时回落 general_chat，仍用 prod_agent 数据。
            create_kwargs["solution_id"] = GENERAL_CHAT_SOLUTION_ID
    else:
        create_kwargs["solution_id"] = GENERAL_CHAT_SOLUTION_ID

    session_id = await asyncio.to_thread(
        engine.create_session, session_intent, **create_kwargs
    )
    _materialize_prod_agent_skills(engine=engine, session_id=session_id, record=record)
    template_source = record.agent_template.strip()
    if template_source:
        snapshot_biz_role_id = record.biz_role_id.strip() or "default"
        engine._session_manager.write_session_setup_snapshot(
            session_id,
            {
                "version": 1,
                "solution_id": route_solution_id,
                "biz_role_id": snapshot_biz_role_id,
                "biz_role_name": snapshot_biz_role_id,
                "role_setup_dir": str(
                    engine._session_manager.user_workspace(session_id)
                ),
                "prompt_source": template_source,
                "virtual_solution": True,
            },
        )
    await _run_prod_agent_init_script(
        engine=engine, session_id=session_id, init_script=record.init_script
    )
    await _apply_initial_mode_for_prod_agent(
        engine=engine, session_id=session_id, initial_mode=record.initial_mode
    )
    return session_id, route_solution_id


# 平台自带的通用助手。它不是任何人建的 AgentBizRole，所以没有数据库记录——但每个
# 人都该能把它拉进群，这是"群里至少有个能问的人"的兜底。
GENERAL_BLADEAI_AGENT_ID = "bladeai-general-assistant"
GENERAL_BLADEAI_AGENT_NAME = "bladeai通用助手"


def general_assistant_record(user_id: str) -> Any:
    """给通用助手造一条等价的记录，好让它走和自建智能体完全相同的建会话路径。

    各字段留空是有意的：``create_agent_record_session`` 见到空 ``solution_id`` 会
    回落到 general_chat Solution，没有技能、模板和 init script 要落地——这正是通用
    助手该有的样子。这样它和自建智能体只有"记录从哪来"这一处不同，后面每一步都
    共用同一条代码路径。
    """

    @dataclass(frozen=True, slots=True)
    class _GeneralAssistantRecord:
        id: str = GENERAL_BLADEAI_AGENT_ID
        name: str = GENERAL_BLADEAI_AGENT_NAME
        icon: str = ""
        solution_id: str = ""
        biz_role_id: str = ""
        agent_template: str = ""
        initial_mode: str = "executing"
        skills: tuple[str, ...] = ()
        skills_data_raw: dict[str, str] = field(default_factory=dict)
        init_script: str = ""

    del user_id  # 归属由调用方在建会话时传，不塞进这条合成记录
    return _GeneralAssistantRecord()
