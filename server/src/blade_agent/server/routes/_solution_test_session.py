"""Solution test session helpers — reset, copy, load, resync.

Extracted from ``solution_name.py`` to stay under the 1500-line limit.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import yaml

from fastapi import HTTPException

from blade_agent.host.solutions.model import BizRole
from blade_agent.host.solutions.user_solution import load_user_solution_lenient

log = logging.getLogger(__name__)


def reset_solution_test_state(engine: Any, session_id: str) -> bool:
    """重置 SOLUTION test session 的本地状态(清空 history + skills + 写新 header)。

    不能复用 ``engine.reset_skill_test``——后者会去读 source 的 ``skill_data/SKILL.md``,
    SOLUTION test 的源是 ``solution_name/``,那里没有 ``SKILL.md``,
    ``reset_skill_test`` 会直接 ``return False``,导致整个 reset 流程被跳过,
    用户的 role / solution_name 变更永远进不到 test session。

    实际"复制 source 的内容"由调用方负责:SKILL test 调 ``reset_skill_test`` 时由它内部
    复制 ``skill_data/``;SOLUTION test 由本端点后续的
    ``copy_solution_name_to_test_session`` + ``resync_test_session_solution`` 负责。
    """
    import shutil

    from blade_agent.host.sessions import SessionStatus

    session = engine.get_session(session_id)
    if session is None:
        return False

    history_dir = engine._session_manager.history_dir(session_id)
    skills_dir = engine._session_manager.sandbox_skill_root(session_id)

    if history_dir.exists():
        shutil.rmtree(history_dir)
    history_dir.mkdir(parents=True, exist_ok=True)

    if skills_dir.exists():
        shutil.rmtree(skills_dir)
    skills_dir.mkdir(parents=True, exist_ok=True)

    config = engine._session_manager.get_session_config(session_id)
    history = engine._session_manager.history_store(session_id)
    history.create_header(
        session_id=session_id,
        model=config.model,
        intent=session.intent,
    )
    engine._session_manager.index.update_status(session_id, SessionStatus.CREATED)
    return True


def copy_solution_name_to_test_session(
    *,
    source_sandbox: Path,
    test_sandbox: Path,
) -> bool:
    """Copy solution_name/ from the editor session to the test session's workspace.

    The Solution 的 system prompt、skills、init 脚本等都由 engine 通过
    ``create_session(solution_id=...)`` 自己负责铺设（写 session setup
    snapshot、跑 init 脚本、同步 skills），本函数只负责把用户在编辑会话
    里改过的 solution_name 整包复制过去，避免测试会话跑老数据。
    """
    import shutil

    source_solution = source_sandbox / "solution_name"
    if not source_solution.exists() or not source_solution.is_dir():
        return False

    # Copy solution_name to test session workspace
    test_solution = test_sandbox / "solution_name"
    if test_solution.exists():
        shutil.rmtree(test_solution)
    # symlinks=True:保留软链而不是跟随。solution_name 里的软链如果指向
    # host 敏感文件(例如 references/secret -> /workspace/.../.env),默认
    # copytree 会跟随并把目标内容写进测试 workspace,绕过 export/register
    # 路径加上的 symlink 防护。这里跟 register 端保持同样的处理方式。
    shutil.copytree(source_solution, test_solution, symlinks=True)
    return True


def load_test_session_solution_only(
    *,
    engine: Any,
    source_sandbox: Path,
) -> Any:
    """只加载用户编辑的 Solution,不写全局 registry、不重定向 setup_dir、不重写 snapshot。

    返回的 Solution 由调用方通过 ``engine.create_session(...,
    session_solution=solution)`` 挂到新 session 的 session-local 字典。
    之前的实现会 ``register(solution)`` 写全局,有两个问题:
    1. 撞 builtin / 其他用户草稿时会互相覆盖(架构问题);
    2. engine.create_session 内部 ``reload_solution_registry()`` 会丢掉
       刚注册的草稿,导致新 session 拿到 ``unknown solution_id``。

    现在不写全局 registry:
    - 测试 session 的草稿走 session-local,跟其它用户隔离;
    - engine.create_session 的 reload 不会影响;
    - 运行期 ``get_or_load_from_session(session_workspace=...)`` 仍能从
      test session 的 workspace(已经由 copy_solution_name_before_setup 复制)
      兜底加载。

    setup_dir 保持指向 source 即可:pre_workspace_hook 之后
    ``solution_name/`` 已经被复制到 test session 工作区,snapshot 从
    source 读 AGENTS.md.j2 与从 test 工作区读出来的内容一致(因为刚刚
    整包复制过)。
    """
    source_solution = source_sandbox / "solution_name"
    try:
        solution = engine.solution_registry.load_from_dir(
            source_solution,
            skill_registry=engine.skill_registry,
            register=False,
        )
        log.info("solution-test: loaded %r (strict)", solution.id)
        return solution
    except Exception as strict_exc:
        log.info(
            "solution-test: strict load failed (%s); falling back to lenient",
            strict_exc,
        )
    solution = load_user_solution_lenient(source_solution)
    if solution is None:
        log.warning("solution-test: lenient load also failed for %s", source_solution)
        return None
    log.info("solution-test: loaded %r (lenient)", solution.id)
    return solution


def resolve_test_biz_role_id(
    engine: Any, solution: Any, requested_biz_role_id: str | None
) -> str | None:
    """为 Solution 测试会话解析 ``biz_role_id``.

    测试流程优先保证能跑通:未显式指定时默认取第一个角色,避免
    「进入测试环境 / 重新加载测试」被多角色 solution 卡住。
    前端仍可通过传 ``biz_role_id`` 切换要测的角色。
    """
    roles: tuple[BizRole, ...] = tuple(getattr(solution, "roles", None) or ())
    if not roles:
        return None
    if requested_biz_role_id is not None:
        if requested_biz_role_id not in {role.id for role in roles}:
            valid = ", ".join(role.id for role in roles)
            raise HTTPException(
                422,
                f"unknown biz_role_id {requested_biz_role_id!r}; available: {valid}",
            )
        return requested_biz_role_id
    # 单角色或多角色都取第一个作为默认值，避免测试流程被阻塞。
    # 用户可以在前端通过传 biz_role_id 切换角色。
    return roles[0].id


def resync_test_session_solution(
    *,
    engine: Any,
    test_session_id: str,
    source_sandbox: Path,
) -> bool:
    """Reset 时把编辑会话最新改动的 solution 重新挂到测试会话上。

    test session 已经在创建时被 ``engine.create_session(solution_id=...)``
    绑过 solution,reset 时不需要再次走完整 init,只要:
    1. 重新加载并注册用户最新编辑的 Solution
    2. 重新复制 solution_name/ 到 test session 工作区
    3. 重新写 session-setup snapshot(新的 AGENTS.md.j2 prompt)
    4. 重新同步 skills

    多角色 solution 的 ``biz_role_id`` 从 source 会话的 ``.agent/SOLUTION_TEST_BIZ_ROLE_ID``
    文件读取(创建 test session 时写入的),不需要让用户重新选。
    """
    solution = load_test_session_solution_only(
        engine=engine, source_sandbox=source_sandbox
    )
    if solution is None:
        return False

    # 读取创建 test session 时写入的 biz_role_id
    saved_role_id: str | None = None
    role_id_file = source_sandbox / ".agent" / "SOLUTION_TEST_BIZ_ROLE_ID"
    if role_id_file.exists():
        saved_role_id = role_id_file.read_text(encoding="utf-8").strip() or None
        # 用户编辑 source 时可能改了 roles 列表,这时旧 test session 留下的
        # ``SOLUTION_TEST_BIZ_ROLE_ID`` 可能已经不在 solution.roles 里
        # (例:之前 source 只有 default,后来改成 3 个 biz role)。
        # 留着会让下面的 resolve_test_biz_role_id 直接 422,把整个 reset
        # 拖垮,用户既看不到新 solution_name 也进不了测试。
        # 过期 role id 删掉后,resolver 会回退到第一个角色。
        valid_role_ids = {role.id for role in solution.roles}
        if saved_role_id not in valid_role_ids:
            try:
                role_id_file.unlink()
            except OSError:
                pass
            saved_role_id = None

    try:
        biz_role_id = resolve_test_biz_role_id(engine, solution, saved_role_id)
    except HTTPException:
        log.warning(
            "resync: cannot resolve biz_role_id for test session %s; "
            "saved_role_id=%r, available=%s",
            test_session_id,
            saved_role_id,
            [role.id for role in solution.roles],
        )
        return False

    if biz_role_id:
        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID").write_text(
            biz_role_id, encoding="utf-8"
        )

    # 刷新 session-local:重置 / reload 时如果用户改了顶层 solution.yaml
    # (比如 skill_tools_enabled、layout_type、description),_session_local_solutions
    # 里的旧值会盖住 apply_session_setup_snapshot 之后的字段。重新覆盖一次,
    # 后续 _run_chat / 详情页 / fork 等都从 session-local 拿最新 Solution。
    session_local = getattr(engine, "_session_local_solutions", None)
    if isinstance(session_local, dict):
        session_local[test_session_id] = solution

    # solution 改名 / 用户切换 solution 之后,test session 的索引里
    # 旧的 solution_id 可能过期,这里再写一次保证一致
    try:
        engine._session_manager.index.update_solution_binding(  # type: ignore[attr-defined]
            test_session_id,
            solution_id=solution.id,
            biz_role_id=biz_role_id,
        )
    except Exception as exc:
        log.warning(
            "Failed to update solution binding for test session %s: %s",
            test_session_id,
            exc,
        )

    engine._write_session_setup_snapshot(  # type: ignore[attr-defined]
        test_session_id,
        solution,
        biz_role_id,
    )

    try:
        from blade_agent.host.solutions import sync_solution_skills

        user_workspace = engine._session_manager.sandbox_workspace_for_session(
            test_session_id
        )  # type: ignore[attr-defined]
        sync_solution_skills(
            workspace_root=user_workspace,
            solution=solution,
            skill_registry=engine.skill_registry,
            biz_role_id=biz_role_id,
        )
        engine.skill_registry.invalidate_session_skills(
            engine._session_manager.sandbox_skill_root(test_session_id)  # type: ignore[attr-defined]
        )
    except Exception as exc:
        log.warning(
            "Failed to sync solution skills during resync for %s: %s",
            test_session_id,
            exc,
        )
    return True


def build_solution_info_response(sandbox: Path) -> dict[str, Any]:
    """Build solution-info payload for the solution_generate test UI."""
    solution_name_dir = sandbox / "solution_name"
    result: dict[str, Any] = {}
    normalized_roles: list[dict[str, str]] = []

    if solution_name_dir.exists() and solution_name_dir.is_dir():
        solution_yaml = solution_name_dir / "solution.yaml"
        if solution_yaml.exists():
            try:
                raw = yaml.safe_load(solution_yaml.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    result.update(_json_safe_solution_manifest(raw))
                    result["solution_id"] = str(raw.get("id") or "")
                    result["solution_name"] = str(raw.get("name") or "")
                    result["solution_version"] = str(raw.get("version") or "")
                    layout_dir = solution_name_dir / "layout"
                    if layout_dir.is_dir() and (layout_dir / "index.ts").is_file():
                        result["layout"] = {
                            "available": True,
                            "source_dir": "layout",
                            "entry": "index.ts",
                            "export": "SolutionLayout",
                        }
                    for item in raw.get("roles") or []:
                        if isinstance(item, str):
                            role_id = item.strip()
                            if role_id:
                                normalized_roles.append({"id": role_id})
                        elif isinstance(item, dict):
                            role_id = str(item.get("id") or "").strip()
                            if role_id:
                                normalized_roles.append(
                                    {
                                        "id": role_id,
                                        "name": str(item.get("name") or role_id),
                                    }
                                )
                    result["roles"] = normalized_roles
            except Exception:
                pass

        if normalized_roles:
            roles_dir = solution_name_dir / "roles"
            solution_skills_dir = solution_name_dir / "skills"

            def _read_skill_meta(skill_id: str) -> dict[str, Any]:
                skill_md = solution_skills_dir / skill_id / "SKILL.md"
                if not skill_md.exists():
                    return {}
                try:
                    text = skill_md.read_text(encoding="utf-8")
                except Exception:
                    return {}
                if not text.startswith("---"):
                    return {"description": ""}
                try:
                    end = text.find("\n---", 3)
                    if end < 0:
                        return {"description": ""}
                    fm = yaml.safe_load(text[3:end].strip())
                    if not isinstance(fm, dict):
                        return {"description": ""}
                    return {
                        "name": str(fm.get("name") or skill_id).strip(),
                        "description": str(fm.get("description") or "").strip(),
                        "summary": str(fm.get("summary") or "").strip(),
                    }
                except Exception:
                    return {"description": ""}

            enriched_roles: list[dict[str, Any]] = []
            for role_meta in normalized_roles:
                rid = role_meta.get("id", "")
                role_yaml_file = roles_dir / rid / "role.yaml"
                agents_file = roles_dir / rid / "AGENTS.md.j2"
                enriched: dict[str, Any] = {
                    "id": rid,
                    "name": role_meta.get("name") or rid,
                    "description": "",
                    "initial_message": "",
                    "local_skills": [],
                    "imported_skills": [],
                    "local_skill_info": {},
                    "imported_skill_info": {},
                    "has_prompt": False,
                    "prompt_summary": "",
                    "skill_count": 0,
                }
                if role_yaml_file.exists():
                    try:
                        role_raw = yaml.safe_load(
                            role_yaml_file.read_text(encoding="utf-8")
                        )
                        if isinstance(role_raw, dict):
                            enriched["description"] = str(
                                role_raw.get("description") or ""
                            ).strip()
                            enriched["initial_message"] = str(
                                role_raw.get("initial_message") or ""
                            ).strip()
                            local_ids = [
                                str(x).strip()
                                for x in (role_raw.get("local_skills") or [])
                                if str(x).strip()
                            ]
                            imported_ids = [
                                str(x).strip()
                                for x in (role_raw.get("imported_skills") or [])
                                if str(x).strip()
                            ]
                            enriched["local_skills"] = local_ids
                            enriched["imported_skills"] = imported_ids
                            for sid in local_ids:
                                enriched["local_skill_info"][sid] = _read_skill_meta(
                                    sid
                                )
                            for sid in imported_ids:
                                enriched["imported_skill_info"][sid] = _read_skill_meta(
                                    sid
                                )
                    except Exception:
                        log.debug(
                            "failed to parse role.yaml for %s", rid, exc_info=True
                        )
                if agents_file.exists() and not agents_file.is_symlink():
                    try:
                        agents_file.resolve(strict=True).relative_to(
                            solution_name_dir.resolve()
                        )
                    except (OSError, ValueError):
                        pass
                    else:
                        try:
                            prompt_text = agents_file.read_text(
                                encoding="utf-8"
                            ).strip()
                            enriched["has_prompt"] = bool(prompt_text)
                            if prompt_text:
                                lines = [
                                    line
                                    for line in prompt_text.splitlines()
                                    if line.strip()
                                    and not line.startswith("---")
                                    and not line.startswith("{{")
                                    and not line.startswith("{%")
                                ]
                                enriched["prompt_summary"] = "\n".join(lines[:8])[:500]
                        except Exception:
                            pass
                enriched["skill_count"] = len(enriched["local_skills"]) + len(
                    enriched["imported_skills"]
                )
                enriched_roles.append(enriched)
            result["roles"] = enriched_roles

        skills_dir = solution_name_dir / "skills"
        if skills_dir.exists() and skills_dir.is_dir():
            result["skill_count"] = sum(
                1
                for d in skills_dir.iterdir()
                if d.is_dir() and (d / "SKILL.md").exists()
            )

    agent_dir = sandbox / ".agent"
    test_session_file = agent_dir / "SOLUTION_TEST_SESSION_ID"
    if test_session_file.exists():
        try:
            test_session_id = test_session_file.read_text(encoding="utf-8").strip()
            if test_session_id:
                result["solution_test_session_id"] = test_session_id
        except Exception:
            log.debug("Failed to read solution_test_session_id", exc_info=True)

    role_id_file = agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID"
    if role_id_file.exists():
        try:
            biz_role_id = role_id_file.read_text(encoding="utf-8").strip()
            if biz_role_id:
                result["solution_test_biz_role_id"] = biz_role_id
        except Exception:
            log.debug("Failed to read solution_test_biz_role_id", exc_info=True)

    return result


def _json_safe_solution_manifest(raw: dict[Any, Any]) -> dict[str, Any]:
    """Return a JSON-safe copy of solution.yaml top-level fields."""
    result: dict[str, Any] = {}
    for key, value in raw.items():
        if not isinstance(key, str):
            continue
        result[key] = _json_safe_value(value)
    return result


def _json_safe_value(value: Any) -> Any:
    if value is None or isinstance(value, str | int | float | bool):
        return value
    if isinstance(value, list | tuple):
        return [_json_safe_value(item) for item in value]
    if isinstance(value, dict):
        return {
            str(key): _json_safe_value(item)
            for key, item in value.items()
            if isinstance(key, str | int | float | bool)
        }
    return str(value)
