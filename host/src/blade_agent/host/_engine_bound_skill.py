"""Engine helpers for ship-attack v2 首次触发 skill 自动绑定。

从 engine.py 抽出以保持单文件不超过 900 行（CI 强制）。

两个入口：
- `set_bound_skill()`：原子写入 bound_skill_id + 写 primary-skill.json（幂等 +
  SQLite 仲裁 + 落盘失败回滚）。
- `maybe_bind_first_skill()`：供 SkillToolProvider.on_first_skill_use 回调
  调用的 best-effort 包装，仅对 TemplateId.SHIP_ATTACK 生效。

两个函数都接收 Engine 实例（`engine`）作为第一个参数；Engine 类里以单行
方法委托到这里，类方法本身保持简洁。
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from .sessions import TemplateId

if TYPE_CHECKING:
    from .engine import Engine

logger = logging.getLogger(__name__)


def set_bound_skill(engine: Engine, session_id: str, skill_id: str) -> bool:
    """ship-attack v2：把 skill_id 作为 session 的"绑定 skill"写入，幂等、原子。

    **入参约定**：`skill_id` 必须是 SkillRegistry 解析后的 **canonical skill id**
    （即 SkillMeta.skill_id），不能是别名、display_name 或用户原始输入。调用方
    （SkillToolProvider / ForkToolProvider / 测试）负责保证这一点；此约定把"别名 →
    canonical"的映射职责集中到 ToolProvider 层，避免存入 DB 的值与 canonical 不一致。

    语义（防并发 + 回滚）：
    1. session 已经有 bound_skill_id → 返回 False，不做任何写入（绑定一次不可变）。
    2. session 还未绑定 → 以 SQLite 原子 UPDATE 仲裁胜出：
       - 未命中（竞态下被其他调用先写）→ 直接返回 False，不碰文件。
       - 命中（本次胜出）→ 写 primary-skill.json。若文件落盘失败，原子 UPDATE
         把 bound_skill_id 归 NULL、intent 还原，避免留下"DB 已绑定但 snapshot
         缺失"的半完成状态。回滚使用 WHERE bound_skill_id=? 防止误伤其他后续绑定。

    skill 不存在时抛 `ValueError`，由调用方处理（通常是静默忽略，首次 bind 是
    best-effort，不能阻断工具调用本身）。
    """
    session_manager = engine.session_manager
    info = session_manager.index.get(session_id)
    if info is None:
        raise ValueError(f"Session '{session_id}' not found")
    if info.bound_skill_id is not None:
        return False
    previous_intent = info.intent
    # 持久 session 的 skills snapshot 写到 user 级共享路径，否则容器看不到。
    user_workspace = session_manager.sandbox_workspace_for_session(session_id)
    skills_dir = user_workspace / ".agents" / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    meta = engine._skill_registry.resolve_skill(skill_id, skills_dir)
    if meta is None:
        raise ValueError(f"Skill '{skill_id}' not found while binding")
    # 防御性：ToolProvider 层本应传入 canonical id；若入参与 meta.skill_id 不同，
    # 记 warning 并以 meta.skill_id 为准写入 DB，保证 DB 里存的永远是 canonical。
    canonical_skill_id = meta.skill_id
    if canonical_skill_id != skill_id:
        logger.warning(
            "set_bound_skill 收到非 canonical skill_id: got=%s, canonical=%s; "
            "以 canonical 为准写入",
            skill_id,
            canonical_skill_id,
        )
    from ._engine_primary_skill import build_primary_skill_snapshot

    snapshot = build_primary_skill_snapshot(meta)
    display_name = meta.display_name or canonical_skill_id
    # 先在 SQLite 里以 "WHERE bound_skill_id IS NULL" 原子决出胜者；
    # 未命中即不落盘、不触碰最终路径，彻底避免"败方回滚赢方文件"的竞态。
    updated = session_manager.index.bind_skill_once(
        session_id=session_id,
        skill_id=canonical_skill_id,
        intent=display_name,
    )
    if not updated:
        return False
    # 胜出：此时只有本调用会写 primary-skill.json，落盘不会发生竞态覆盖。
    # 若文件写入失败（磁盘满、权限等），回滚 DB 避免半完成状态。
    try:
        session_manager.write_primary_skill_snapshot(session_id, snapshot)
    except Exception:
        # WHERE bound_skill_id=? 确保只回滚本次写入，不误伤后续绑定。
        session_manager.index.release_bound_skill(
            session_id=session_id,
            expected_skill_id=canonical_skill_id,
            previous_intent=previous_intent,
        )
        raise
    return True


def maybe_bind_first_skill(
    engine: Engine, session_id: str, skill_id: str
) -> str | None:
    """ship-attack v2：供 SkillToolProvider / ForkToolProvider 的 on_first_skill_use
    回调调用的 best-effort 绑定包装。

    作用域守卫：**仅对 TemplateId.SHIP_ATTACK 的 session 触发绑定**。其他模板
    (DEFAULT / SKILL_EDITOR / VIBE_CODING 等) 的会话不受此机制影响，避免把
    "首次触发 skill 自动绑定 + 用 skill 名覆盖 intent" 这种 ship-attack 专属
    语义泄漏到别的流程中污染 bound_skill_id 与 intent。

    返回值：
    - str  = 本次调用**真正**完成首次绑定；返回新 intent 值（= display_name
             或 canonical skill_id）。ToolProvider 据此 emit session:updated
             事件，带上 intent 让前端同步 sessions 缓存（否则改名要刷新才能看到）。
    - None = 没有发生绑定（已绑定过 / 非 ship-attack 模板 / skill 未知 / 异常）
    """
    session_manager = engine.session_manager
    info = session_manager.index.get(session_id)
    if info is None or info.template_id != TemplateId.SHIP_ATTACK.value:
        return None
    try:
        bound = engine.set_bound_skill(session_id, skill_id)
    except ValueError as exc:
        logger.warning(
            "绑定 skill 失败（跳过）: session=%s, skill=%s, reason=%s",
            session_id,
            skill_id,
            exc,
        )
        return None
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning(
            "绑定 skill 意外异常: session=%s, skill=%s, error=%s",
            session_id,
            skill_id,
            exc,
        )
        return None
    if not bound:
        return None
    # set_bound_skill 成功：从 DB 读最新 intent（已被 bind_skill_once 写为
    # display_name 或 canonical_skill_id），作为 emit payload 传给前端
    info_after = session_manager.index.get(session_id)
    return info_after.intent if info_after is not None else skill_id
